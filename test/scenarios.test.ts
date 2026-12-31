// Scenario tests (PROMPT.md 8, integration list). The real grammY bot runs against the fake
// Bot API over HTTP, so serialisation, parsing and error handling are exercised for real.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MemoryStore } from '../src/bot/store.js';
import { openStore } from '../src/bot/sqlite-store.js';
import { FakeBotApi } from './fakes/bot-api-server.js';

/** Handles one update and waits for its background work (journal lines, notices), so tests see the final state. */
const send = async (app: App, update: unknown): Promise<void> => {
  await app.bot.handleUpdate(update as never);
  await app.drain();
};


const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
const GROUP = -100;
const JOURNAL = -5;
const GROUP_ANON = 1087968824;
const SPAM = 'Продаю VPN на год, цена 300р, пишите в лс';
const CLEAN = 'Поднял WireGuard на DS218, работает нормально';

const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

let upd = 1000;
let mid = 1;

const chat = (id = GROUP) => ({ id, type: 'supergroup', title: 'test' });
const user = (id: number) => ({ id, is_bot: false, first_name: `u${id}` });

function message(from: number, text: string, opts: { chatId?: number; extra?: Record<string, unknown>; updateId?: number } = {}) {
  return {
    update_id: opts.updateId ?? upd++,
    message: {
      message_id: mid++,
      date: 0,
      chat: chat(opts.chatId ?? GROUP),
      from: user(from),
      text,
      ...(opts.extra ?? {}),
    },
  };
}

function edited(from: number, messageId: number, text: string) {
  return {
    update_id: upd++,
    edited_message: { message_id: messageId, date: 0, edit_date: 1, chat: chat(), from: user(from), text },
  };
}

function join(userId: number, chatId = GROUP) {
  return {
    update_id: upd++,
    chat_member: {
      chat: chat(chatId),
      from: user(userId),
      date: 0,
      old_chat_member: { status: 'left', user: user(userId) },
      new_chat_member: { status: 'member', user: user(userId) },
    },
  };
}

let api: FakeBotApi;
let app: App;
/** What the bot did, without what it sends at every start: who it is, the admin list, the "/" menu. */
const afterStart = () => api.calls.filter((c) => !['getMe', 'getChatAdministrators', 'setMyCommands'].includes(c.method));
let logs: Array<[string, Record<string, unknown>]>;

async function boot(opts: { store?: MemoryStore | ReturnType<typeof openStore>; active?: boolean } = {}): Promise<void> {
  logs = [];
  app = await createApp({
    botToken: TOKEN,
    apiRoot: api.apiRoot,
    store: opts.store ?? new MemoryStore(),
    rules,
    journalChatId: JOURNAL,
    allowUserIds: [],
    allowDomains: ['github.com'],
    activeChatIds: opts.active === false ? [] : [GROUP],
    defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 },
    sleep: async () => {},
    log: (event, data) => logs.push([event, data]),
  });
}

beforeEach(async () => {
  api = await FakeBotApi.start(TOKEN);
});

afterEach(async () => {
  await api.stop();
});

describe('new-comer with clear spam', () => {
  it('is deleted, banned, and journalled with the reasons', async () => {
    await boot();
    await send(app, join(42) as never);
    await send(app, message(42, SPAM) as never);

    expect(api.of('deleteMessage')).toHaveLength(1);
    expect(api.of('deleteMessage')[0]!.params).toMatchObject({ chat_id: GROUP });
    expect(api.of('banChatMember')).toHaveLength(1);
    expect(api.of('banChatMember')[0]!.params).toMatchObject({ chat_id: GROUP, user_id: 42 });

    const journal = api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
    expect(journal).toHaveLength(1);
    expect(String(journal[0]!.params['text'])).toContain('Why: VPN/proxy sold or promoted');
  });
});

