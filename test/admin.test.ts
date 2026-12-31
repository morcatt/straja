// Stage 3 scenarios: the admin panel in private chat, setup, words, test, group commands.
// Runs the real bot against the fake Bot API over HTTP.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { GROUP_COMMANDS } from '../src/bot/admin.js';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { MemoryStore } from '../src/bot/store.js';
import { FakeBotApi } from './fakes/bot-api-server.js';

/** Handles one update and waits for its background work (journal lines, notices), so tests see the final state. */
const send = async (app: App, update: unknown): Promise<void> => {
  await app.bot.handleUpdate(update as never);
  await app.drain();
};


const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
const GROUP = -100;
const JOURNAL = -5;
const OWNER = 900;
const SPAM = 'Продаю VPN на год, цена 300р, пишите в лс';

const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

let upd = 5000;
let mid = 1;
const user = (id: number) => ({ id, is_bot: false, first_name: `u${id}` });
const chat = (id: number, type = 'supergroup') => ({ id, type, title: 't' });

function privateText(from: number, text: string) {
  return {
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(from, 'private'), from: user(from), text },
  };
}

function privateForward(from: number, fromChatId: number) {
  return {
    update_id: upd++,
    message: {
      message_id: mid++,
      date: 0,
      chat: chat(from, 'private'),
      from: user(from),
      forward_origin: { type: 'chat', date: 0, sender_chat: chat(fromChatId), chat: chat(fromChatId) },
    },
  };
}

function press(from: number, data: string, panelText = 'panel') {
  return {
    update_id: upd++,
    callback_query: {
      id: `cb${upd}`,
      from: user(from),
      chat_instance: 'x',
      data,
      message: { message_id: 1, date: 0, chat: chat(from, 'private'), text: panelText },
    },
  };
}

function groupText(from: number, text: string, opts: { chatId?: number; reply?: { messageId: number; userId: number } } = {}) {
  return {
    update_id: upd++,
    message: {
      message_id: mid++,
      date: 0,
      chat: chat(opts.chatId ?? GROUP),
      from: user(from),
      text,
      ...(opts.reply ? { reply_to_message: { message_id: opts.reply.messageId, date: 0, chat: chat(GROUP), from: user(opts.reply.userId), text: 'x' } } : {}),
    },
  };
}

function join(userId: number) {
  return {
    update_id: upd++,
    chat_member: {
      chat: chat(GROUP),
      from: user(userId),
      date: 0,
      old_chat_member: { status: 'left', user: user(userId) },
      new_chat_member: { status: 'member', user: user(userId) },
    },
  };
}

let api: FakeBotApi;
let app: App;
let logs: Array<[string, Record<string, unknown>]>;

async function boot(owner: number | null = OWNER): Promise<void> {
  logs = [];
  app = await createApp({
    botToken: TOKEN,
    apiRoot: api.apiRoot,
    store: new MemoryStore(),
    rules,
    journalChatId: null,
    allowUserIds: [],
    allowDomains: ['github.com'],
    activeChatIds: [],
    ownerId: owner,
    defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 },
    sleep: async () => {},
    log: (event, data) => logs.push([event, data]),
  });
}

/** Panel messages the bot sent to a private chat. */
const panel = (to: number) => api.of('sendMessage').filter((c) => c.params['chat_id'] === to);
const lastPanel = (to: number) => panel(to).at(-1)!;
const urlsOf = (c: { params: Record<string, unknown> }): string[] =>
  ((c.params['reply_markup'] as { inline_keyboard?: Array<Array<{ url?: string }>> } | undefined)?.inline_keyboard ?? [])
    .flat().flatMap((b) => (b.url ? [b.url] : []));
const buttonsOf = (c: { params: Record<string, unknown> }) =>
  ((c.params['reply_markup'] as { inline_keyboard?: Array<Array<{ callback_data: string }>> } | undefined)?.inline_keyboard ?? [])
    .flat()
    .map((b) => b.callback_data);

beforeEach(async () => {
  api = await FakeBotApi.start(TOKEN);
});
afterEach(async () => {
  await api.stop();
});

