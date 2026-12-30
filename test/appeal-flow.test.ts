// A member's clear spam: the notice with the two buttons, the appeal, and admin commands hidden from the group.

import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { openStore, type SqliteStore } from '../src/bot/sqlite-store.js';
import { FakeBotApi } from './fakes/bot-api-server.js';

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
const GROUP = -100;
const JOURNAL = -5;
const OWNER = 900;
const FRIEND = 302;
const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

let api: FakeBotApi;
let dir: string;
let store: SqliteStore;
let app: App;

beforeEach(async () => {
  api = await FakeBotApi.start(TOKEN);
  dir = mkdtempSync(join(tmpdir(), 'straja-undo-'));
  store = openStore(join(dir, 'straja.db'), { backupBeforeMigrate: false });
  store.putChat({ chatId: GROUP, mode: 'active', journalChatId: JOURNAL, newcomerMessages: 5, muteSecondsShort: 600 });
  store.putMeta('owner_id', String(OWNER));
  api.admins.set(GROUP, [OWNER, 7]);
  app = await createApp({
    botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [],
    allowDomains: ['github.com'], activeChatIds: [], ownerId: OWNER,
    defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 }, sleep: async () => {},
  });
  await app.drain();
});
afterEach(async () => {
  await app.drain();
  store.close();
  await api.stop();
  rmSync(dir, { recursive: true, force: true });
});


const ADMIN = 7;
const SPAM = 'Продаю VPN на год, цена 300р, пишите в лс';

function buttonsOf(params: Record<string, unknown>): string[] {
  const markup = params['reply_markup'] as { inline_keyboard?: Array<Array<{ callback_data?: string }>> } | undefined;
  return (markup?.inline_keyboard ?? []).flat().map((b) => b.callback_data ?? '');
}

