// Commands used inside the group (PROMPT.md 4.5). Pure: returns intents for the executor.
// Admin-only commands are checked against the admin list the app already has.

import { MAX_JOURNAL_TEXT, nameOkKey, NEXT_NAME } from './pipeline.js';
import { GROUP_COMMANDS, parseWords } from './admin.js';
import type { Store } from './store.js';
import type { Intent } from './types.js';

export interface GroupCommandInput {
  chatId: number;
  fromId: number;
  fromName?: string;
  isAdmin: boolean;
  text: string;
  /** The message this command replies to, if any. */
  reply?: { messageId: number; userId: number; isBot?: boolean; userName?: string; text?: string };
  /** Bot username without "@": commands written for another bot are ignored. */
  botUsername?: string;
  /** The command message itself: it is removed from the group. */
  messageId?: number;
}

export interface GroupCommandDeps {
  store: Store;
  t: (chatId: number, key: string, vars?: Record<string, string | number>) => string;
  /** Rules text for the group, if the admins have written one. */
  rules(chatId: number): string | undefined;
  now: () => number;
  /** Is there a chat where the admins get reports about this group? */
  hasJournal(chatId: number): boolean;
  /** This group's own words (read and write). */
  customWords(chatId: number): string[];
  setCustomWords(chatId: number, words: string[]): void;
  /** The built-in words and this group's own words, as text for the admins. */
  wordList(chatId: number): { title: string; built: string[]; own: string[] };
  /** Built-in words switched off for this group, and the full list of built-in words. */
  skipWords(chatId: number): string[];
  setSkipWords(chatId: number, words: string[]): void;
  builtInWords(): string[];
}

const ADMIN_ONLY: ReadonlySet<string> = new Set([...GROUP_COMMANDS.reply, ...GROUP_COMMANDS.words]);
const EVERYONE: ReadonlySet<string> = new Set(GROUP_COMMANDS.everyone);
const MUTE_SECONDS = 3600;

/**
 * Who a moderation command is about: the author of the replied message, or a numeric id written
 * after the command (e.g. "/unmute 1234567890"). The id is what the journal shows, and it lets an
 * admin lift a mute or ban when the person cannot write a message to reply to.
 */
export function targetOf(input: GroupCommandInput): number | undefined {
  // A reply to the bot's own message (e.g. the "your message was removed" note) names the bot, not the person.
  if (input.reply) return input.reply.isBot ? undefined : input.reply.userId;
  const arg = input.text.trim().split(/\s+/)[1];
  return arg !== undefined && /^\d{5,15}$/.test(arg) ? Number(arg) : undefined;
}

/** Parses "/name" or "/name@bot args". Returns null for ordinary text. */
export function parseCommand(text: string, botUsername?: string): string | null {
  const m = /^\/([a-z_]+)(?:@([a-z0-9_]+))?(?:\s|$)/i.exec(text.trim());
  if (!m) return null;
  const [, name, target] = m;
  if (target && botUsername && target.toLowerCase() !== botUsername.toLowerCase()) return null;
  return name!.toLowerCase();
}

export function groupCommand(input: GroupCommandInput, deps: GroupCommandDeps): Intent[] {
  const name = parseCommand(input.text, input.botUsername);
  if (name === null) return [];
  // Every command disappears from the group, whoever typed it: commands must not fill the chat.
  const hide: Intent[] = input.messageId !== undefined ? [{ kind: 'delete', chatId: input.chatId, messageId: input.messageId }] : [];
  if (ADMIN_ONLY.has(name)) {
    // No public reply. What the admin needs to know goes to the admin in private.
    if (!input.isAdmin) return hide;
    const out = runCommand(name, input, deps);
    const says = out.filter((i): i is Extract<Intent, { kind: 'say' }> => i.kind === 'say');
    const actions = out.filter((i) => i.kind !== 'say');
    if (actions.length > 0 && says.length === 1) {
      // The success text is sent only if Telegram accepted the action; otherwise the admin gets the reason.
      const okText = says[0]!.text;
      const failText = deps.t(chatId(input), 'admin.failed', { action: name });
      return [...hide, { kind: 'admin_do', chatId: chatId(input), adminId: input.fromId, actions, okText, failText }];
    }
    return [...hide, ...out.map((i): Intent => (i.kind === 'say' ? { ...i, privateTo: input.fromId } : i))];
  }
  if (!EVERYONE.has(name)) return [];
  // Only the member who asked sees the answer. An admin who sends /rules wants everybody to read them.
  const forAll = name === 'rules' && input.isAdmin;
  return [...hide, ...runCommand(name, input, deps).map((i): Intent => (i.kind === 'say' && !forAll ? { ...i, onlyFor: input.fromId } : i))];
}