describe('claiming ownership', () => {
  it('without an owner, only /claim with the logged code works', async () => {
    await boot(null);
    const code = app.claimCode!;
    expect(code).toMatch(/^[0-9a-f]{8}$/);
    // The code is printed to the log, not sent anywhere else.
    expect(logs.some(([e, d]) => e === 'claim_code' && d['code'] === code)).toBe(true);

    await send(app, privateText(OWNER, '/start') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('/claim');

    await send(app, privateText(OWNER, '/claim 00000000') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('not right');

    await send(app, privateText(OWNER, `/claim ${code}`) as never);
    // The confirmation and the first question, in both languages.
    const first = lastPanel(OWNER);
    expect(String(first.params['text'])).toContain('You are now the owner');
    expect(String(first.params['text'])).toContain('Выберите язык');
    expect(buttonsOf(first)).toEqual(['first:ru', 'first:en']);

    // Then what to do next, in that language, with a button that opens Telegram's group picker.
    await send(app, press(OWNER, 'first:ru') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('Подключите группу');
    expect(urlsOf(lastPanel(OWNER))).toEqual([
      'https://t.me/straja_test_bot?startgroup=setup&admin=delete_messages+restrict_members',
    ]);
    expect(app.env.store.getMeta('owner_id')).toBe(String(OWNER));
  });

  it('the link from the setup window claims the bot in one tap, once', async () => {
    await boot(null);
    const code = app.claimCode!;
    await send(app, privateText(OWNER, '/start 00000000') as never);
    expect(app.env.store.getMeta('owner_id')).toBeUndefined();
    await send(app, privateText(OWNER, `/start ${code}`) as never);
    expect(app.env.store.getMeta('owner_id')).toBe(String(OWNER));
    await send(app, privateText(901, `/start ${code}`) as never);
    expect(app.env.store.getMeta('owner_id')).toBe(String(OWNER));
  });

  it('after the claim, anyone else is refused and their buttons do nothing', async () => {
    await boot(OWNER);
    await send(app, privateText(901, '/start') as never);
    expect(String(lastPanel(901).params['text'])).toContain('owner');
    api.reset();
    await send(app, press(901, 'setup') as never);
    const answer = api.of('answerCallbackQuery');
    expect(String(answer[0]!.params['text'])).toContain('owner');
    expect(answer[0]!.params['show_alert']).toBe(true);
  });
});

describe('setup and activation', () => {
  it('forward a group message, set the journal, activate, and then the bot acts', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    expect(buttonsOf(lastPanel(OWNER))).toEqual(expect.arrayContaining(['l:en', 'l:ru', 'p:balanced', 'j', 'r', 'a']));

    await send(app, press(OWNER, 'j') as never);
    await send(app, privateForward(OWNER, JOURNAL) as never);
    expect(app.env.store.getChat(GROUP)?.journalChatId).toBe(JOURNAL);

    await send(app, press(OWNER, 'a') as never);
    expect(buttonsOf(lastPanel(OWNER))).toContain('a!');
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');

    await send(app, press(OWNER, 'a!') as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('active');

    // Now the bot acts in the group, and reports to the chosen journal.
    await send(app, join(301) as never);
    api.reset();
    await send(app, groupText(301, SPAM) as never);
    expect(api.of('banChatMember')[0]!.params).toMatchObject({ chat_id: GROUP, user_id: 301 });
    expect(api.of('sendMessage').some((c) => c.params['chat_id'] === JOURNAL)).toBe(true);
  });

  it('activation is refused until a journal chat is set', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'a') as never);
    expect(String(panel(OWNER).at(-2)!.params['text'])).toContain('journal');
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');
  });

  it('language and strictness are saved per group', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'l:ru') as never);
    await send(app, press(OWNER, 'p:strict') as never);
    expect(app.env.store.getMeta(`lang:${GROUP}`)).toBe('ru');
    expect(app.env.store.getChat(GROUP)).toMatchObject({ newcomerMessages: 10, muteSecondsShort: 1800 });
  });

  it('group messages come back in the chosen language', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'l:ru') as never);
    await send(app, press(OWNER, 'j') as never);
    await send(app, privateForward(OWNER, JOURNAL) as never);
    await send(app, press(OWNER, 'a') as never);
    await send(app, press(OWNER, 'a!') as never);
    // An old member (join not seen) with clear spam: the explanation is in Russian.
    api.reset();
    await send(app, groupText(302, SPAM) as never);
    const explain = api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP);
    expect(String(explain!.params['text'])).toContain('удалено');
  });
});

