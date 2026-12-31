// Carries out intents through a small Telegram port. Retries on 429 using `retry_after`
// (PROMPT.md 5 and 8). Errors are logged without the token and never stop the loop (fail-open).

import { t as translate } from '../i18n.js';
import type { Intent } from './types.js';

/** The two journal buttons for one undo record, with their labels in the group's language. */
export interface UndoButtons {
  id: string;
  undo: string;
  keep: string;
}

export interface TelegramPort {
  deleteMessage(chatId: number, messageId: number): Promise<void>;
  banMember(chatId: number, userId: number): Promise<void>;
  /** Mutes by restricting every send permission until `untilUnix` (seconds since epoch). */
  muteMember(chatId: number, userId: number, untilUnix: number): Promise<void>;
  /** Returns the id of the sent message. `undo` adds the journal buttons; `replyTo` answers an earlier message. */
  sendMessage(chatId: number, text: string, undo?: UndoButtons, replyTo?: number): Promise<number | void>;
  /**
   * A message in the group that only this member sees (Telegram's "ephemeral" messages; the bot must be an admin).
   * Returns 0 for such a message. Any other id means everybody sees it.
   */
  sendOnlyTo(chatId: number, userId: number, text: string): Promise<number | void>;
  /** A message with the member's buttons ("Why?" and "This is a mistake") for this appeal id. Returns its id. */
  sendNotice(chatId: number, text: string, appealId: string, labels: { why: string; appeal: string }): Promise<number | void>;
  unbanMember(chatId: number, userId: number): Promise<void>;
  /** Gives back every send permission. */
  unmuteMember(chatId: number, userId: number): Promise<void>;
  answerCallback(callbackId: string, text: string, showAlert: boolean): Promise<void>;
}

export interface ExecOptions {
  /** Journal chat for a group (per-group setting; null when not set). */
  journalFor: (chatId: number) => number | null;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  log: (event: string, data: Record<string, unknown>) => void;
  maxRetries?: number;
  /** Texts in the group's language. English if not given. */
  t?: (chatId: number, key: string, vars?: Record<string, string | number>) => string;
  /** Told about each message that belongs to an undo record, so it can be closed once an admin decides. */
  onSent?: (undoId: string, kind: 'journal' | 'notice', chatId: number, messageId: number) => void;
}

const textsOf = (opts: ExecOptions): NonNullable<ExecOptions['t']> => opts.t ?? ((_chatId, key, vars) => translate('en', key, vars));

export function undoButtons(t: NonNullable<ExecOptions['t']>, chatId: number, id: string): UndoButtons {
  return { id, undo: t(chatId, 'btn.undo'), keep: t(chatId, 'btn.keep') };
}

/** Extracts `retry_after` seconds from a Telegram flood error, or undefined. */
export function retryAfterSeconds(err: unknown): number | undefined {
  if (typeof err !== 'object' || err === null) return undefined;
  const e = err as { error_code?: unknown; parameters?: { retry_after?: unknown } };
  if (e.error_code !== 429) return undefined;
  const s = e.parameters?.retry_after;
  return typeof s === 'number' && s >= 0 && Number.isFinite(s) ? s : undefined;
}

export async function withFloodRetry<T>(
  call: () => Promise<T>,
  sleep: (ms: number) => Promise<void>,
  maxRetries = 3,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (err) {
      const wait = retryAfterSeconds(err);
      if (wait === undefined || attempt >= maxRetries) throw err;
      await sleep((wait + 1) * 1000);
    }
  }
}

/**
 * Carries out the intents at the same time: each one is a separate network call, so running them
 * one after another only adds round trips. Each has its own fail-open catch.
 */
export async function execute(port: TelegramPort, intents: Intent[], opts: ExecOptions): Promise<void> {
  const retries = opts.maxRetries ?? 3;
  await Promise.all(intents.map((intent) => runOne(port, intent, opts, retries)));
}

async function runOne(port: TelegramPort, intent: Intent, opts: ExecOptions, retries: number): Promise<void> {
  try {
    await performOne(port, intent, opts, retries);
  } catch (err) {
    // Fail-open: one failed action does not stop the others, and the error text is logged as a code only.
    opts.log('action_failed', { kind: intent.kind, code: (err as { error_code?: number }).error_code ?? 'unknown' });
  }
}