describe('old member with clear spam (invariant 3)', () => {
  it('is deleted and muted briefly, never banned; admins are told', async () => {
    await boot();
    // No join seen: the bot counts this person as a member.
    await send(app, message(43, SPAM) as never);

    expect(api.of('deleteMessage')).toHaveLength(1);
    expect(api.of('banChatMember')).toHaveLength(0);
    const restrict = api.of('restrictChatMember');
    expect(restrict).toHaveLength(1);
    expect(restrict[0]!.params['user_id']).toBe(43);
    expect(typeof restrict[0]!.params['until_date']).toBe('number');

    const toGroup = api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP);
    expect(toGroup).toHaveLength(1);
    const toJournal = api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
    expect(String(toJournal[0]!.params['text'])).toContain('Spam deleted, member muted');
  });
});

describe('edited message', () => {
  it('a clean message edited into spam is removed', async () => {
    await boot();
    await send(app, join(44) as never);
    const first = message(44, CLEAN);
    await send(app, first as never);
    await send(app, edited(44, first.message.message_id, SPAM) as never);
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([first.message.message_id]);
  });
});

describe('duplicate delivery', () => {
  it('the same update is acted on once', async () => {
    await boot();
    await send(app, join(45) as never);
    const u = message(45, SPAM, { updateId: 7777 });
    await send(app, u as never);
    await send(app, u as never);
    expect(api.of('banChatMember')).toHaveLength(1);
  });

  it('the same update is not acted on again after a restart', async () => {
    const dir = mkdtempSync(pathJoin(tmpdir(), 'straja-restart-'));
    try {
      const path = pathJoin(dir, 'straja.db');
      const u = message(46, SPAM, { updateId: 8888 });

      const s1 = openStore(path);
      await boot({ store: s1 });
      await send(app, join(46) as never);
      await send(app, u as never);
      expect(api.of('banChatMember')).toHaveLength(1);
      s1.close();

      api.reset();
      const s2 = openStore(path);
      await boot({ store: s2 });
      await send(app, u as never);
      // Only read calls are allowed (admin list); no action may be repeated.
      expect(afterStart()).toEqual([]);
      s2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('exemptions (invariant 2)', () => {
  it('an admin posting spam is left alone', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, message(7, SPAM) as never);
    expect(afterStart()).toEqual([]);
  });

  it('an anonymous admin posting spam is left alone', async () => {
    await boot();
    await send(app, message(GROUP_ANON, SPAM, { extra: { sender_chat: chat() } }) as never);
    expect(api.of('deleteMessage')).toEqual([]);
  });

  it('a post sent as a channel is left alone', async () => {
    await boot();
    const channelId = -200;
    await send(app, message(9, SPAM, { extra: { sender_chat: { id: channelId, type: 'channel', title: 'c' } } }) as never);
    expect(api.of('deleteMessage')).toEqual([]);
  });

  it('an auto-forwarded post from the linked channel is left alone', async () => {
    await boot();
    await send(app, message(9, SPAM, { extra: { is_automatic_forward: true } }) as never);
    expect(api.of('deleteMessage')).toEqual([]);
  });

  it('the bot does not act on its own messages', async () => {
    await boot();
    await send(app, message(app.botId, SPAM) as never);
    expect(api.of('deleteMessage')).toEqual([]);
  });
});

describe('observe mode (invariant 4)', () => {
  it('a chat that is not activated only journals and deletes nothing', async () => {
    await boot({ active: false });
    await send(app, join(47, -300) as never);
    await send(app, message(47, SPAM, { chatId: -300 }) as never);
    expect(api.of('deleteMessage')).toEqual([]);
    expect(api.of('banChatMember')).toEqual([]);
    const journal = api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
    expect(String(journal[0]!.params['text'])).toContain('OBSERVE');
  });
});

describe('Telegram failures (PROMPT.md 8: 429, broken actions)', () => {
  it('429 with retry_after: the delete is retried and succeeds', async () => {
    await boot();
    await send(app, join(48) as never);
    api.failures.push({ method: 'deleteMessage', status: 429, body: { description: 'Too Many Requests', parameters: { retry_after: 0 } } });
    await send(app, message(48, SPAM) as never);
    expect(api.of('deleteMessage')).toHaveLength(2);
    expect(api.of('banChatMember')).toHaveLength(1);
  });

  it('a failed delete does not stop the ban', async () => {
    await boot();
    await send(app, join(49) as never);
    api.failures.push({ method: 'deleteMessage', status: 400, body: { description: 'Bad Request: message to delete not found' } });
    await send(app, message(49, SPAM) as never);
    expect(api.of('banChatMember')).toHaveLength(1);
    expect(logs.some(([e, d]) => e === 'action_failed' && d['kind'] === 'delete')).toBe(true);
  });

  it('if the admin list cannot be read, the message is skipped (fail-open)', async () => {
    api.adminListFails = true;
    await boot();
    await send(app, join(50) as never);
    await send(app, message(50, SPAM) as never);
    expect(api.of('deleteMessage')).toEqual([]);
    expect(api.of('banChatMember')).toEqual([]);
    expect(logs.some(([e]) => e === 'admin_list_failed')).toBe(true);
  });
});

describe('invariant 5 on the real bot', () => {
  it('a join wave (raid) does not trip the brake, and the chat stays active', async () => {
    await boot();
    for (let i = 0; i < 200; i++) await send(app, join(1000 + i) as never);
    // Joining causes no Telegram actions at all.
    expect(afterStart()).toEqual([]);
    for (let i = 0; i < 15; i++) await send(app, message(1000 + i, SPAM) as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('active');
  });

  it('many hard actions without a raid trip the brake and journal it', async () => {
    await boot();
    for (let i = 0; i < 11; i++) await send(app, message(2000 + i, SPAM) as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');
    const journal = api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
    expect(journal.some((c) => String(c.params['text']).includes('BRAKE'))).toBe(true);
  });
});

function callback(fromId: number, data: string, journalText: string) {
  return {
    update_id: upd++,
    callback_query: {
      id: `cb${upd}`,
      from: user(fromId),
      chat_instance: 'x',
      data,
      message: { message_id: 1, date: 0, chat: chat(JOURNAL), text: journalText },
    },
  };
}

/** Sets up a banned new-comer and returns the journal message the bot sent. */
async function bannedNewcomer(id: number): Promise<{ journalText: string; undoButton: string; correctButton: string }> {
  await send(app, join(id) as never);
  await send(app, message(id, SPAM) as never);
  const j = api.of('sendMessage').find((c) => c.params['chat_id'] === JOURNAL && c.params['reply_markup'] !== undefined);
  const kb = (j!.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
  return {
    journalText: String(j!.params['text']),
    undoButton: kb[0]!.callback_data,
    correctButton: kb[1]!.callback_data,
  };
}

describe('what counts as a clean message of a newcomer', () => {
  it('the "joined the group" note and a sticker do not count; a text message does', async () => {
    await boot();
    await send(app, join(70) as never);
    const bare = (extra: object) => ({ update_id: upd++, message: { message_id: mid++, date: 0, chat: chat(GROUP), from: user(70), ...extra } });
    await send(app, bare({ new_chat_members: [user(70)] }) as never);
    await send(app, bare({ sticker: { file_id: 'x' } }) as never);
    expect(app.env.store.getUser(GROUP, 70)?.cleanMessages).toBe(0);
    await send(app, message(70, CLEAN) as never);
    expect(app.env.store.getUser(GROUP, 70)?.cleanMessages).toBe(1);
  });
});

describe('journal buttons (PROMPT.md 2.6)', () => {
  it('a real action is journalled with the two buttons', async () => {
    await boot();
    const { undoButton, correctButton } = await bannedNewcomer(60);
    expect(undoButton).toMatch(/^u:[A-Za-z0-9_-]{8,32}$/);
    expect(correctButton).toMatch(/^c:[A-Za-z0-9_-]{8,32}$/);
  });

  it('an admin pressing "undo" lifts the ban and reposts the text', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const { journalText, undoButton } = await bannedNewcomer(61);
    api.reset();
    await send(app, callback(7, undoButton, journalText) as never);

    const unban = api.of('unbanChatMember');
    expect(unban).toHaveLength(1);
    expect(unban[0]!.params).toMatchObject({ chat_id: GROUP, user_id: 61, only_if_banned: true });
    const repost = api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP);
    expect(String(repost[0]!.params['text'])).toContain(SPAM);
    expect(api.of('answerCallbackQuery')).toHaveLength(1);
  });

  it('a non-admin pressing "undo" changes nothing', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const { journalText, undoButton } = await bannedNewcomer(62);
    api.reset();
    await send(app, callback(99, undoButton, journalText) as never);
    expect(api.of('unbanChatMember')).toEqual([]);
    expect(api.of('sendMessage')).toEqual([]);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('Only group admins');
  });

  it('"undo" works once: a second press is refused', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const { journalText, undoButton } = await bannedNewcomer(63);
    await send(app, callback(7, undoButton, journalText) as never);
    api.reset();
    await send(app, callback(7, undoButton, journalText) as never);
    expect(api.of('unbanChatMember')).toEqual([]);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('Nothing to do');
  });

  it('"correct" removes the record, so the action cannot be undone later', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const { journalText, correctButton, undoButton } = await bannedNewcomer(64);
    await send(app, callback(7, correctButton, journalText) as never);
    api.reset();
    await send(app, callback(7, undoButton, journalText) as never);
    expect(api.of('unbanChatMember')).toEqual([]);
  });

  it('callback_data that was changed by hand is ignored', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const { journalText } = await bannedNewcomer(65);
    api.reset();
    await send(app, callback(7, 'u:AAAAAAAAAAAAAAAA', journalText) as never);
    await send(app, callback(7, 'drop table users', journalText) as never);
    expect(api.of('unbanChatMember')).toEqual([]);
    expect(api.of('sendMessage')).toEqual([]);
  });
});