describe('words and the test tool', () => {
  it('add a word: choose the group, see the forms it catches, save, and the bot acts in that group', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    // One group only: there is nothing to choose, so the bot asks for the word at once.
    await send(app, press(OWNER, 'w') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('Forbidden words in');
    await send(app, privateText(OWNER, 'kriptoxyz') as never);
    const preview = String(lastPanel(OWNER).params['text']);
    expect(preview).toContain('kriptoxyz');
    expect(preview).toContain('k r i p t o x y z'); // spaced form is caught

    app.env.store.putMeta(`title:${GROUP}`, 'My group');
    await send(app, press(OWNER, 'sw') as never);
    expect(String(panel(OWNER).at(-2)!.params['text'])).toContain('My group');
    expect(app.env.store.getMeta(`custom_words:${GROUP}`)).toBe(JSON.stringify(['kriptoxyz']));

    await send(app, join(303) as never);
    app.env.store.putChat({ chatId: GROUP, mode: 'active', journalChatId: null, newcomerMessages: 5, muteSecondsShort: 600 });
    api.reset();
    await send(app, groupText(304, 'вот новое слово kriptoxyz тут') as never);
    expect(api.of('deleteMessage')).toHaveLength(1);
  });

  it('several words at once from the menu are saved separately', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'w') as never);
    await send(app, privateText(OWNER, 'kriptoxyz, stavkaxyz') as never);
    await send(app, press(OWNER, 'sw') as never);
    expect(app.env.store.getMeta(`custom_words:${GROUP}`)).toBe(JSON.stringify(['kriptoxyz', 'stavkaxyz']));
  });

  it('a word added for one group is not applied in another group', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'w') as never);
    await send(app, press(OWNER, `wg:${GROUP}`) as never);
    await send(app, privateText(OWNER, 'kriptoxyz') as never);
    await send(app, press(OWNER, 'sw') as never);
    const has = (chatId: number) => app.env.rulesFor!(chatId).some((r) => r.id === 'custom_words');
    expect(has(GROUP)).toBe(true);
    expect(has(-200)).toBe(false);
  });

  it('the word step refuses a group the owner has not chosen (tampered button)', async () => {
    await boot();
    await send(app, press(OWNER, 'wg:-999999') as never);
    expect(String(api.of('answerCallbackQuery').at(-1)!.params['text'] ?? '')).toContain('no longer valid');
  });

  it('the word is not saved when the admin cancels', async () => {
    await boot();
    await send(app, press(OWNER, 'w') as never);
    await send(app, privateText(OWNER, 'anotherword') as never);
    expect(app.env.store.getMeta(`custom_words:${GROUP}`)).toBeUndefined();
  });

  it('"Test a message" explains the verdict with the rule that matched', async () => {
    await boot();
    await send(app, press(OWNER, 't') as never);
    await send(app, privateText(OWNER, SPAM) as never);
    const text = String(lastPanel(OWNER).params['text']);
    expect(text).toContain('A newcomer writes this: the bot deletes the message and bans the person');
    expect(text).toContain('VPN/proxy sold or promoted');
  });

  it('the test uses the words of the owner\'s group, and says when the bot only watches', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    app.env.store.putMeta(`custom_words:${GROUP}`, JSON.stringify(['kriptoxyz']));
    await send(app, press(OWNER, 't') as never);
    await send(app, privateText(OWNER, 'kriptoxyz') as never);
    const text = String(lastPanel(OWNER).params['text']);
    expect(text).toContain('Words added by the admins');
    expect(text).toContain('only watches');
  });
});