async function memberSpam(messageId = 10) {
  await app.bot.handleUpdate({
    update_id: messageId,
    message: { message_id: messageId, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Test Anti Scam' }, from: { id: FRIEND, is_bot: false, first_name: 'Ivan', last_name: 'Petrov', username: 'ivan' }, text: SPAM },
  } as never);
  await app.drain();
}

describe('member notice, appeal and hidden admin commands', () => {
  it('the member gets a notice in the group with "Why?" and "This is a mistake" buttons', async () => {
    await memberSpam();
    const notice = api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP && buttonsOf(c.params).some((b) => b.startsWith('a:')));
    expect(notice, 'a notice with buttons').toBeDefined();
    expect(buttonsOf(notice!.params)).toEqual(expect.arrayContaining([expect.stringMatching(/^w:/), expect.stringMatching(/^a:/)]));
    expect(String(notice!.params['text'])).toContain('Ivan Petrov');
  });

  it('only the person it is about can appeal; the appeal goes to the journal with the undo buttons', async () => {
    await memberSpam();
    const notice = api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP && buttonsOf(c.params).some((b) => b.startsWith('a:')))!;
    const appeal = buttonsOf(notice.params).find((b) => b.startsWith('a:'))!;
    // Someone else presses it: refused, nothing sent to the journal.
    api.reset();
    await app.bot.handleUpdate({ update_id: 50, callback_query: { id: 'x1', from: { id: 999, is_bot: false, first_name: 'o' }, chat_instance: 'c', data: appeal, message: { message_id: 1, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'g' }, text: 'n' } } } as never);
    await app.drain();
    expect(api.of('sendMessage').filter((c) => c.params['chat_id'] === JOURNAL)).toEqual([]);
    expect(String(api.of('answerCallbackQuery')[0]?.params['text'])).toContain('Only the person');
    // The person it is about presses it: the journal gets a line with the undo buttons.
    api.reset();
    await app.bot.handleUpdate({ update_id: 51, callback_query: { id: 'x2', from: { id: FRIEND, is_bot: false, first_name: 'e' }, chat_instance: 'c', data: appeal, message: { message_id: 1, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'g' }, text: 'n' } } } as never);
    await app.drain();
    const journal = api.of('sendMessage').find((c) => c.params['chat_id'] === JOURNAL);
    expect(journal, 'appeal in the journal').toBeDefined();
    expect(buttonsOf(journal!.params).some((b) => b.startsWith('u:'))).toBe(true);
  });

  it('"Why?" shows the rule to whoever presses it', async () => {
    await memberSpam();
    const notice = api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP && buttonsOf(c.params).some((b) => b.startsWith('w:')))!;
    const why = buttonsOf(notice.params).find((b) => b.startsWith('w:'))!;
    api.reset();
    await app.bot.handleUpdate({ update_id: 60, callback_query: { id: 'x3', from: { id: 999, is_bot: false, first_name: 'o' }, chat_instance: 'c', data: why, message: { message_id: 1, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'g' }, text: 'n' } } } as never);
    await app.drain();
    const answer = api.of('answerCallbackQuery')[0]!;
    expect(String(answer.params['text'])).toContain('VPN');
    expect(answer.params['show_alert']).toBe(true);
  });

  // Presses a journal button the way Telegram reports it: with the message, and the one it answers to.
  const pressJournal = async (data: string, message: { id: number; text: string }, parent?: { id: number; text: string }, from = OWNER) => {
    const chat = { id: JOURNAL, type: 'supergroup', title: 'j' };
    await app.bot.handleUpdate({
      update_id: 9000 + api.lastMessageId,
      callback_query: {
        id: 'j', from: { id: from, is_bot: false, first_name: 'Boss' }, chat_instance: 'c', data,
        message: { message_id: message.id, date: 0, chat, text: message.text, reply_to_message: parent && { message_id: parent.id, date: 0, chat, text: parent.text } },
      },
    } as never);
    await app.drain();
  };

  /** Spam from a member, then their appeal. Returns the journal entry and the appeal as Telegram stored them. */
  async function spamAndAppeal() {
    const sent: Array<{ id: number; params: Record<string, unknown> }> = [];
    const collect = (from: number) => api.of('sendMessage').forEach((c, i) => sent.push({ id: from + i + 1, params: c.params }));
    let base = api.lastMessageId;
    api.reset();
    await memberSpam();
    collect(base);
    const notice = sent.find((m) => m.params['chat_id'] === GROUP)!;
    const entry = sent.find((m) => m.params['chat_id'] === JOURNAL && buttonsOf(m.params).length > 0)!;
    base = api.lastMessageId;
    api.reset();
    const data = buttonsOf(notice.params).find((b) => b.startsWith('a:'))!;
    await app.bot.handleUpdate({ update_id: 700, callback_query: { id: 'a', from: { id: FRIEND, is_bot: false, first_name: 'Ivan', last_name: 'Petrov' }, chat_instance: 'c', data, message: { message_id: notice.id, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'g' }, text: 'n' } } } as never);
    await app.drain();
    sent.length = 0;
    collect(base);
    const appeal = sent.find((m) => m.params['chat_id'] === JOURNAL)!;
    api.reset();
    const asText = (m: { id: number; params: Record<string, unknown> }) => ({ id: m.id, text: String(m.params['text']) });
    return { notice, entry: asText(entry), appeal: asText(appeal), appealParams: appeal.params };
  }

  it('the appeal answers the journal entry, and undo from the appeal puts the text back', async () => {
    const { notice, entry, appeal, appealParams } = await spamAndAppeal();
    expect(appealParams['reply_parameters']).toMatchObject({ message_id: entry.id });
    await pressJournal(buttonsOf(appealParams).find((b) => b.startsWith('u:'))!, appeal, entry);
    const back = api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP);
    expect(String(back?.params['text'])).toContain(SPAM);
    expect(String(back?.params['text'])).toContain('Ivan Petrov');
    expect(api.of('restrictChatMember')).toHaveLength(1);
    // Both journal messages say what was decided and have no buttons any more.
    const edits = api.of('editMessageText');
    expect(edits.map((c) => c.params['message_id']).sort()).toEqual([entry.id, appeal.id].sort());
    for (const e of edits) {
      expect(e.params['reply_markup']).toBeUndefined();
      expect(String(e.params['text'])).toContain('Boss: not spam. Mute lifted, message put back in the group.');
    }
    // The notice in the group is not true any more.
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([notice.id]);
  });

  it('undo from the entry also closes the appeal', async () => {
    const { entry, appeal, appealParams } = await spamAndAppeal();
    await pressJournal(buttonsOf(appealParams).find((b) => b.startsWith('u:'))!, entry);
    expect(api.of('editMessageText').map((c) => c.params['message_id'])).toEqual([entry.id]);
    expect(api.of('editMessageReplyMarkup').map((c) => c.params['message_id'])).toEqual([appeal.id]);
  });

  it('if the text cannot be read any more, the admin is told so', async () => {
    const { appeal, appealParams } = await spamAndAppeal();
    await pressJournal(buttonsOf(appealParams).find((b) => b.startsWith('u:'))!, appeal);
    const answer = api.of('answerCallbackQuery')[0]!;
    expect(answer.params['show_alert']).toBe(true);
    expect(String(answer.params['text'])).toContain('could not be put back');
    expect(api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP)).toEqual([]);
  });

  it('"keep" changes nothing for the member and leaves the notice', async () => {
    const { entry, appeal, appealParams } = await spamAndAppeal();
    await pressJournal(buttonsOf(appealParams).find((b) => b.startsWith('c:'))!, appeal, entry);
    expect(api.of('restrictChatMember')).toEqual([]);
    expect(api.of('deleteMessage')).toEqual([]);
    expect(api.of('editMessageText')).toHaveLength(2);
    expect(String(api.of('editMessageText')[0]!.params['text'])).toContain('this is spam');
  });

  it('a second press says it is decided and takes the old buttons away', async () => {
    const { entry, appeal, appealParams } = await spamAndAppeal();
    const undo = buttonsOf(appealParams).find((b) => b.startsWith('u:'))!;
    await pressJournal(undo, appeal, entry);
    api.reset();
    await pressJournal(undo, entry);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('already decided');
    expect(api.of('restrictChatMember')).toEqual([]);
    expect(api.of('editMessageReplyMarkup').map((c) => c.params['message_id'])).toEqual([entry.id]);
  });

  it('in a Russian group the journal, its buttons and the notice are in Russian, and undo still works', async () => {
    store.putMeta(`lang:${GROUP}`, 'ru');
    const { notice, entry, appeal, appealParams } = await spamAndAppeal();
    const labels = (p: Record<string, unknown>) => (p['reply_markup'] as { inline_keyboard: Array<Array<{ text: string }>> }).inline_keyboard.flat().map((b) => b.text);
    expect(labels(appealParams)).toEqual(['↩️ Не спам — отменить', '🚫 Спам — оставить так']);
    expect(labels(notice.params)).toEqual(['Почему?', 'Это ошибка']);
    // Only the member's own data may be in Latin letters.
    const own = entry.text.replace(/Ivan Petrov|@ivan|Test Anti Scam|VPN|\(id \d+\)/g, '');
    expect(own).not.toMatch(/[A-Za-z]/);
    expect(appeal.text.replace(/Ivan Petrov|\(id \d+\)/g, '')).not.toMatch(/[A-Za-z]/);
    await pressJournal(buttonsOf(appealParams).find((b) => b.startsWith('u:'))!, appeal, entry);
    const back = String(api.of('sendMessage').find((c) => c.params['chat_id'] === GROUP)?.params['text']);
    expect(back).toContain('Восстановлено сообщение пользователя Ivan Petrov');
    expect(back).toContain(SPAM);
  });

  const adminCommand = async (text: string, messageId: number, reply?: { message_id: number; from: { id: number; is_bot?: boolean } }) => {
    await app.bot.handleUpdate({
      update_id: messageId + 1000,
      message: { message_id: messageId, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Test Anti Scam' }, from: { id: ADMIN, is_bot: false, first_name: 'a' }, text, reply_to_message: reply },
    } as never);
    await app.drain();
  };

  it('an admin command is removed from the group and its answer goes to the admin in private', async () => {
    api.reset();
    await adminCommand('/unmute', 20, { message_id: 1, from: { id: 555 } });
    const removed = api.of('deleteMessage').map((c) => c.params['message_id']);
    expect(removed).toContain(20);
    const toGroup = api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP);
    expect(toGroup).toEqual([]);
    const toAdmin = api.of('sendMessage').filter((c) => c.params['chat_id'] === ADMIN);
    expect(toAdmin.length).toBeGreaterThan(0);
  });

  it('/warn answers the member in the group, and the admin gets a confirmation in private', async () => {
    api.reset();
    await adminCommand('/warn', 25, { message_id: 3, from: { id: 555, first_name: 'Ion' } as never });
    const toGroup = api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP);
    expect(toGroup).toHaveLength(1);
    expect(toGroup[0]!.params['reply_parameters']).toMatchObject({ message_id: 3 });
    expect(String(toGroup[0]!.params['text'])).toContain('Ion: a warning');
    const toAdmin = api.of('sendMessage').filter((c) => c.params['chat_id'] === ADMIN);
    expect(toAdmin.map((c) => c.params['text'])).toEqual(['Warning sent in the group to Ion.']);
    expect(api.of('deleteMessage').map((c) => c.params['message_id'])).toEqual([25]);
  });

  it('/warn that Telegram refuses is not reported as sent', async () => {
    api.reset();
    api.failures.push({ method: 'sendMessage', status: 400, body: { description: 'Bad Request: not enough rights' } });
    await adminCommand('/warn', 26, { message_id: 3, from: { id: 555 } });
    const toAdmin = api.of('sendMessage').filter((c) => c.params['chat_id'] === ADMIN);
    expect(String(toAdmin[0]?.params['text'])).toContain('Not done (warn)');
  });

  it('/words shows the built-in words and this group\'s own words, privately to the admin', async () => {
    await adminCommand('/kw тестслово', 30);
    api.reset();
    await adminCommand('/words', 31);
    const toAdmin = api.of('sendMessage').find((c) => c.params['chat_id'] === ADMIN);
    expect(String(toAdmin?.params['text'])).toContain('тестслово');
    expect(String(toAdmin?.params['text'])).toContain('vpn');
    // A rule without a word list is shown by an example.
    expect(String(toAdmin?.params['text'])).toContain('any text like "Гарантированный доход');
    expect(api.of('sendMessage').filter((c) => c.params['chat_id'] === GROUP)).toEqual([]);
  });
});

