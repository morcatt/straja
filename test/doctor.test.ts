import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { formatChecks, runDoctor, type DoctorCheck } from '../src/doctor.js';
import { FakeBotApi } from './fakes/bot-api-server.js';

const TOKEN = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
const GROUP = -100;
const PACK = fileURLToPath(new URL('../packs/balanced.json', import.meta.url));
let api: FakeBotApi;
let dir: string;

beforeEach(async () => {
  api = await FakeBotApi.start(TOKEN);
  dir = mkdtempSync(join(tmpdir(), 'straja-doctor-'));
});
afterEach(async () => {
  await api.stop();
  rmSync(dir, { recursive: true, force: true });
});

const opts = (over: Partial<Parameters<typeof runDoctor>[0]> = {}) => ({
  botToken: TOKEN,
  apiRoot: api.apiRoot,
  activeChatIds: [GROUP],
  journalChatId: null,
  dataDir: join(dir, 'data'),
  rulePackPath: PACK,
  ...over,
});

const find = (checks: DoctorCheck[], name: string) => checks.find((c) => c.name === name)!;

describe('doctor', () => {
  it('passes when the token works and the bot has its rights in the group', async () => {
    api.botRights.set(GROUP, { status: 'administrator', can_delete_messages: true, can_restrict_members: true });
    const checks = await runDoctor(opts());
    expect(find(checks, 'Bot token').ok).toBe(true);
    expect(find(checks, `Group ${GROUP}`).ok).toBe(true);
    expect(checks.every((c) => c.ok)).toBe(true);
  });

  it('names the missing right', async () => {
    api.botRights.set(GROUP, { status: 'administrator', can_delete_messages: true, can_restrict_members: false });
    const g = find(await runDoctor(opts()), `Group ${GROUP}`);
    expect(g.ok).toBe(false);
    expect(g.detail).toContain('can_restrict_members');
  });

  it('a group where the bot is not an admin fails', async () => {
    const g = find(await runDoctor(opts()), `Group ${GROUP}`);
    expect(g.ok).toBe(false);
    expect(g.detail).toContain('not an admin');
  });

  it('a wrong token fails and the token is never printed', async () => {
    const checks = await runDoctor(opts({ botToken: '999999:WRONGWRONGWRONGWRONGWRONGWRONG' }));
    expect(find(checks, 'Bot token').ok).toBe(false);
    expect(formatChecks(checks)).not.toContain('WRONGWRONG');
  });

  it('a broken rule pack fails', async () => {
    const bad = join(dir, 'bad.json');
    writeFileSync(bad, JSON.stringify({ id: 'x', title: 't', language: 'en', rules: [] }));
    expect(find(await runDoctor(opts({ rulePackPath: bad })), 'Rule pack').ok).toBe(false);
  });

  it('the data folder is created and is writable', async () => {
    expect(find(await runDoctor(opts()), 'Data folder').ok).toBe(true);
  });

  it('the summary line counts failures', () => {
    const text = formatChecks([
      { name: 'a', ok: true, detail: '' },
      { name: 'b', ok: false, detail: 'no' },
    ]);
    expect(text).toContain('1 check(s) failed.');
  });
});