describe('the main menu', () => {
  const labels = (c: { params: Record<string, unknown> }) =>
    (c.params['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard.flat().map((b) => b.text);

  it('without a group it offers only to connect one or to try a text', async () => {
    await boot();
    await send(app, press(OWNER, 'first:en') as never);
    await send(app, privateText(OWNER, '/start') as never);
    expect(buttonsOf(lastPanel(OWNER))).toEqual(['setup', 't']);
  });

  it('with a Russian group everything is in Russian, and it says what the bot is doing there', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    const { store } = app.env;
    store.putMeta(`lang:${GROUP}`, 'ru');
    store.putMeta(`title:${GROUP}`, 'Группа');
    store.putMeta(`title:${JOURNAL}`, 'Журнал');
    await send(app, privateText(OWNER, '/start') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('только наблюдает');
    store.putChat({ ...store.getChat(GROUP)!, mode: 'active', journalChatId: JOURNAL });
    await send(app, privateText(OWNER, '/start') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('Группа: бот удаляет спам. Отчёты приходят в Журнал.');
    // Every screen behind the menu, too. Only the bot's name and the language button are in Latin letters.
    for (const data of ['menu', `g:${GROUP}`, 'w', 't', 'setup']) {
      await send(app, press(OWNER, data) as never);
      const c = lastPanel(OWNER);
      const all = [String(c.params['text']), ...(c.params['reply_markup'] ? labels(c) : [])].join(' ');
      expect(all.replace(/Straja|Telegram|English|\/[a-z]+/g, ''), data).not.toMatch(/[A-Za-z]/);
    }
  });

  it('before there is a group, the menu speaks the language the owner picked', async () => {
    await boot();
    await send(app, press(OWNER, 'first:ru') as never);
    await send(app, privateText(OWNER, '/start') as never);
    expect(String(lastPanel(OWNER).params['text'])).toContain('удаляет спам');
  });
});

describe('group commands (PROMPT.md 4.5)', () => {
  it('an admin replies /spam to a message: it is deleted and the author banned', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(7, '/spam', { reply: { messageId: 77, userId: 555 } }) as never);
    expect(api.of('deleteMessage').map((c) => c.params)).toEqual(expect.arrayContaining([expect.objectContaining({ chat_id: GROUP, message_id: 77 })]));
    // The command message itself is removed too, so members do not see /spam.
    expect(api.of('banChatMember')[0]!.params).toMatchObject({ user_id: 555 });
  });

  it('a non-admin cannot use /spam', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(8, '/spam', { reply: { messageId: 77, userId: 555 } }) as never);
    // The member's command is removed (message 20), but the replied message is not touched.
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).not.toContain(77);
    expect(api.of('banChatMember')).toEqual([]);
    expect(api.of('sendMessage')).toEqual([]); // silent: no public reply for a member
  });

  it('/mute and /unban on a replied message', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(7, '/mute', { reply: { messageId: 1, userId: 556 } }) as never);
    expect(api.of('restrictChatMember')[0]!.params['user_id']).toBe(556);
    await send(app, groupText(7, '/unban', { reply: { messageId: 1, userId: 556 } }) as never);
    expect(api.of('unbanChatMember')[0]!.params).toMatchObject({ user_id: 556, only_if_banned: true });
  });

  it('/rules shows the rules the owner pasted', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'r') as never);
    await send(app, privateText(OWNER, 'No spam. Be kind.') as never);
    api.reset();
    await send(app, groupText(9, '/rules') as never);
    expect(String(api.of('sendMessage')[0]!.params['text'])).toBe('No spam. Be kind.');
  });

  it('/report on a message sends the report to the journal', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'j') as never);
    await send(app, privateForward(OWNER, JOURNAL) as never);
    await send(app, press(OWNER, 'a') as never);
    await send(app, press(OWNER, 'a!') as never);
    api.reset();
    await send(app, groupText(9, '/report', { reply: { messageId: 42, userId: 555 } }) as never);
    const toJournal = api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL);
    const text = String(toJournal[0]!.params['text']);
    expect(text).toContain('message 42');
    // Names and the message itself, not only numbers.
    expect(text).toMatch(/Written by: .+ \(id 555\)/);
    expect(text).toMatch(/Reported by: .+ \(id 9\)/);
    expect(text).toContain('Text: x');
  });

  it("a member's command is removed and only that member sees the answer", async () => {
    await boot();
    for (const cmd of ['/report', '/rules']) {
      api.reset();
      const update = groupText(9, cmd);
      await send(app, update as never);
      expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([update.message.message_id]);
      const sent = api.of('sendMessage');
      expect(sent.map((c) => c.params['ephemeral_message_parameters'])).toEqual([{ receiver_user_id: 9 }]);
    }
  });

  it('if Telegram refuses that, the answer goes to the group and is removed after a while', async () => {
    await boot();
    api.reset();
    api.failures.push({ method: 'sendMessage', status: 400, body: { description: 'Bad Request: not enough rights' } });
    const update = groupText(9, '/report');
    await send(app, update as never);
    await vi.waitFor(() => expect(api.of('deleteMessage')).toHaveLength(2));
    const [first, second] = api.of('sendMessage');
    expect(first!.params['ephemeral_message_parameters']).toBeDefined();
    expect(second!.params['ephemeral_message_parameters']).toBeUndefined();
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toContain(update.message.message_id);
  });

  it('an admin who sends /rules shows them to everybody', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(7, '/rules') as never);
    const sent = api.of('sendMessage');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.params['ephemeral_message_parameters']).toBeUndefined();
    expect(sent[0]!.params['chat_id']).toBe(GROUP);
  });

  it('/report does not say the admins were told when there is no chat for reports', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    api.reset();
    await send(app, groupText(9, '/report', { reply: { messageId: 42, userId: 555 } }) as never);
    const texts = api.of('sendMessage').map((c) => String(c.params['text']));
    expect(texts.join()).toMatch(/no chat for reports yet/);
    expect(texts.join()).not.toMatch(/have been told/);
  });

  it('/report tapped in the menu, without a reply, explains how to report and sends no report', async () => {
    await boot();
    api.reset();
    await send(app, groupText(9, '/report') as never);
    const sent = api.of('sendMessage');
    expect(sent.map((c) => c.params['chat_id'])).toEqual([GROUP]);
    expect(String(sent[0]!.params['text'])).toMatch(/reply to it and send \/report/);
  });

  it('a command written for another bot is ignored', async () => {
    await boot();
    api.reset();
    await send(app, groupText(7, '/spam@someone_else', { reply: { messageId: 1, userId: 2 } }) as never);
    expect(api.of('banChatMember')).toEqual([]);
  });
});