describe('someone the bot banned opens it in private', () => {
  const NEWCOMER = 777;
  const who = { id: NEWCOMER, is_bot: false, first_name: 'Oleg' };
  let step = 2000;
  const start = async (from: number = NEWCOMER) => {
    api.reset();
    await app.bot.handleUpdate({ update_id: step++, message: { message_id: step, date: 0, chat: { id: from, type: 'private', first_name: 'x' }, from: { ...who, id: from }, text: '/start' } } as never);
    await app.drain();
    return api.of('sendMessage').filter((c) => c.params['chat_id'] === from);
  };
  const press = async (data: string, from: object, chat: object, text = 'x', id = 1) => {
    api.reset();
    await app.bot.handleUpdate({ update_id: step++, callback_query: { id: 'p', from, chat_instance: 'c', data, message: { message_id: id, date: 0, chat, text } } } as never);
    await app.drain();
  };
  const PRIVATE = { id: NEWCOMER, type: 'private', first_name: 'x' };
  const BOSS = { id: OWNER, is_bot: false, first_name: 'Boss' };
  const JOURNAL_CHAT = { id: JOURNAL, type: 'supergroup', title: 'j' };
  const banned = async () => {
    store.putUser({ chatId: GROUP, userId: NEWCOMER, firstSeenAt: 0, cleanMessages: 0, trusted: false, violationsAt: [] });
    await app.bot.handleUpdate({ update_id: step++, message: { message_id: 40, date: 0, chat: { id: GROUP, type: 'supergroup', title: 'Test Anti Scam' }, from: who, text: SPAM } } as never);
    await app.drain();
    expect(api.of('banChatMember')).toHaveLength(1);
    api.botRights.set(GROUP, { status: 'kicked', user: who });
  };

  it('hears about the ban, asks once, and hears that it was lifted', async () => {
    await banned();
    const [notice] = await start();
    expect(String(notice!.params['text'])).toContain('You are banned in the group "Test Anti Scam"');
    expect(String(notice!.params['text']).toLowerCase()).not.toContain('vpn');
    const appeal = buttonsOf(notice!.params)[0]!;
    expect(buttonsOf(notice!.params)).toEqual([expect.stringMatching(/^a:/)]);

    await press(appeal, who, PRIVATE);
    const inJournal = api.of('sendMessage').find((c) => c.params['chat_id'] === JOURNAL)!;
    expect(String(inJournal.params['text'])).toContain('Oleg');
    const [undo] = buttonsOf(inJournal.params);

    await press(appeal, who, PRIVATE);
    expect(api.of('sendMessage')).toEqual([]);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('Already sent');

    await press(undo!, BOSS, JOURNAL_CHAT);
    expect(api.of('unbanChatMember')).toHaveLength(1);
    const told = api.of('sendMessage').filter((c) => c.params['chat_id'] === NEWCOMER);
    expect(told.map((c) => String(c.params['text']))).toEqual([expect.stringContaining('is lifted')]);
  });

  it('hears that the ban stays, and after that gets the ordinary greeting', async () => {
    await banned();
    const [notice] = await start();
    await press(buttonsOf(notice!.params)[0]!, who, PRIVATE);
    const keep = buttonsOf(api.of('sendMessage').find((c) => c.params['chat_id'] === JOURNAL)!.params)[1]!;
    await press(keep, BOSS, JOURNAL_CHAT);
    expect(String(api.of('sendMessage').find((c) => c.params['chat_id'] === NEWCOMER)?.params['text'])).toContain('stays');
    expect(api.of('unbanChatMember')).toEqual([]);
    expect(String((await start())[0]!.params['text'])).toContain('Straja');
  });

  it('gets the ordinary greeting if the ban is already gone, and so does everyone else', async () => {
    await banned();
    expect(String((await start(778))[0]!.params['text'])).toContain('Straja');
    api.botRights.set(GROUP, { status: 'left', user: who });
    const [m] = await start();
    expect(String(m!.params['text'])).toContain('Straja');
    expect(buttonsOf(m!.params)).toEqual([]);
  });

  it('a request that did not reach the journal is not reported as sent, and can be repeated', async () => {
    await banned();
    const [notice] = await start();
    const appeal = buttonsOf(notice!.params)[0]!;
    api.failures.push({ method: 'sendMessage', status: 400, body: { description: 'Bad Request: chat not found' } });
    await press(appeal, who, PRIVATE);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('Could not send');
    await press(appeal, who, PRIVATE);
    expect(String(api.of('answerCallbackQuery')[0]!.params['text'])).toContain('Sent to the admins');
  });
});

describe('/start for someone who is not the owner', () => {
  it('explains what the bot is, in both languages', async () => {
    api.reset();
    await app.bot.handleUpdate({
      update_id: 900,
      message: { message_id: 900, date: 0, chat: { id: 555, type: 'private', first_name: 'x' }, from: { id: 555, is_bot: false, first_name: 'x' }, text: '/start' },
    } as never);
    await app.drain();
    const text = String(api.of('sendMessage').find((c) => c.params['chat_id'] === 555)?.params['text']);
    expect(text).toContain('Straja');
    expect(text).toContain('Straja, бот против спама');
  });
});
