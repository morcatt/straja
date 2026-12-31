import { describe, expect, it } from 'vitest';
import { groupCommand, type GroupCommandDeps } from '../src/bot/group-commands.js';

function deps(initial: string[] = []) {
  const state = { words: [...initial], skip: [] as string[] };
  const d: GroupCommandDeps = {
    store: { putMeta: () => undefined } as never,
    t: (_c, key, vars) => `${key}${vars ? JSON.stringify(vars) : ''}`,
    rules: () => undefined,
    now: () => 0, hasJournal: () => true,
    customWords: () => state.words,
    setCustomWords: (_c, words) => {
      state.words = words;
    },
    wordList: () => ({ title: 'Test', built: ['rule: x'], own: state.words }),
    skipWords: () => state.skip,
    setSkipWords: (_c, words) => {
      state.skip = words;
    },
    builtInWords: () => ['price', 'казино'],
  };
  return { d, state };
}

const input = (text: string, isAdmin = true) => ({ chatId: -1, fromId: 7, isAdmin, text, botUsername: 'straja_test_bot' });

describe('/kw and /unkw add and remove words for this group', () => {
  it('an admin adds a word; it is stored lowercased, once', () => {
    const { d, state } = deps();
    groupCommand(input('/kw VPN'), d);
    groupCommand(input('/kw vpn'), d);
    expect(state.words).toEqual(['vpn']);
  });

  it('a phrase after the command is kept, and the bot-name form works', () => {
    const { d, state } = deps();
    groupCommand(input('/kw@straja_test_bot ставки на футбол'), d);
    expect(state.words).toEqual(['ставки на футбол']);
  });

  it('/unkw removes it', () => {
    const { d, state } = deps(['vpn', 'казино']);
    groupCommand(input('/unkw vpn'), d);
    expect(state.words).toEqual(['казино']);
  });

  it('several words with commas are added one by one, and the answer names them', () => {
    const { d, state } = deps(['vpn']);
    const out = groupCommand(input('/kw Реклама, прокси,ставки на футбол, a, VPN'), d);
    expect(state.words).toEqual(['vpn', 'реклама', 'прокси', 'ставки на футбол']);
    const text = String(out[0]!.kind === 'say' && out[0]!.text);
    expect(text).toContain('group.kw_added{"group":"Test","words":"реклама, прокси, ставки на футбол, vpn"}');
    expect(text).toContain('group.kw_skipped{"words":"a"}');
  });

  it('/unkw takes several words, and says which were not in the list', () => {
    const { d, state } = deps(['vpn', 'казино', 'прокси']);
    const out = groupCommand(input('/unkw vpn, прокси, нет такого'), d);
    expect(state.words).toEqual(['казино']);
    const text = String(out[0]!.kind === 'say' && out[0]!.text);
    expect(text).toContain('"words":"vpn, прокси"');
    expect(text).toContain('group.kw_missing{"group":"Test","words":"нет такого"}');
  });

  it('/unkw still removes an entry that an older version saved with commas in it', () => {
    const { d, state } = deps(['один, два', 'vpn']);
    groupCommand(input('/unkw один, два'), d);
    expect(state.words).toEqual(['vpn']);
  });

  it('too short or empty is refused and nothing is stored', () => {
    const { d, state } = deps();
    const out = groupCommand(input('/kw a'), d);
    groupCommand(input('/kw'), d);
    expect(state.words).toEqual([]);
    expect(String(out[0]!.kind === 'say' && out[0]!.text)).toContain('group.kw_bad');
  });

  it('a normal member cannot add words', () => {
    const { d, state } = deps();
    const out = groupCommand(input('/kw vpn', false), d);
    expect(state.words).toEqual([]);
    expect(out).toEqual([]);
  });
});

describe('a member who types an admin command gets no public reply', () => {
  it('returns no intents at all', () => {
    const { d } = deps();
    expect(groupCommand(input('/kw vpn', false), d)).toEqual([]);
    expect(groupCommand(input('/unmute', false), d)).toEqual([]);
  });
});

describe('unmute and unban work with a user id when there is nothing to reply to', () => {
  it('/unmute <id> lifts the mute of that person', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/unmute 1234567890'), isAdmin: true }, d);
    expect(out[0]).toMatchObject({ kind: 'admin_do', actions: [{ kind: 'unmute', chatId: -1, userId: 1234567890 }] });
  });
  it('/ban <id> bans that person when there is nothing to reply to', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/ban 1234567890'), isAdmin: true }, d);
    expect(out[0]).toMatchObject({ kind: 'admin_do', actions: [{ kind: 'ban', chatId: -1, userId: 1234567890 }] });
  });
  it('/unban <id> lifts the ban of that person', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/unban 1234567890'), isAdmin: true }, d);
    expect(out[0]).toMatchObject({ kind: 'admin_do', actions: [{ kind: 'unban', chatId: -1, userId: 1234567890 }] });
  });
  it('without a reply and without an id, the admin gets a hint', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/unmute'), isAdmin: true }, d);
    expect(out[0]).toMatchObject({ kind: 'say' });
    expect(String((out[0] as { text: string }).text)).toContain('group.reply_or_id');
  });
});

describe('a reply to the bot\'s own message is not a moderation target', () => {
  it('/unmute replying to a bot message asks for an id instead of touching the bot', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/unmute'), isAdmin: true, reply: { messageId: 5, userId: 1, isBot: true } }, d);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ kind: 'say' });
  });
});

describe('an admin action is reported only after Telegram accepted it', () => {
  it('the success text is wrapped with the action, not sent on its own', () => {
    const { d } = deps();
    const out = groupCommand({ ...input('/unmute 1234567890'), isAdmin: true, messageId: 9 }, d);
    expect(out.map((i) => i.kind)).toEqual(['delete', 'admin_do']);
    const admin = out[1] as Extract<import('../src/bot/types.js').Intent, { kind: 'admin_do' }>;
    expect(admin.okText).toContain('group.unmuted_by_admin');
    expect(admin.failText).toContain('admin.failed');
  });
});

describe('/skipword switches one built-in word off for this group', () => {
  it('a built-in word is switched off; an unknown word is refused', () => {
    const { d, state } = deps();
    groupCommand(input('/skipword price'), d);
    expect(state.skip).toEqual(['price']);
    const out = groupCommand(input('/skipword blah'), d);
    expect(String((out[0] as { text: string }).text)).toContain('group.skip_unknown');
    expect(state.skip).toEqual(['price']);
  });
  it('/unskipword switches it back on', () => {
    const { d, state } = deps();
    groupCommand(input('/skipword price'), d);
    groupCommand(input('/unskipword price'), d);
    expect(state.skip).toEqual([]);
  });
});

describe('/report', () => {
  const report = (chatId: number, text?: string): string => {
    const out = groupCommand({ chatId, fromId: 9, fromName: 'Ann', isAdmin: false, text: '/report', reply: { messageId: 42, userId: 555, userName: 'Bob', text } }, deps().d);
    const j = out.find((i) => i.kind === 'journal');
    return j?.kind === 'journal' ? j.text : '';
  };

  it('links to the message in a supergroup; an ordinary group has no such links', () => {
    expect(report(-1001234567890, 'x')).toContain('https://t.me/c/1234567890/42');
    expect(report(-4567, 'x')).not.toContain('t.me');
  });

  it('says so when the message has no text', () => {
    expect(report(-1001234567890)).toContain('journal.report_no_text');
  });
});