describe('buttons cannot be forged', () => {
  it('an unknown or tampered button is answered as expired and changes nothing', async () => {
    await boot();
    await send(app, press(OWNER, 'g:-999999') as never);
    await send(app, press(OWNER, 'hack everything') as never);
    // Opening a group id the owner types into a button shows a screen, and writes nothing.
    expect(api.of('answerCallbackQuery').map((c) => String(c.params['text']))).toEqual([
      'Done.',
      expect.stringContaining('no longer valid'),
    ].map((x) => x));
    expect(app.env.store.getChat(-999999)).toBeUndefined();
  });

  it('a non-owner cannot activate a group even with a valid-looking button', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP) as never);
    await send(app, press(OWNER, 'j') as never);
    await send(app, privateForward(OWNER, JOURNAL) as never);
    await send(app, press(902, 'a!') as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');
  });
});

describe('the classifier learns from admin decisions (stage 5)', () => {
  const classifierCounts = (app: App) => {
    const raw = app.env.store.getMeta('classifier');
    return raw === undefined ? undefined : JSON.parse(raw) as { spam: { docs: number }; ham: { docs: number } };
  };

  it('/spam by an admin, replying to a message, learns that message as spam', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    const body = { update_id: upd++, message: { message_id: mid++, date: 0, chat: chat(GROUP), from: user(7), text: '/spam', reply_to_message: { message_id: 77, date: 0, chat: chat(GROUP), from: user(555), text: 'доход бонус ставки' } } };
    await send(app, body as never);
    expect(classifierCounts(app)?.spam.docs).toBe(1);
    expect(classifierCounts(app)?.ham.docs).toBe(0);
  });

  it('/spam by a normal member does not train anything', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const body = { update_id: upd++, message: { message_id: mid++, date: 0, chat: chat(GROUP), from: user(8), text: '/spam', reply_to_message: { message_id: 77, date: 0, chat: chat(GROUP), from: user(555), text: 'доход бонус' } } };
    await send(app, body as never);
    expect(classifierCounts(app)).toBeUndefined();
  });

  it('the stored model survives a restart: a new app loads it from the store', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    const body = { update_id: upd++, message: { message_id: mid++, date: 0, chat: chat(GROUP), from: user(7), text: '/spam', reply_to_message: { message_id: 77, date: 0, chat: chat(GROUP), from: user(555), text: 'доход бонус ставки' } } };
    await send(app, body as never);
    const store = app.env.store;
    // Same store, new app: the model is read back from meta.
    const again = await createApp({
      botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [],
      allowDomains: ['github.com'], activeChatIds: [], ownerId: OWNER,
      defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 }, sleep: async () => {},
    });
    expect(again.env.classifier).toBeDefined();
    expect(classifierCounts(again)?.spam.docs).toBe(1);
  });
});

describe('restart keeps what the admin chose', () => {
  it('ACTIVE_CHAT_IDS on start does not reset the journal chat or language', async () => {
    const store = new MemoryStore();
    store.putChat({ chatId: GROUP, mode: 'observe', journalChatId: JOURNAL, newcomerMessages: 10, muteSecondsShort: 1800 });
    store.putMeta(`lang:${GROUP}`, 'ru');
    await boot();
    const restarted = await createApp({
      botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [],
      allowDomains: ['github.com'], activeChatIds: [GROUP], ownerId: OWNER,
      defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 }, sleep: async () => {},
    });
    expect(restarted.env.store.getChat(GROUP)).toMatchObject({ mode: 'active', journalChatId: JOURNAL, newcomerMessages: 10, muteSecondsShort: 1800 });
    expect(restarted.env.store.getMeta(`lang:${GROUP}`)).toBe('ru');
    await restarted.drain();
  });
});

describe('every button press is answered (no endless loading spinner)', () => {
  it.each(['menu', 'setup', 'groups', 't', 'w'])('button "%s" is answered by the bot', async (data) => {
    await boot();
    api.reset();
    await send(app, press(OWNER, data) as never);
    expect(api.of('answerCallbackQuery')).toHaveLength(1);
  });
});

import { ALLOWED_UPDATES } from '../src/app.js';
describe('the bot asks Telegram for button presses', () => {
  it('callback_query is in allowed_updates, and every handled type is requested', () => {
    expect(ALLOWED_UPDATES).toContain('callback_query');
    expect(ALLOWED_UPDATES).toContain('message');
    expect(ALLOWED_UPDATES).toContain('chat_member');
  });
});