const chatId = (input: GroupCommandInput): number => input.chatId;

const person = (id: number, name?: string): string => (name ? `${name} (id ${id})` : `id ${id}`);

/** Opens the message for people who are in the group. Telegram has such links only for supergroups (ids that start with -100). */
function messageLink(chatId: number, messageId: number): string | null {
  const m = /^-100(\d+)$/.exec(String(chatId));
  return m ? `https://t.me/c/${m[1]}/${messageId}` : null;
}

/** A member's report, with everything an admin needs to decide without looking for the message. */
function reportText(input: GroupCommandInput, reply: NonNullable<GroupCommandInput['reply']>, deps: GroupCommandDeps): string {
  const id = input.chatId;
  const link = messageLink(id, reply.messageId);
  return [
    deps.t(id, 'journal.report'),
    deps.t(id, 'journal.where', { group: deps.wordList(id).title, message: reply.messageId }),
    deps.t(id, 'journal.report_author', { who: person(reply.userId, reply.userName) }),
    deps.t(id, 'journal.report_by', { who: person(input.fromId, input.fromName) }),
    deps.t(id, 'journal.text', { text: reply.text ? reply.text.slice(0, MAX_JOURNAL_TEXT) : deps.t(id, 'journal.report_no_text') }),
    ...(link ? [deps.t(id, 'journal.report_open', { link })] : []),
  ].join('\n');
}

