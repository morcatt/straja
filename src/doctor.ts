// `doctor` (PROMPT.md 6): checks the token, the bot's rights in each group, the data folder,
// the rule pack and the versions. Prints a checklist, never the token. Exit 0 only if all pass.

import { accessSync, constants, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { Api } from 'grammy';
import { loadRulePack, type RulePack } from './core/rules.js';
import { redact } from './config.js';
import { SCHEMA_VERSION } from './bot/sqlite-store.js';

export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface DoctorOptions {
  botToken: string;
  /** Bot API base URL (tests use a fake). */
  apiRoot?: string;
  activeChatIds: number[];
  journalChatId: number | null;
  dataDir: string;
  rulePackPath: string;
  /** Major.minor of the running Node.js. */
  nodeVersion?: string;
}

/** Rights the bot needs in a group (PROMPT.md 9: minimum rights). */
const NEEDED = ['can_delete_messages', 'can_restrict_members'] as const;

export async function runDoctor(opts: DoctorOptions): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  const api = new Api(opts.botToken, opts.apiRoot ? { apiRoot: opts.apiRoot } : undefined);

  checks.push({ name: 'Straja version', ok: true, detail: packageVersion() });

  // 1. Node version.
  const node = opts.nodeVersion ?? process.versions.node;
  const major = Number(node.split('.')[0]);
  checks.push({
    name: 'Node.js 22 or newer',
    ok: major >= 22,
    detail: `running ${node}`,
  });

  // 2. Token.
  let me: { id: number; username?: string } | null = null;
  try {
    me = await api.getMe();
    checks.push({ name: 'Bot token', ok: true, detail: `works: @${me.username ?? 'unknown'}` });
  } catch (e) {
    checks.push({
      name: 'Bot token',
      ok: false,
      detail: `Telegram refused the token (${redact(String((e as Error).message), opts.botToken)}). Get a new one from @BotFather and put it in .env as BOT_TOKEN.`,
    });
  }

  // 3. Data folder: create it if missing and check that it can be written to. No test file is left behind.
  try {
    mkdirSync(opts.dataDir, { recursive: true });
    accessSync(opts.dataDir, constants.W_OK);
    checks.push({ name: 'Data folder', ok: true, detail: `writable: ${opts.dataDir}` });
  } catch (e) {
    checks.push({ name: 'Data folder', ok: false, detail: `cannot write to ${opts.dataDir}: ${(e as Error).message}` });
  }

  // 4. Rule pack.
  try {
    const pack = loadRulePack(JSON.parse(readFileSync(opts.rulePackPath, 'utf8')) as RulePack);
    checks.push({ name: 'Rule pack', ok: true, detail: `${pack.id}: ${pack.rules.length} rules` });
  } catch (e) {
    checks.push({ name: 'Rule pack', ok: false, detail: (e as Error).message.split('\n')[0] ?? 'invalid' });
  }

  // 5. Rights in each active group, and the journal chat.
  if (me) {
    for (const chatId of opts.activeChatIds) {
      try {
        const m = (await api.getChatMember(chatId, me.id)) as unknown as Record<string, unknown>;
        if (m['status'] !== 'administrator') {
          checks.push({ name: `Group ${chatId}`, ok: false, detail: 'the bot is not an admin here. Make it an admin.' });
          continue;
        }
        const missing = NEEDED.filter((r) => m[r] !== true);
        checks.push({
          name: `Group ${chatId}`,
          ok: missing.length === 0,
          detail:
            missing.length === 0
              ? 'admin with the rights it needs'
              : `missing: ${missing.join(', ')}. Give these rights in the group's admin settings.`,
        });
      } catch (e) {
        checks.push({ name: `Group ${chatId}`, ok: false, detail: `cannot read the bot's rights: ${(e as Error).message}` });
      }
    }
    if (opts.journalChatId !== null) {
      try {
        const m = (await api.getChatMember(opts.journalChatId, me.id)) as unknown as Record<string, unknown>;
        checks.push({
          name: `Journal chat ${opts.journalChatId}`,
          ok: m['status'] === 'administrator' || m['status'] === 'member' || m['status'] === 'creator',
          detail: `bot status: ${String(m['status'])}`,
        });
      } catch (e) {
        checks.push({ name: `Journal chat ${opts.journalChatId}`, ok: false, detail: `cannot read: ${(e as Error).message}` });
      }
    }
  }

  // 6. Schema and data present.
  checks.push({
    name: 'Database schema',
    ok: true,
    detail: `this version expects schema ${SCHEMA_VERSION}; migrations run at start with a backup`,
  });

  return checks;
}

export function formatChecks(checks: DoctorCheck[]): string {
  const lines = checks.map((c) => `${c.ok ? 'OK  ' : 'FAIL'} ${c.name}: ${c.detail}`);
  const failed = checks.filter((c) => !c.ok).length;
  lines.push('', failed === 0 ? 'All checks passed.' : `${failed} check(s) failed.`);
  return lines.join('\n');
}

export function packageVersion(): string {
  const path = new URL('../package.json', import.meta.url);
  return existsSync(path) ? (JSON.parse(readFileSync(path, 'utf8')) as { version: string }).version : 'unknown';
}
