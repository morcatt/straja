// Reproduces what the admin did in the real group: a clear spam from a member, then "Mistake — undo"
// on the journal line. Uses the real SQLite store (not the memory one), as the real bot does.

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
  api.admins.set(GROUP, [OWNER]);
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

describe('undo after a real action, with the SQLite store', () => {
  it('the undo button of a journal line works right after the action', async () => {
    // The friend has no join record, so the bot treats them as a member (D13). Clear spam -> delete, mute, explain.
    await app.bot.handleUpdate({
      update_id: 1,
      message: { message_id: 10, date: 0, chat: { id: GROUP, type: 'supergroup', title: 't' }, from: { id: FRIEND, is_bot: false, first_name: 'f' }, text: 'Продаю VPN на год, цена 300р, пишите в лс' },
    } as never);
    await app.drain();

    const journal = api.of('sendMessage').find((c) => c.params['chat_id'] === JOURNAL && c.params['reply_markup']);
    expect(journal, 'a journal line with undo buttons was written').toBeDefined();
    const markup = journal!.params['reply_markup'] as { inline_keyboard: Array<Array<{ callback_data: string }>> };
    const undoData = markup.inline_keyboard.flat().find((b) => b.callback_data.startsWith('u:'))!.callback_data;
    const journalText = String(journal!.params['text']);

    api.reset();
    await app.bot.handleUpdate({
      update_id: 2,
      callback_query: {
        id: 'cbq1', from: { id: OWNER, is_bot: false, first_name: 'o' }, chat_instance: 'x', data: undoData,
        message: { message_id: 99, date: 0, chat: { id: JOURNAL, type: 'supergroup', title: 'j' }, text: journalText },
      },
    } as never);
    await app.drain();

    const answer = api.of('answerCallbackQuery')[0];
    expect(String(answer?.params['text'] ?? '')).not.toContain('no longer available');
    expect(String(answer?.params['text'] ?? '')).toContain('Undone');
    expect(api.of('restrictChatMember').length + api.of('unbanChatMember').length).toBeGreaterThan(0);
  });
});
