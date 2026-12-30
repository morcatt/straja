// One message in, a list of intents out (PROMPT.md 4.2, invariants 1–5 and 6).
// No Telegram calls here: the executor carries out the intents.

import { randomBytes } from 'node:crypto';
import { t } from '../i18n.js';
import { type CompiledRule, type Level } from '../core/rules.js';
import { evaluate, type Action, type Verdict, type Scorer } from '../core/verdict.js';
import {
  type BrakeOptions,
  type ChatBrakeState,
  DEFAULT_BRAKE,
  newBrakeState,
  recordHardAction,
  recordJoin,
} from './brake.js';
import { levelOf, type Store } from './store.js';
import type { ChatSettings, Intent, IncomingMessage } from './types.js';

/** Translates a key for a chat's language (texts for group members and admins). */
export type Translate = (chatId: number, key: string, vars?: Record<string, string | number>) => string;

export interface Env {
  /** Localised text for a chat. Default: English. */
  t: Translate;
  store: Store;
  rules: CompiledRule[];
  allowDomains: string[];
  /** Users and bots that the bot never touches (invariant 2). */
  allowUserIds: Set<number>;
  defaults: Omit<ChatSettings, 'chatId'>;
  brakeOptions?: BrakeOptions;
  now: () => number;
  brakes: Map<number, ChatBrakeState>;
  /** update_ids already handled; the bot must not process one update twice. */
  seenUpdates: Set<number>;
  /** Local classifier, if it has been trained. Grey zone only (core/verdict.ts). */
  classifier?: Scorer;
  /** Rules for one group: the pack plus that group's own words. Falls back to `rules`. */
  rulesFor?: (chatId: number) => CompiledRule[];
}

const MAX_SEEN_UPDATES = 10_000;

export function createEnv(
  partial: Omit<Env, 't' | 'brakes' | 'seenUpdates' | 'brakeOptions'> & { t?: Translate; brakeOptions?: BrakeOptions },
): Env {
  return {
    ...partial,
    t: partial.t ?? ((_chat, key, vars) => t('en', key, vars)),
    brakes: new Map(),
    seenUpdates: new Set(),
    brakeOptions: partial.brakeOptions ?? DEFAULT_BRAKE,
  };
}

export function chatSettings(env: Env, chatId: number): ChatSettings {
  const existing = env.store.getChat(chatId);
  if (existing) return existing;
  // Invariant 4: a new installation starts in observe mode.
  const created: ChatSettings = { chatId, ...env.defaults, mode: 'observe' };
  env.store.putChat(created);
  return created;
}

function brakeOf(env: Env, chatId: number): ChatBrakeState {
  let s = env.brakes.get(chatId);
  if (!s) {
    s = newBrakeState();
    env.brakes.set(chatId, s);
  }
  return s;
}

/** A join was seen. Only people whose join we saw get a record (PROMPT 4.2: unseen means member). */
export function onJoin(env: Env, chatId: number, userId: number): Intent[] {
  const now = env.now();
  recordJoin(brakeOf(env, chatId), now, env.brakeOptions ?? DEFAULT_BRAKE);
  if (!env.store.getUser(chatId, userId)) {
    env.store.putUser({ chatId, userId, firstSeenAt: now, cleanMessages: 0, trusted: false, violationsAt: [] });
  }
  return [];
}

export function isExempt(env: Env, m: IncomingMessage): boolean {
  if (m.senderIsPrivileged || m.isLinkedChannelPost) return true;
  if (env.allowUserIds.has(m.userId)) return true;
  return false;
}

/** Grey zone: the verdict is uncertain and an admin should look. The AI second opinion applies here. */
export function isGrey(action: Action): boolean {
  return action === 'review' || action === 'mute_review';
}

function hardCost(action: Action): boolean {
  return action === 'delete_ban' || action === 'mute_review' || action === 'delete_explain';
}

/** Telegram allows 4096 characters per message. "Undo" puts back what is here, so it must not be cut short. */
const MAX_JOURNAL_TEXT = 3000;

/** A rule's explanation in the group's language; the id itself if there is no text for it. */
export function ruleText(t: Translate, chatId: number, ruleId: string): string {
  const key = `rule.${ruleId}`;
  const text = t(chatId, key);
  return text === key ? ruleId : text;
}

/**
 * One journal entry in the group's language, written for an admin reading it on a phone. Plain text on
 * purpose: no Markdown or HTML, so names and message text cannot inject formatting. The message text is
 * the last part, because the undo button reads it back from here (originalTextOf in app.ts).
 */
function journalLine(m: IncomingMessage, v: Verdict, level: Level, observe: boolean, t: Translate): string {
  const id = m.chatId;
  const who = m.userName ? `${m.userName} (id ${m.userId})` : `id ${m.userId}`;
  const what = t(id, `journal.did.${v.action}`);
  const rules = v.matches.map((x) => ruleText(t, id, x.ruleId)).join('; ') || '-';
  return [
    observe ? t(id, 'journal.observe', { what }) : what,
    t(id, 'journal.user', { who, level: t(id, `journal.level.${level}`) }),
    t(id, 'journal.where', { group: m.chatTitle ?? String(id), message: m.messageId }) + (m.isEdit ? ` ${t(id, 'journal.edited')}` : ''),
    t(id, 'journal.why', { rules }),
    t(id, 'journal.text', { text: m.text.slice(0, MAX_JOURNAL_TEXT) }),
  ].join('\n');
}