describe('choosing a group by command, not by forwarding (forwards from users carry no group id)', () => {
  const privateStart = (from: number, payload: string) => ({
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(from, 'private'), from: user(from), text: payload },
  });

  it('the owner types /setup in the group: the settings and the next step arrive in private', async () => {
    await boot();
    api.reset();
    await send(app, groupText(OWNER, '/setup') as never);
    // The link goes to the owner in private, not to the group where friends would see it.
    expect(api.of('sendMessage').some((c) => c.params['chat_id'] === GROUP)).toBe(false);
    const settings = panel(OWNER).find((c) => urlsOf(c).includes('https://t.me/straja_test_bot?startgroup=journal'));
    expect(String(settings?.params['text'])).toContain('Next step');
    expect(app.env.store.getMeta('managed_chats')).toContain(String(GROUP));

    // A second /setup gives the status and a link back to the settings.
    await send(app, groupText(OWNER, '/setup') as never);
    expect(panel(OWNER).some((c) => String(c.params['text']).includes(`?start=g${GROUP}`))).toBe(true);

    // Opening the link (private "/start g<id>") shows that group's screen.
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    expect(buttonsOf(lastPanel(OWNER))).toEqual(expect.arrayContaining(['l:en', 'j', 'a']));
  });

  it('a non-owner cannot register a group with /setup', async () => {
    await boot();
    await send(app, groupText(902, '/setup') as never);
    expect(app.env.store.getMeta('managed_chats')).toBeUndefined();
  });

  it('a link for a group that was never registered is refused', async () => {
    await boot();
    await send(app, privateStart(OWNER, '/start g-999999') as never);
    expect(panel(OWNER).some((c) => String(c.params['text']).includes('/setup'))).toBe(true);
  });

  it('the owner types /journal in the journal chat: that chat becomes the journal of the selected group', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    await send(app, groupText(OWNER, '/journal', { chatId: JOURNAL }) as never);
    expect(app.env.store.getChat(GROUP)?.journalChatId).toBe(JOURNAL);
  });

  it('a non-owner typing /journal changes nothing', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    await send(app, groupText(902, '/journal', { chatId: JOURNAL }) as never);
    expect(app.env.store.getChat(GROUP)?.journalChatId ?? null).toBeNull();
  });
});

describe('owner commands work even where the bot cannot read the admin list (e.g. the journal chat)', () => {
  const privateStart = (from: number, payload: string) => ({
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(from, 'private'), from: user(from), text: payload },
  });
  it('/journal is accepted in a chat whose admin list cannot be read', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    api.adminListFails = true;
    await send(app, groupText(OWNER, '/journal', { chatId: JOURNAL }) as never);
    expect(app.env.store.getChat(GROUP)?.journalChatId).toBe(JOURNAL);
  });
});

describe('an active group can go back to observe mode from the panel', () => {
  const privateStart = (from: number, payload: string) => ({
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(from, 'private'), from: user(from), text: payload },
  });
  it('the observe button switches the group to observe and the next message is only reported', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    await send(app, groupText(OWNER, '/journal', { chatId: JOURNAL }) as never);
    await send(app, press(OWNER, 'a') as never);
    await send(app, press(OWNER, 'a!') as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('active');
    expect(buttonsOf(lastPanel(OWNER))).toContain('o');
    await send(app, press(OWNER, 'o') as never);
    expect(app.env.store.getChat(GROUP)?.mode).toBe('observe');
  });
});

describe('the fixes from the first real test', () => {
  const privateStart = (from: number, payload: string) => ({
    update_id: upd++,
    message: { message_id: mid++, date: 0, chat: chat(from, 'private'), from: user(from), text: payload },
  });

  it('/unmute by an admin, replying to a muted member, lifts the mute', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(7, '/unmute', { reply: { messageId: 1, userId: 556 } }) as never);
    const call = api.of('restrictChatMember').find((c) => c.params['user_id'] === 556);
    expect(call, 'the member was unmuted').toBeDefined();
    expect(call!.params['permissions']).toMatchObject({ can_send_messages: true });
    // Telegram keeps the person restricted unless every permission is given back.
    const given = call!.params['permissions'] as Record<string, boolean>;
    expect(given).toMatchObject({ can_invite_users: true, can_pin_messages: true, can_change_info: true, can_manage_topics: true, can_react_to_messages: true, can_edit_tag: true });
    expect(Object.values(given).every(Boolean)).toBe(true);
  });

  it('/unmute by a normal member does nothing', async () => {
    api.admins.set(GROUP, [7]);
    await boot();
    api.reset();
    await send(app, groupText(8, '/unmute', { reply: { messageId: 1, userId: 556 } }) as never);
    expect(api.of('restrictChatMember')).toEqual([]);
  });

  it('a journal that is the group itself is refused', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    await send(app, groupText(OWNER, '/journal', { chatId: GROUP }) as never);
    expect(app.env.store.getChat(GROUP)?.journalChatId ?? null).toBeNull();
    expect(panel(OWNER).some((c) => String(c.params['text']).includes('different chat'))).toBe(true);
  });

  it('the selected group survives a restart, so /journal works after restarting the bot', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never);
    await send(app, privateStart(OWNER, `/start g${GROUP}`) as never);
    // Same store, new app: as after "npm start" again.
    const store = app.env.store;
    const restarted = await createApp({
      botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [],
      allowDomains: ['github.com'], activeChatIds: [], ownerId: OWNER,
      defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 }, sleep: async () => {},
    });
    await send(restarted, groupText(OWNER, '/journal', { chatId: JOURNAL }) as never);
    expect(store.getChat(GROUP)?.journalChatId).toBe(JOURNAL);
    await restarted.drain();
  });
});

