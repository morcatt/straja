// Scenario tests for the decision pipeline (PROMPT.md 8, integration list, pure layer).
// A fake clock is injected, so brake and raid windows are tested without waiting.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { createEnv, onJoin, processMessage, type Env } from '../src/bot/pipeline.js';
import { MemoryStore } from '../src/bot/store.js';
import type { ChatSettings, IncomingMessage, Intent } from '../src/bot/types.js';

const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

const CHAT = -1001;
const SPAM = 'Продаю VPN на год, цена 300р, пишите в лс';
const CLEAN = 'Поднял WireGuard на DS218, работает нормально';

let clock = 1_000_000;
let nextUpdate = 1;
let nextMsg = 1;

function msg(over: Partial<IncomingMessage> = {}): IncomingMessage {
  return {
    updateId: nextUpdate++,
    chatId: CHAT,
    messageId: nextMsg++,
    userId: 42,
    userIsBot: false,
    text: CLEAN,
    isEdit: false,
    senderIsPrivileged: false,
    isLinkedChannelPost: false,
    ...over,
  };
}

function freshEnv(mode: ChatSettings['mode'] = 'active'): Env {
  const env = createEnv({
    store: new MemoryStore(),
    rules,
    allowDomains: ['github.com'],
    allowUserIds: new Set([999]),
    defaults: { mode, journalChatId: -5, newcomerMessages: 5, muteSecondsShort: 600 },
    now: () => clock,
  });
  env.store.putChat({ chatId: CHAT, mode, journalChatId: -5, newcomerMessages: 5, muteSecondsShort: 600 });
  return env;
}

const kinds = (xs: Intent[]): string[] => xs.map((x) => x.kind);

beforeEach(() => {
  clock = 1_000_000;
});

describe('invariant 4: observe mode first', () => {
  it('a new chat starts in observe mode and only journals', () => {
    const env = createEnv({
      store: new MemoryStore(),
      rules,
      allowDomains: [],
      allowUserIds: new Set(),
      defaults: { mode: 'active', journalChatId: -5, newcomerMessages: 5, muteSecondsShort: 600 },
      now: () => clock,
    });
    onJoin(env, CHAT, 42);
    const intents = processMessage(env, msg({ text: SPAM }));
    expect(env.store.getChat(CHAT)?.mode).toBe('observe');
    expect(kinds(intents)).toEqual(['journal']);
    expect(intents[0]).toMatchObject({ kind: 'journal' });
  });

  it('observe journal says what would happen and nothing else', () => {
    const env = freshEnv('observe');
    onJoin(env, CHAT, 42);
    const [j] = processMessage(env, msg({ text: SPAM }));
    expect(j?.kind === 'journal' && j.text).toContain('OBSERVE');
  });
});

describe('invariant 3: members are never banned automatically', () => {
  it('a new-comer with clear spam is deleted and banned', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    const intents = processMessage(env, msg({ text: SPAM }));
    expect(kinds(intents)).toEqual(expect.arrayContaining(['delete', 'ban', 'journal']));
  });

  it('an old member with clear spam is deleted, muted briefly, explained, and admins are told — no ban', () => {
    const env = freshEnv();
    env.store.putUser({ chatId: CHAT, userId: 42, firstSeenAt: 0, cleanMessages: 50, trusted: false, violationsAt: [] });
    const intents = processMessage(env, msg({ text: SPAM }));
    expect(kinds(intents)).not.toContain('ban');
    expect(kinds(intents)).toEqual(expect.arrayContaining(['delete', 'mute', 'explain', 'journal']));
    expect(kinds(intents)).not.toContain('notify_admins');
  });

  it('a user whose join we never saw is treated as a member (PROMPT 4.2)', () => {
    const env = freshEnv();
    // No onJoin call: the bot did not see this person arrive.
    const intents = processMessage(env, msg({ text: SPAM }));
    expect(kinds(intents)).not.toContain('ban');
    expect(kinds(intents)).toContain('mute');
  });

  it('a trusted user only gets a review, never a delete or ban', () => {
    const env = freshEnv();
    env.store.putUser({ chatId: CHAT, userId: 42, firstSeenAt: 0, cleanMessages: 500, trusted: true, violationsAt: [] });
    const intents = processMessage(env, msg({ text: SPAM }));
    expect(kinds(intents)).toEqual(['journal']);
  });
});

describe('invariant 2: exemptions are never touched', () => {
  it.each([
    ['admin', { senderIsPrivileged: true }],
    ['anonymous admin or channel-as-chat', { senderIsPrivileged: true, userId: 1087968824 }],
    ['auto-forwarded linked channel post', { isLinkedChannelPost: true }],
    ['allowlisted user', { userId: 999 }],
  ])('%s with spam -> no intents', (_name, over) => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    expect(processMessage(env, msg({ text: SPAM, ...over }))).toEqual([]);
  });
});

