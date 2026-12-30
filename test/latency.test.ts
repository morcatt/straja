// Speed, measured. Each Bot API call takes LATENCY ms in the fake server, like a real network round trip.
// Enforcement (delete + ban) must cost about one round trip, not one per action. Journal lines and
// flood waits must not hold up the update.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type App } from '../src/app.js';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { MemoryStore } from '../src/bot/store.js';
import { FakeBotApi } from './fakes/bot-api-server.js';

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
const GROUP = -100;
const JOURNAL = -5;
const LATENCY = 100;
const SPAM = 'Продаю VPN на год, цена 300р, пишите в лс';
const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

let api: FakeBotApi;
let app: App;

const user = { id: 301, is_bot: false, first_name: 'u' };
const joinUpdate = {
  update_id: 1,
  chat_member: {
    chat: { id: GROUP, type: 'supergroup', title: 't' }, from: user, date: 0,
    old_chat_member: { status: 'left', user }, new_chat_member: { status: 'member', user },
  },
};
const spamUpdate = (id: number, chatId = GROUP) => ({
  update_id: 100 + id,
  message: { message_id: id, date: 0, chat: { id: chatId, type: 'supergroup', title: 't' }, from: user, text: SPAM },
});

const GROUP2 = -200;

async function boot(): Promise<void> {
  const store = new MemoryStore();
  store.putChat({ chatId: GROUP, mode: 'active', journalChatId: JOURNAL, newcomerMessages: 5, muteSecondsShort: 600 });
  store.putChat({ chatId: GROUP2, mode: 'active', journalChatId: JOURNAL, newcomerMessages: 5, muteSecondsShort: 600 });
  app = await createApp({
    botToken: TOKEN, apiRoot: api.apiRoot, store, rules, journalChatId: null, allowUserIds: [],
    allowDomains: ['github.com'], activeChatIds: [GROUP, GROUP2], ownerId: 900,
    defaults: { mode: 'observe', newcomerMessages: 5, muteSecondsShort: 600 },
  });
  await app.drain(); // the admin list for the active chat is loaded at start
  await app.bot.handleUpdate(joinUpdate as never);
  await app.drain();
}

beforeEach(async () => {
  api = await FakeBotApi.start(TOKEN);
});
afterEach(async () => {
  api.latencyMs = 0;
  await api.stop();
});

describe('speed', () => {
  it('the update returns at once; spam is removed and banned in about one round trip', async () => {
    await boot();
    api.latencyMs = LATENCY;
    api.reset();
    const t0 = Date.now();
    await app.bot.handleUpdate(spamUpdate(10) as never);
    const returned = Date.now() - t0;
    expect(returned).toBeLessThan(LATENCY / 2); // the polling loop is free again right away
    await app.drain();
    const done = Date.now() - t0;
    // delete and ban run together: roughly one latency. Serial work would be >= 2 x LATENCY.
    expect(done).toBeLessThan(LATENCY * 1.8);
    expect(api.of('deleteMessage')).toHaveLength(1);
    expect(api.of('banChatMember')).toHaveLength(1);
  });

  it('the journal line does not hold up the update', async () => {
    await boot();
    api.latencyMs = LATENCY;
    api.reset();
    const t0 = Date.now();
    await app.bot.handleUpdate(spamUpdate(11) as never);
    expect(Date.now() - t0).toBeLessThan(LATENCY / 2);
    await app.drain();
    expect(api.of('sendMessage').some((c) => c.params['chat_id'] === JOURNAL)).toBe(true);
  });

  it('a flood wait in one group does not delay another group', async () => {
    await boot();
    // The first deleteMessage (group 1's) is refused with a 1 s flood wait; group 2's is not.
    api.failures.push({ method: 'deleteMessage', status: 429, body: { description: 'Too Many Requests', parameters: { retry_after: 1 } } });
    api.reset();
    await app.bot.handleUpdate(spamUpdate(20, GROUP) as never);
    await app.bot.handleUpdate(spamUpdate(21, GROUP2) as never);
    await new Promise((r) => setTimeout(r, 300));
    // Group 2 was handled while group 1 is still waiting out its flood wait.
    expect(api.of('deleteMessage').filter((c) => c.params['chat_id'] === GROUP2)).toHaveLength(1);
    expect(api.of('deleteMessage').filter((c) => c.params['chat_id'] === GROUP)).toHaveLength(1);
    await app.drain();
    // After the wait, group 1 retries and succeeds.
    expect(api.of('deleteMessage').filter((c) => c.params['chat_id'] === GROUP).length).toBeGreaterThanOrEqual(2);
  });
});