describe('group becomes a supergroup', () => {
  const NEW = -1001;

  it('settings, users and the newcomer history move to the new id; repeated events are harmless', async () => {
    await boot();
    await send(app, join(80) as never);
    // Old group announces the migration.
    const oldSide = {
      update_id: upd++,
      message: { message_id: mid++, date: 0, chat: { id: GROUP, type: 'group', title: 't' }, migrate_to_chat_id: NEW },
    };
    // New supergroup announces where it came from.
    const newSide = {
      update_id: upd++,
      message: { message_id: mid++, date: 0, chat: chat(NEW), migrate_from_chat_id: GROUP },
    };
    await send(app, oldSide as never);
    await send(app, newSide as never);
    await send(app, newSide as never); // repeated: no effect

    expect(app.env.store.getChat(NEW)?.mode).toBe('active');
    expect(app.env.store.getChat(GROUP)).toBeUndefined();
    expect(app.env.store.getUser(NEW, 80)).toBeDefined();
    expect(app.env.store.getUser(GROUP, 80)).toBeUndefined();

    // Spam from the same person in the new chat is handled as a newcomer: banned there.
    api.reset();
    await send(app, message(80, SPAM, { chatId: NEW }) as never);
    expect(api.of('banChatMember')[0]!.params).toMatchObject({ chat_id: NEW, user_id: 80 });
  });
});