function runCommand(name: string, input: GroupCommandInput, deps: GroupCommandDeps): Intent[] {
  const { chatId, reply } = input;
  const say = (key: string, vars?: Record<string, string | number>): Intent => ({ kind: 'say', chatId, text: deps.t(chatId, key, vars) });

  switch (name) {
    case 'words': {
      const { title, built, own } = deps.wordList(chatId);
      const text = [
        deps.t(chatId, 'group.words_for', { group: title }),
        deps.t(chatId, 'group.words_title'),
        ...built,
        '',
        deps.t(chatId, 'group.words_own'),
        own.length > 0 ? own.join(', ') : deps.t(chatId, 'group.words_none'),
      ].join('\n');
      return [{ kind: 'say', chatId, text: text.slice(0, 3500) }];
    }
    case 'rules': {
      const text = deps.rules(chatId);
      return [{ kind: 'say', chatId, text: text ?? deps.t(chatId, 'group.rules_empty') }];
    }
    case 'report': {
      // Tapped in the "/" menu, the command is sent at once, without a reply: say how it is done.
      if (!reply) return [say('group.report_how')];
      if (!deps.hasJournal(chatId)) return [say('group.report_nowhere')];
      return [{ kind: 'journal', chatId, text: reportText(input, reply, deps) }, say('group.report_sent')];
    }
    case 'warn': {
      // The member must see it, so it goes to the group; the admin gets the confirmation in private.
      if (!reply || reply.isBot) return [say('group.reply_needed')];
      const who = reply.userName ?? `id ${reply.userId}`;
      return [{ kind: 'warn', chatId, messageId: reply.messageId, text: deps.t(chatId, 'group.warned', { who }) }, say('group.warn_sent', { who })];
    }
    case 'spam':
      if (!reply) return [say('group.reply_needed')];
      return [
        { kind: 'delete', chatId, messageId: reply.messageId },
        { kind: 'ban', chatId, userId: reply.userId },
        { kind: 'journal', chatId, text: deps.t(chatId, 'journal.admin_spam', { admin: person(input.fromId, input.fromName), user: person(reply.userId, reply.userName), message: reply.messageId }) },
        say('group.spam_done'),
      ];
    case 'mute': {
      const target = targetOf(input);
      if (target === undefined) return [say('group.reply_or_id')];
      return [{ kind: 'mute', chatId, userId: target, seconds: MUTE_SECONDS }, say('group.muted', { user: target })];
    }
    case 'kw':
    case 'unkw': {
      const typed = input.text.trim().replace(/^\/\S+\s*/, '').trim().toLowerCase();
      const words = deps.customWords(chatId);
      const group = deps.wordList(chatId).title;
      const list = (xs: string[]): string => xs.join(', ').slice(0, 3000);
      if (name === 'kw') {
        const { good, bad } = parseWords(typed);
        if (good.length === 0) return [say('group.kw_bad')];
        deps.setCustomWords(chatId, [...new Set([...words, ...good])]);
        const lines = [deps.t(chatId, 'group.kw_added', { group, words: list(good) })];
        if (bad.length > 0) lines.push(deps.t(chatId, 'group.kw_skipped', { words: list(bad) }));
        return [{ kind: 'say', chatId, text: lines.join('\n') }];
      }
      if (typed === '') return [say('group.kw_bad')];
      // An entry saved with commas in it (older versions did that) can still be removed as it is.
      const asked = words.includes(typed) ? [typed] : [...new Set(typed.split(/[,;\n]+/).map((w) => w.trim()).filter((w) => w !== ''))];
      const removed = asked.filter((w) => words.includes(w));
      const missing = asked.filter((w) => !words.includes(w));
      if (removed.length > 0) deps.setCustomWords(chatId, words.filter((w) => !removed.includes(w)));
      const lines: string[] = [];
      if (removed.length > 0) lines.push(deps.t(chatId, 'group.kw_removed', { group, words: list(removed) }));
      if (missing.length > 0) lines.push(deps.t(chatId, 'group.kw_missing', { group, words: list(missing) }));
      return [{ kind: 'say', chatId, text: lines.join('\n') }];
    }
    case 'skipword':
    case 'unskipword': {
      const word = input.text.trim().replace(/^\/\S+\s*/, '').trim().toLowerCase();
      if (word.length === 0) return [say('group.skip_bad')];
      const current = deps.skipWords(chatId);
      if (name === 'skipword') {
        if (!deps.builtInWords().includes(word)) return [say('group.skip_unknown')];
        if (!current.includes(word)) deps.setSkipWords(chatId, [...current, word]);
        return [say('group.skip_done')];
      }
      deps.setSkipWords(chatId, current.filter((w) => w !== word));
      return [say('group.unskip_done')];
    }
    case 'unmute': {
      const target = targetOf(input);
      if (target === undefined) return [say('group.reply_or_id')];
      return [{ kind: 'unmute', chatId, userId: target }, say('group.unmuted_by_admin', { user: target })];
    }
    case 'ban': {
      const target = targetOf(input);
      if (target === undefined) return [say('group.reply_or_id')];
      return [{ kind: 'ban', chatId, userId: target }, say('group.banned', { user: target })];
    }
    case 'unban': {
      const target = targetOf(input);
      if (target === undefined) return [say('group.reply_or_id')];
      // The admin wants this person back: their name must not get them banned again at the door.
      deps.store.putMeta(nameOkKey(chatId, target), NEXT_NAME);
      return [{ kind: 'unban', chatId, userId: target }, say('group.unbanned', { user: target })];
    }
    case 'trust': {
      if (!reply) return [say('group.reply_needed')];
      const rec = deps.store.getUser(chatId, reply.userId) ?? {
        chatId,
        userId: reply.userId,
        firstSeenAt: deps.now(),
        cleanMessages: 0,
        trusted: false,
        violationsAt: [],
      };
      deps.store.putUser({ ...rec, trusted: true });
      return [say('group.trusted')];
    }
    default:
      return [];
  }
}