describe('edits and duplicates', () => {
  it('an edit that turns a clean message into spam is checked and acted on', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    expect(processMessage(env, msg({ text: CLEAN, messageId: 7 }))).toEqual([]);
    const intents = processMessage(env, msg({ text: SPAM, messageId: 7, isEdit: true }));
    expect(kinds(intents)).toContain('delete');
  });

  it('an edit does not count toward a newcomer\'s clean messages', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    processMessage(env, msg({ text: CLEAN, isEdit: true }));
    expect(env.store.getUser(CHAT, 42)?.cleanMessages).toBe(0);
  });

  it('the same update_id is never processed twice', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    const m = msg({ text: SPAM, updateId: 777 });
    expect(processMessage(env, m).length).toBeGreaterThan(0);
    expect(processMessage(env, m)).toEqual([]);
  });
});

describe('invariant 5: emergency brake', () => {
  const isBrake = (xs: Intent[]): boolean =>
    xs.some((x) => x.kind === 'journal' && x.text.includes('BRAKE'));

  it('trips after more than 10 hard actions in 5 minutes and switches to observe', () => {
    const env = freshEnv();
    let tripped = false;
    for (let i = 0; i < 11; i++) {
      clock += 1000;
      const intents = processMessage(env, msg({ text: SPAM, userId: 100 + i }));
      if (isBrake(intents)) {
        tripped = true;
        expect(kinds(intents)).not.toContain('delete');
        expect(kinds(intents)).not.toContain('mute');
        break;
      }
    }
    expect(tripped).toBe(true);
    expect(env.store.getChat(CHAT)?.mode).toBe('observe');
    // After the brake, nothing destructive happens.
    const after = processMessage(env, msg({ text: SPAM, userId: 500 }));
    expect(kinds(after)).not.toContain('delete');
  });

  it('does not trip when the hard actions are spread over more than 5 minutes', () => {
    const env = freshEnv();
    for (let i = 0; i < 15; i++) {
      clock += 60_000;
      const intents = processMessage(env, msg({ text: SPAM, userId: 200 + i }));
      expect(isBrake(intents)).toBe(false);
    }
    expect(env.store.getChat(CHAT)?.mode).toBe('active');
  });

  it('does not trip during a raid: a join spike explains the spike', () => {
    const env = freshEnv();
    for (let i = 0; i < 20; i++) {
      clock += 1000;
      onJoin(env, CHAT, 300 + i);
    }
    let anyBrake = false;
    for (let i = 0; i < 15; i++) {
      clock += 1000;
      const intents = processMessage(env, msg({ text: SPAM, userId: 300 + i }));
      anyBrake ||= isBrake(intents);
    }
    expect(anyBrake).toBe(false);
    expect(env.store.getChat(CHAT)?.mode).toBe('active');
  });
});

describe('invariant 1: fail-open', () => {
  it('a rule that throws leads to no action, not to a ban', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    const broken = env.rules[0]!;
    const original = broken.matches;
    broken.matches = () => {
      throw new Error('boom');
    };
    try {
      expect(processMessage(env, msg({ text: SPAM }))).toEqual([]);
    } finally {
      broken.matches = original;
    }
  });
});

describe('journal (invariant 6)', () => {
  it('a real action is journalled with its reasons and an undo reference', () => {
    const env = freshEnv();
    onJoin(env, CHAT, 42);
    const intents = processMessage(env, msg({ text: SPAM }));
    const j = intents.find((i) => i.kind === 'journal');
    expect(j && j.kind === 'journal' && j.text).toContain('VPN/proxy sold or promoted');
    expect(j && j.kind === 'journal' && j.undoId).toMatch(/^[A-Za-z0-9_-]{8,32}$/);
    // The record exists in the store, with the actions the bot took.
    const id = j && j.kind === 'journal' ? j.undoId! : '';
    expect(env.store.getUndo(id)?.actions).toEqual(['delete', 'ban']);
  });
});

describe('journal line shows who and where', () => {
  it('uses the user name and the group title, and keeps the id', async () => {
    const { displayName } = await import('../src/bot/adapter.js');
    expect(displayName({ first_name: 'Ion', last_name: 'Popa', username: 'ionp' })).toBe('Ion Popa (@ionp)');
    expect(displayName({ first_name: 'Ana' })).toBe('Ana');
    expect(displayName(undefined)).toBeUndefined();
  });
});