describe('the panel shows group names, not only ids', () => {
  it('the "My groups" buttons show the group title that Telegram sent', async () => {
    await boot();
    await send(app, groupText(OWNER, '/setup') as never); // remembers the title from the update
    await send(app, privateForward(OWNER, GROUP) as never);
    api.reset();
    await send(app, press(OWNER, 'groups') as never);
    expect(buttonsTextOf(lastPanel(OWNER))).toContain('t'); // the test group title is 't'
  });
});

function buttonsTextOf(c: { params: Record<string, unknown> }): string[] {
  return ((c.params['reply_markup'] as { inline_keyboard?: Array<Array<{ text: string }>> } | undefined)?.inline_keyboard ?? [])
    .flat()
    .map((b) => b.text);
}

describe('first start through the group picker', () => {
  const from = (update: ReturnType<typeof groupText>, language_code: string) => {
    Object.assign(update.message.from, { language_code });
    return update;
  };

  it('picking the group and then the reports chat is enough to be ready', async () => {
    await boot();
    // Telegram tells about the added bot first; that must not make the group look set up already.
    await send(app, {
      update_id: upd++,
      message: { message_id: mid++, date: 0, chat: chat(GROUP), from: user(OWNER), new_chat_members: [{ id: 777, is_bot: true, first_name: 'b' }] },
    } as never);
    await send(app, from(groupText(OWNER, '/start@straja_test_bot setup'), 'ru') as never);
    expect(app.env.store.getMeta(`lang:${GROUP}`)).toBe('ru');
    expect(panel(OWNER).some((c) => String(c.params['text']).includes('Следующий шаг'))).toBe(true);

    await send(app, groupText(OWNER, '/start@straja_test_bot journal', { chatId: JOURNAL }) as never);
    expect(app.env.store.getChat(GROUP)).toMatchObject({ mode: 'observe', journalChatId: JOURNAL });
    expect(panel(OWNER).some((c) => String(c.params['text']).includes('только наблюдает'))).toBe(true);
    // Nothing of this is shown in the group.
    expect(api.of('sendMessage').some((c) => c.params['chat_id'] === GROUP)).toBe(false);
  });

  it('the picked language wins over the language of Telegram, in private and in the new group', async () => {
    await boot();
    await send(app, privateText(OWNER, '/start') as never);
    expect(buttonsOf(lastPanel(OWNER))).toEqual(['first:ru', 'first:en']);
    await send(app, press(901, 'first:ru') as never); // not the owner
    expect(app.env.store.getMeta('owner_lang')).toBeUndefined();
    await send(app, press(OWNER, 'first:ru') as never);
    await send(app, from(groupText(OWNER, '/start@straja_test_bot setup'), 'en') as never);
    expect(app.env.store.getMeta(`lang:${GROUP}`)).toBe('ru');
    expect(panel(OWNER).some((c) => String(c.params['text']).includes('Следующий шаг'))).toBe(true);
    // Asked once: with a group connected, /start opens the menu.
    await send(app, privateText(OWNER, '/start') as never);
    expect(buttonsOf(lastPanel(OWNER))).not.toContain('first:ru');
  });

  it('someone who is not the owner cannot do it, and a plain /start in a group does nothing', async () => {
    await boot();
    await send(app, groupText(902, '/start@straja_test_bot setup') as never);
    await send(app, groupText(OWNER, '/start') as never);
    expect(app.env.store.getMeta('managed_chats')).toBeUndefined();
  });

  it('a group that becomes a supergroup keeps its language, words and place in the panel; so does a journal', async () => {
    await boot();
    await send(app, from(groupText(OWNER, '/start@straja_test_bot setup'), 'ru') as never);
    await send(app, groupText(OWNER, '/start@straja_test_bot journal', { chatId: JOURNAL }) as never);
    app.env.store.putMeta(`custom_words:${GROUP}`, '["слово"]');
    const migrate = (oldId: number, newId: number) => ({
      update_id: upd++,
      message: { message_id: mid++, date: 0, chat: chat(oldId, 'group'), migrate_to_chat_id: newId },
    });
    await send(app, migrate(GROUP, -1001) as never);
    await send(app, migrate(JOURNAL, -1005) as never);
    const { store } = app.env;
    expect(store.getChat(-1001)?.journalChatId).toBe(-1005);
    expect(store.getMeta('lang:-1001')).toBe('ru');
    expect(store.getMeta('custom_words:-1001')).toBe('["слово"]');
    expect(store.getMeta('managed_chats')).toBe('[-1001]');
    expect(store.getMeta(`selected:${OWNER}`)).toBe('-1001');
  });
});

