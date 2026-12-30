// Configuration from environment variables, validated at start-up (PROMPT.md 6).
// Errors name the variable, never its value: the token must never reach a log or an error message.

import { isLocalEndpoint } from './ai/judge.js';

export interface Config {
  botToken: string;
  journalChatId: number | null;
  ownerId: number | null;
  allowUserIds: number[];
  /** Temporary until the admin "Activate" button exists (stage 3): chats that start in active mode. */
  activeChatIds: number[];
  allowDomains: string[];
  rulePackPath: string;
  dataDir: string;
  logLevel: 'info' | 'debug' | 'error';
  /** Optional AI second opinion (PROMPT.md 4.4). null = off, which is the default. */
  ai: { endpoint: string; model: string; timeoutMs: number } | null;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super('invalid configuration:\n' + problems.map((p) => `  - ${p}`).join('\n'));
    this.name = 'ConfigError';
  }
}

const DEFAULT_DOMAINS = ['github.com', 'xpenology.com', 't.me'];

function intList(name: string, raw: string | undefined, problems: string[]): number[] {
  if (!raw || raw.trim() === '') return [];
  const out: number[] = [];
  for (const part of raw.split(',').map((s) => s.trim()).filter(Boolean)) {
    if (!/^-?\d+$/.test(part)) {
      problems.push(`${name} must be a comma-separated list of numbers`);
      continue;
    }
    out.push(Number(part));
  }
  return out;
}

export function loadConfig(env: NodeJS.ProcessEnv): Config {
  const problems: string[] = [];

  const botToken = (env['BOT_TOKEN'] ?? '').trim();
  if (botToken === '') {
    problems.push('BOT_TOKEN is required (get it from @BotFather; put it in .env, never in chat)');
  } else if (!/^\d+:[\w-]{20,}$/.test(botToken)) {
    // Do not echo the value; only the shape is described.
    problems.push('BOT_TOKEN does not look like a Telegram token (expected "<digits>:<secret>")');
  }

  const journalRaw = (env['JOURNAL_CHAT_ID'] ?? '').trim();
  let journalChatId: number | null = null;
  if (journalRaw !== '') {
    if (/^-?\d+$/.test(journalRaw)) journalChatId = Number(journalRaw);
    else problems.push('JOURNAL_CHAT_ID must be a number (a negative id for groups)');
  }

  const ownerRaw = (env['OWNER_ID'] ?? '').trim();
  let ownerId: number | null = null;
  if (ownerRaw !== '') {
    if (/^\d+$/.test(ownerRaw)) ownerId = Number(ownerRaw);
    else problems.push('OWNER_ID must be a positive number');
  }

  const allowUserIds = intList('ALLOW_USER_IDS', env['ALLOW_USER_IDS'], problems);
  const activeChatIds = intList('ACTIVE_CHAT_IDS', env['ACTIVE_CHAT_IDS'], problems);

  const domainsRaw = env['ALLOW_DOMAINS'];
  const allowDomains =
    domainsRaw === undefined
      ? DEFAULT_DOMAINS
      : domainsRaw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);

  const logRaw = (env['LOG_LEVEL'] ?? 'info').trim();
  if (!['info', 'debug', 'error'].includes(logRaw)) problems.push('LOG_LEVEL must be info, debug or error');

  // Optional AI. Off unless AI_ENDPOINT is set. The endpoint value is never echoed in errors.
  const aiEndpoint = (env['AI_ENDPOINT'] ?? '').trim();
  const aiModel = (env['AI_MODEL'] ?? '').trim();
  const aiTimeoutRaw = (env['AI_TIMEOUT_MS'] ?? '8000').trim();
  let ai: Config['ai'] = null;
  if (aiEndpoint !== '') {
    let parsed: URL | null = null;
    try {
      parsed = new URL(aiEndpoint);
    } catch {
      parsed = null;
    }
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
      problems.push('AI_ENDPOINT must be an http:// or https:// URL');
    }
    if (aiModel === '') problems.push('AI_MODEL is required when AI_ENDPOINT is set');
    if (!/^\d+$/.test(aiTimeoutRaw) || Number(aiTimeoutRaw) < 500) problems.push('AI_TIMEOUT_MS must be a number of at least 500');
    const local = parsed !== null && isLocalEndpoint(aiEndpoint);
    if (parsed && !local && env['AI_CLOUD_ACK'] !== 'yes') {
      problems.push('AI_ENDPOINT is not on this machine or the local network: message text would leave it. Set AI_CLOUD_ACK=yes to accept that.');
    }
    if (problems.length === 0) ai = { endpoint: aiEndpoint, model: aiModel, timeoutMs: Number(aiTimeoutRaw) };
  }

  if (problems.length > 0) throw new ConfigError(problems);

  return {
    ai,
    botToken,
    journalChatId,
    ownerId,
    allowUserIds,
    activeChatIds,
    allowDomains,
    rulePackPath: env['RULE_PACK'] ?? 'packs/balanced.json',
    dataDir: env['DATA_DIR'] ?? 'data',
    logLevel: logRaw as Config['logLevel'],
  };
}

/** Removes the token from any text before it is logged. */
export function redact(text: string, token: string): string {
  return token ? text.split(token).join('[REDACTED]') : text;
}