/** Carries out one intent and throws if Telegram refuses it. */
async function performOne(port: TelegramPort, intent: Intent, opts: ExecOptions, retries: number): Promise<void> {
  {
    switch (intent.kind) {
      case 'delete':
        await withFloodRetry(() => port.deleteMessage(intent.chatId, intent.messageId), opts.sleep, retries);
        break;
      case 'ban':
        await withFloodRetry(() => port.banMember(intent.chatId, intent.userId), opts.sleep, retries);
        break;
      case 'mute': {
        const until = Math.floor(opts.now() / 1000) + intent.seconds;
        await withFloodRetry(() => port.muteMember(intent.chatId, intent.userId, until), opts.sleep, retries);
        break;
      }
      case 'say':
        if (intent.onlyFor !== undefined) {
          await sayOnlyTo(port, intent.chatId, intent.onlyFor, intent.text, opts, retries);
          break;
        }
        // Admin confirmations go to the admin in private; everything else goes to the group.
        await withFloodRetry(
          () => port.sendMessage(intent.privateTo ?? intent.chatId, intent.text),
          opts.sleep,
          retries,
        );
        break;
      case 'warn':
        await withFloodRetry(() => port.sendMessage(intent.chatId, intent.text, undefined, intent.messageId), opts.sleep, retries);
        break;
      case 'unmute':
        await withFloodRetry(() => port.unmuteMember(intent.chatId, intent.userId), opts.sleep, retries);
        break;
      case 'unban':
        await withFloodRetry(() => port.unbanMember(intent.chatId, intent.userId), opts.sleep, retries);
        break;
      case 'explain':
        if (intent.appealId !== undefined) {
          const appealId = intent.appealId;
          const t = textsOf(opts);
          const labels = { why: t(intent.chatId, 'btn.why'), appeal: t(intent.chatId, 'btn.appeal') };
          const sent = await withFloodRetry(() => port.sendNotice(intent.chatId, intent.text, appealId, labels), opts.sleep, retries);
          if (typeof sent === 'number') opts.onSent?.(appealId, 'notice', intent.chatId, sent);
        } else {
          await withFloodRetry(() => port.sendMessage(intent.chatId, intent.text), opts.sleep, retries);
        }
        break;
      case 'journal': {
        const to = opts.journalFor(intent.chatId);
        if (to !== null) {
          const undoId = intent.undoId;
          const buttons = undoId === undefined ? undefined : undoButtons(textsOf(opts), intent.chatId, undoId);
          const sent = await withFloodRetry(() => port.sendMessage(to, intent.text, buttons), opts.sleep, retries);
          if (undoId !== undefined && typeof sent === 'number') opts.onSent?.(undoId, 'journal', to, sent);
        }
        break;
      }
      case 'admin_do':
        await adminDo(port, intent, opts, retries);
        break;
      case 'notify_admins': {
        const to = opts.journalFor(intent.chatId);
        if (to !== null) {
          await withFloodRetry(() => port.sendMessage(to, intent.text), opts.sleep, retries);
        }
        break;
      }
    }
  }
}

/** How long an answer to one member stays in the group when everybody can see it. */
const PUBLIC_ANSWER_MS = 15_000;

/** Answers one member without filling the group: only they see it, or, if Telegram refuses that, it goes away by itself. */
async function sayOnlyTo(port: TelegramPort, chatId: number, userId: number, text: string, opts: ExecOptions, retries: number): Promise<void> {
  let sent: number | void;
  try {
    sent = await withFloodRetry(() => port.sendOnlyTo(chatId, userId, text), opts.sleep, retries);
  } catch {
    // Not an admin, an anonymous admin, or a server without this feature.
    sent = await withFloodRetry(() => port.sendMessage(chatId, text), opts.sleep, retries);
  }
  if (typeof sent !== 'number' || sent === 0) return;
  const id = sent;
  // Not awaited: nothing else waits for this, and a stop of the bot does not hang on it.
  void opts
    .sleep(PUBLIC_ANSWER_MS)
    .then(() => withFloodRetry(() => port.deleteMessage(chatId, id), opts.sleep, retries))
    .catch((err) => opts.log('answer_delete_failed', { code: (err as { error_code?: number }).error_code ?? 'unknown' }));
}

/** The admin's command: run its actions, then tell the admin the truth in private. */
async function adminDo(port: TelegramPort, intent: Extract<Intent, { kind: 'admin_do' }>, opts: ExecOptions, retries: number): Promise<void> {
  try {
    for (const action of intent.actions) await performOne(port, action, opts, retries);
  } catch (err) {
    await tellAdmin(port, intent, opts, intent.failText, describeRefusal(err));
    return;
  }
  await tellAdmin(port, intent, opts, intent.okText);
}

/** Telegram's own wording for a refusal, cut short. It never contains the bot token. */
export function describeRefusal(err: unknown): string {
  const e = err as { description?: unknown; error_code?: unknown };
  const text = typeof e.description === 'string' ? e.description : `error ${String(e.error_code ?? 'unknown')}`;
  return text.replace(/^Bad Request: |^Forbidden: /, '').slice(0, 160);
}

async function tellAdmin(
  port: TelegramPort,
  intent: Extract<Intent, { kind: 'admin_do' }>,
  opts: ExecOptions,
  text: string,
  reason?: string,
): Promise<void> {
  const message = reason === undefined ? text : `${text} Telegram: ${reason}`;
  try {
    await withFloodRetry(() => port.sendMessage(intent.adminId, message), opts.sleep, opts.maxRetries ?? 3);
  } catch {
    // The admin has not opened the bot in private, so Telegram will not deliver. Say so in the journal.
    const journal = opts.journalFor(intent.chatId);
    if (journal !== null) {
      await withFloodRetry(
        () => port.sendMessage(journal, textsOf(opts)(intent.chatId, 'journal.dm_failed', { admin: intent.adminId })),
        opts.sleep,
        opts.maxRetries ?? 3,
      ).catch(() => undefined);
    }
    opts.log('admin_dm_failed', { chatId: intent.chatId });
  }
}