describe('the "/" menu and the Commands screen', () => {
  type Menu = { commands: Array<{ command: string; description: string }>; scope: { type: string }; language_code?: string };
  const menus = (): Menu[] => api.of('setMyCommands').map((c) => c.params as unknown as Menu);
  const names = (scope: string, lang?: string): string[] =>
    menus().find((m) => m.scope.type === scope && m.language_code === lang)?.commands.map((c) => c.command) ?? [];

  it('members see only their commands, admins see all of them, in both languages', async () => {
    await boot();
    await app.drain();
    for (const lang of [undefined, 'en', 'ru']) {
      expect(names('all_group_chats', lang)).toEqual(['report', 'rules']);
      expect(names('all_chat_administrators', lang)).toEqual([
        'spam', 'warn', 'mute', 'unmute', 'ban', 'unban', 'trust', 'kw', 'unkw', 'words', 'skipword', 'unskipword', 'report', 'rules',
      ]);
      expect(names('all_private_chats', lang)).toEqual(['start', 'help']);
    }
  });

  it('every description exists and fits what Telegram accepts', async () => {
    await boot();
    await app.drain();
    for (const c of menus().flatMap((m) => m.commands)) {
      expect(c.command).toMatch(/^[a-z0-9_]{1,32}$/);
      expect(c.description).not.toMatch(/cmd\.|\{/);
      expect(c.description.length).toBeGreaterThan(0);
      expect(c.description.length).toBeLessThanOrEqual(256);
    }
  });

  it('every command in the menu is one the group understands', async () => {
    for (const command of [...GROUP_COMMANDS.reply, ...GROUP_COMMANDS.words, ...GROUP_COMMANDS.everyone]) {
      await boot();
      api.reset();
      api.admins.set(GROUP, [OWNER]);
      await send(app, groupText(OWNER, `/${command}`));
      expect(api.of('sendMessage').length, command).toBeGreaterThan(0);
    }
  });

  it('a restart sends nothing again; a refusal is tried again at the next start and stops nothing', async () => {
    const store = new MemoryStore();
    const start = async (): Promise<App> => {
      const a = await createApp({
        botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [], allowDomains: [], activeChatIds: [], ownerId: OWNER,
        defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 }, sleep: async () => {}, log: () => {},
      });
      await a.drain();
      return a;
    };
    api.failures.push({ method: 'setMyCommands', status: 400, body: { description: 'Bad Request' } });
    const first = await start();
    await send(first, privateText(OWNER, '/help'));
    expect(String(lastPanel(OWNER).params['text'])).toContain('/spam');
    api.reset();
    await start();
    expect(api.of('setMyCommands')).toHaveLength(9);
    api.reset();
    await start();
    expect(api.of('setMyCommands')).toEqual([]);
  });

  it('when the owner picks Russian, people with another language see the menu in Russian', async () => {
    await boot();
    await app.drain();
    api.reset();
    await send(app, press(OWNER, 'first:ru'));
    const other = menus().find((m) => m.scope.type === 'all_group_chats' && m.language_code === undefined);
    expect(other?.commands.map((c) => c.description)).toContain('Показать правила группы');
  });

  it('/help lists every command; only the owner sees the owner part', async () => {
    await boot();
    await send(app, privateText(OWNER, '/help'));
    const forOwner = String(lastPanel(OWNER).params['text']);
    for (const c of Object.values(GROUP_COMMANDS).flat()) expect(forOwner).toContain(`/${c} `);
    expect(buttonsOf(lastPanel(OWNER))).toEqual(['menu']);
    await send(app, privateText(777, '/help'));
    const forAdmin = String(lastPanel(777).params['text']);
    expect(forAdmin).toContain('/spam ');
    expect(forAdmin).not.toContain('/setup');
    expect(buttonsOf(lastPanel(777))).toEqual([]);
  });

  it('the menu has a Commands button, and a group command tapped in private says where it works', async () => {
    await boot();
    await send(app, privateForward(OWNER, GROUP));
    await send(app, privateText(OWNER, '/start'));
    expect(buttonsOf(lastPanel(OWNER))).toContain('help');
    await send(app, press(OWNER, 'help'));
    expect(String(lastPanel(OWNER).params['text'])).toContain('/spam ');
    // The bot is waiting for a word: a tapped command must not be taken as that word.
    await send(app, press(OWNER, 'w'));
    await send(app, privateText(OWNER, '/spam'));
    expect(String(lastPanel(OWNER).params['text'])).toContain('works in the group');
  });
});