describe('secrets in logs', () => {
  it('the token never appears in what the bot logs', async () => {
    api.adminListFails = true;
    await boot();
    await send(app, message(51, CLEAN) as never);
    expect(JSON.stringify(logs)).not.toContain(TOKEN);
  });
});

describe('spam in the name of someone who joins', () => {
  type Who = { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string };
  const who = (id: number, first_name: string, extra: Partial<Who> = {}): Who => ({ id, is_bot: false, first_name, ...extra });
  /** The member update. */
  const joined = (u: Who, by: { id: number } = u) => ({
    update_id: upd++,
    chat_member: { chat: chat(), from: { ...user(by.id), ...by }, date: 0, old_chat_member: { status: 'left', user: u }, new_chat_member: { status: 'member', user: u } },
  });
  /** Telegram's note in the chat: "X joined the group". */
  const note = (us: Who[], by: { id: number } = us[0]!, field: 'new_chat_members' | 'left_chat_member' = 'new_chat_members') => ({
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(), from: { ...user(by.id), ...by }, [field]: field === 'left_chat_member' ? us[0] : us },
  });
  const says = (u: Who, text: string) => ({ update_id: upd++, message: { message_id: mid++, date: 0, chat: chat(), from: u, text } });
  const journal = () => api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
  const PORN = () => who(700, 'Порно тут', { username: 'free_video' });

  it('is banned at once and the note with the name is removed; one report, whichever update comes first', async () => {
    for (const noteFirst of [false, true]) {
      api.reset();
      await boot();
      const u = PORN();
      const n = note([u]);
      for (const x of noteFirst ? [n, joined(u)] : [joined(u), n]) await send(app, x);
      expect(api.of('banChatMember')).toHaveLength(1);
      expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([n.message.message_id]);
      expect(journal()).toHaveLength(1);
      expect(String(journal()[0]!.params['text'])).toContain('Spam in the name: banned when joining');
      expect(String(journal()[0]!.params['text'])).toContain('Why: in the name: porn');
      expect(api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP)).toHaveLength(0);
    }
  });

  it('the note "X was removed" goes too', async () => {
    await boot();
    const u = PORN();
    await send(app, joined(u));
    const left = note([u], { id: 1 }, 'left_chat_member');
    await send(app, left);
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([left.message.message_id]);
  });

  it('catches the username, split and lookalike letters, and the words of the group', async () => {
    for (const u of [who(701, 'Anna', { username: 'hot_porn_4u' }), who(702, 'П.О.Р.Н.О'), who(703, 'пopнo'), who(704, 'Ира ❤️ LAG53'), who(705, 'Казино', { last_name: 'бонус' })]) {
      api.reset();
      const store = new MemoryStore();
      store.putMeta(`custom_words:${GROUP}`, JSON.stringify(['lag53']));
      await boot({ store });
      await send(app, joined(u));
      expect(api.of('banChatMember'), u.first_name).toHaveLength(1);
    }
  });

  it('ordinary names are left alone', async () => {
    await boot();
    for (const [i, n] of ['Алексей', 'Alex Essex', 'xxx_dima_xxx', 'Форд Эскорт', 'VPN-мастер', 'Дмитрий С.', 'MAX88', '日本', ''].entries()) {
      const u = who(720 + i, n);
      await send(app, joined(u));
      await send(app, note([u]));
    }
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(api.of('deleteMessage')).toHaveLength(0);
    expect(journal()).toHaveLength(0);
  });

  it('a link or a channel in the name is only reported', async () => {
    await boot();
    const u = who(730, 'Anna @best_channel');
    await send(app, joined(u));
    await send(app, note([u]));
    await send(app, says(u, CLEAN));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(api.of('deleteMessage')).toHaveLength(0);
    expect(journal()).toHaveLength(1);
    expect(String(journal()[0]!.params['text'])).toContain('Suspicious name');
  });

  it('observe mode only reports, once', async () => {
    await boot({ active: false });
    const u = PORN();
    await send(app, joined(u));
    await send(app, note([u]));
    await send(app, says(u, CLEAN));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(api.of('deleteMessage')).toHaveLength(0);
    expect(journal()).toHaveLength(1);
    expect(String(journal()[0]!.params['text'])).toContain('OBSERVE');
  });

  it('admins, bots and people added by an admin are not judged by their name', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, joined(who(7, 'Порно админ')));
    await send(app, joined({ ...PORN(), id: 740, is_bot: true }));
    await send(app, joined({ ...PORN(), id: 741 }, { id: 7 }));
    await send(app, note([{ ...PORN(), id: 742 }], { id: 7 }));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(journal()).toHaveLength(0);
  });

  it('no admin list: nobody is judged by their name (fail-open)', async () => {
    api.adminListFails = true;
    await boot();
    await send(app, joined(PORN()));
    expect(api.of('banChatMember')).toHaveLength(0);
  });

  it('a newcomer who changes the name later is caught at the next message', async () => {
    await boot();
    await send(app, joined(who(750, 'Anna')));
    await send(app, says(who(750, 'Порно тут'), 'Привет'));
    expect(api.of('deleteMessage')).toHaveLength(1);
    expect(api.of('banChatMember')).toHaveLength(1);
    expect(String(journal()[0]!.params['text'])).toMatch(/message deleted, user banned[\s\S]*in the name: porn[\s\S]*Text: Привет/);
  });

  it('an old member is never banned for the name; the admins hear about it once', async () => {
    await boot();
    for (let i = 0; i < 3; i++) await send(app, says(who(760, 'Порно тут'), CLEAN));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(api.of('deleteMessage')).toHaveLength(0);
    expect(journal()).toHaveLength(1);
  });

  it('"undo" lifts the ban, never posts the name in the group, learns nothing, and the person can come back', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, joined(PORN()));
    const j = journal()[0]!;
    const kb = (j.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
    api.reset();
    await send(app, callback(7, kb[0]!.callback_data, String(j.params['text'])));
    expect(api.of('unbanChatMember')).toHaveLength(1);
    expect(api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP)).toHaveLength(0);
    expect(app.env.store.getMeta('classifier')).toBeUndefined();
    await send(app, joined(PORN()));
    await send(app, note([PORN()]));
    await send(app, says(PORN(), CLEAN));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(api.of('deleteMessage')).toHaveLength(0);
  });

  it('only the forgiven name is forgiven: a different spam name later is judged again', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, joined(PORN()));
    const j = journal()[0]!;
    const kb = (j.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
    await send(app, callback(7, kb[0]!.callback_data, String(j.params['text'])));
    api.reset();
    // Still a newcomer, new spam name: banned again.
    await send(app, joined(PORN()));
    await send(app, says({ ...PORN(), first_name: 'Казино бонус' }, CLEAN));
    expect(api.of('banChatMember')).toHaveLength(1);
  });

  it('months later, as a regular member with a new spam name: reported, not banned; the spam itself is removed', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, joined(PORN()));
    const j = journal()[0]!;
    const kb = (j.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]!;
    await send(app, callback(7, kb[0]!.callback_data, String(j.params['text'])));
    for (let i = 0; i < 6; i++) await send(app, says(PORN(), CLEAN));
    api.reset();
    const stolen = { ...PORN(), first_name: 'Казино бонус' };
    await send(app, says(stolen, CLEAN));
    expect(api.of('banChatMember')).toHaveLength(0);
    expect(String(journal()[0]!.params['text'])).toContain('Suspicious name');
    await send(app, says(stolen, SPAM));
    expect(api.of('deleteMessage')).toHaveLength(1);
    expect(api.of('restrictChatMember')).toHaveLength(1);
    expect(api.of('banChatMember')).toHaveLength(0);
  });

  it('/unban by id: the person can come back with the name they have, but not with another spam name', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    await send(app, message(7, '/unban 1234567'));
    api.reset();
    await send(app, joined({ ...PORN(), id: 1234567 }));
    expect(api.of('banChatMember')).toHaveLength(0);
    await send(app, says({ ...PORN(), id: 1234567, first_name: 'Казино бонус' }, CLEAN));
    expect(api.of('banChatMember')).toHaveLength(1);
  });

  it('someone banned for the name hears that it was the name, and can ask for a check', async () => {
    await boot();
    api.botRights.set(GROUP, { status: 'kicked', user: { id: 700, is_bot: false, first_name: 'x' } });
    await send(app, joined(PORN()));
    api.reset();
    await send(app, { update_id: upd++, message: { message_id: mid++, date: 0, chat: { id: 700, type: 'private', first_name: 'x' }, from: PORN(), text: '/start' } });
    const dm = api.of('sendMessage').find((c) => c.params['chat_id'] === 700)!;
    expect(String(dm.params['text'])).toContain('took your name for an advertisement');
    const ask = (dm.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> }).inline_keyboard[0]![0]!.callback_data;
    await send(app, { update_id: upd++, callback_query: { id: 'q', from: PORN(), chat_instance: 'x', data: ask, message: { message_id: 1, date: 0, chat: { id: 700, type: 'private' }, text: 'x' } } });
    expect(String(journal().at(-1)!.params['text'])).toContain('ban for the name was a mistake');
  });

  it('a wave of 25 is banned to the last one; a rule that is far too wide still hits the brake', async () => {
    await boot();
    for (let i = 0; i < 25; i++) await send(app, note([{ ...PORN(), id: 800 + i }]));
    expect(api.of('banChatMember')).toHaveLength(25);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('active');
    for (let i = 0; i < 10; i++) await send(app, note([{ ...PORN(), id: 900 + i }]));
    expect(api.of('banChatMember')).toHaveLength(30);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');
  });
});