/** Turns a verdict into intents for an active chat (PROMPT.md 4.2 "Scara implicită"). */
function activeIntents(m: IncomingMessage, action: Action, muteSeconds: number, t: Translate, appealId?: string): Intent[] {
  switch (action) {
    case 'delete_ban':
      return [
        { kind: 'delete', chatId: m.chatId, messageId: m.messageId },
        { kind: 'ban', chatId: m.chatId, userId: m.userId },
      ];
    case 'mute_review':
      return [{ kind: 'mute', chatId: m.chatId, userId: m.userId, seconds: muteSeconds }];
    case 'delete_explain':
      // Invariant 3: an old account that suddenly sends clear spam is probably compromised.
      // Delete, mute briefly, explain, and tell the admins. Never ban.
      return [
        { kind: 'delete', chatId: m.chatId, messageId: m.messageId },
        { kind: 'mute', chatId: m.chatId, userId: m.userId, seconds: muteSeconds },
        { kind: 'explain', chatId: m.chatId, userId: m.userId, text: t(m.chatId, 'group.explain', { who: m.userName ?? `id ${m.userId}` }), appealId },
      ];
    case 'review':
    case 'none':
      return [];
  }
}

const LAST_UPDATE_KEY = 'last_update_id';

/** Actions a verdict carries out, for the undo record. */
export function actionNames(action: Action): string[] {
  switch (action) {
    case 'delete_ban':
      return ['delete', 'ban'];
    case 'mute_review':
      return ['mute'];
    case 'delete_explain':
      return ['delete', 'mute'];
    case 'review':
    case 'none':
      return [];
  }
}

/** Short random id: fits in callback_data (max 64 bytes) and is not guessable. */
export function newUndoId(): string {
  return randomBytes(9).toString('base64url');
}

/**
 * Handles one message update at most once, including across restarts: an update at or below the
 * last processed id (kept in the store) is skipped. Updates arrive in id order from long polling.
 */
/** True when this update has not been handled yet (in memory or in the store). */
export function isFresh(env: Env, updateId: number): boolean {
  if (env.seenUpdates.has(updateId)) return false;
  return updateId > Number(env.store.getMeta(LAST_UPDATE_KEY) ?? 0);
}

export function processMessage(env: Env, m: IncomingMessage): Intent[] {
  if (!isFresh(env, m.updateId)) return [];
  const last = Number(env.store.getMeta(LAST_UPDATE_KEY) ?? 0);
  env.seenUpdates.add(m.updateId);
  if (env.seenUpdates.size > MAX_SEEN_UPDATES) {
    const oldest = env.seenUpdates.values().next().value;
    if (oldest !== undefined) env.seenUpdates.delete(oldest);
  }
  try {
    return decide(env, m);
  } finally {
    // Recorded even when nothing happened, so the same update is never handled again.
    env.store.putMeta(LAST_UPDATE_KEY, String(Math.max(last, m.updateId)));
  }
}

function decide(env: Env, m: IncomingMessage): Intent[] {
  if (isExempt(env, m)) return [];

  const settings = chatSettings(env, m.chatId);
  const record = env.store.getUser(m.chatId, m.userId);
  const level = levelOf(record, settings.newcomerMessages);

  const rules = env.rulesFor ? env.rulesFor(m.chatId) : env.rules;
  const verdict = evaluate({ text: m.text, level }, rules, { allowDomains: env.allowDomains, classifier: env.classifier });

  if (verdict.action === 'none') {
    // Only fresh messages with text count toward a newcomer's clean-message total. Edits do not, and neither
    // does a message with nothing to check: Telegram's own "joined the group" note, a sticker, a bare photo.
    if (record && !m.isEdit && m.text.trim() !== '') {
      env.store.putUser({ ...record, cleanMessages: record.cleanMessages + 1 });
    }
    return [];
  }

  const now = env.now();
  const intents: Intent[] = [];

  if (settings.mode === 'observe') {
    intents.push({
      kind: 'journal',
      chatId: m.chatId,
      text: journalLine(m, verdict, level, true, env.t),
      grey: isGrey(verdict.action),
    });
  } else {
    const brake = brakeOf(env, m.chatId);
    const tripped = hardCost(verdict.action) && recordHardAction(brake, now, env.brakeOptions ?? DEFAULT_BRAKE);
    if (tripped) {
      // Emergency brake (invariant 5): switch to observe and tell the admins. Do not act on this message.
      env.store.putChat({ ...settings, mode: 'observe' });
      intents.push({
        kind: 'notify_admins',
        chatId: m.chatId,
        text: env.t(m.chatId, 'group.brake', { chat: m.chatId }),
      });
      intents.push({
        kind: 'journal',
        chatId: m.chatId,
        text: `${env.t(m.chatId, 'journal.brake')}\n${journalLine(m, verdict, level, false, env.t)}`,
      });
    } else {
      const muteSeconds = settings.muteSecondsShort;
      const actions = actionNames(verdict.action);
      let undoId: string | undefined;
      if (actions.length > 0) {
        undoId = newUndoId();
        env.store.putUndo({ id: undoId, chatId: m.chatId, userId: m.userId, messageId: m.messageId, actions, createdAt: now });
        // The member's "Why?" button shows the rule names in their language; stored as rule ids.
        env.store.putMeta(`why:${undoId}`, verdict.matches.map((x) => x.ruleId).join(', '));
      }
      intents.push(...activeIntents(m, verdict.action, muteSeconds, env.t, undoId));
      // One journal entry, with its buttons.
      intents.push({ kind: 'journal', chatId: m.chatId, text: journalLine(m, verdict, level, false, env.t), undoId, grey: isGrey(verdict.action) });
    }
  }

  if (hardCost(verdict.action)) {
    // Keep the escalation history even for people whose join we never saw.
    const base = record ?? { chatId: m.chatId, userId: m.userId, firstSeenAt: now, cleanMessages: 0, trusted: false, violationsAt: [] };
    env.store.putUser({ ...base, violationsAt: [...base.violationsAt, now].slice(-20) });
  }
  return intents;
}
