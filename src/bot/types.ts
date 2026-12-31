// Shared types for the bot layer. Nothing here talks to Telegram directly.

import type { Level } from '../core/rules.js';

/** A message (or edit) as the bot sees it, already reduced to what decisions need. */
export interface IncomingMessage {
  updateId: number;
  chatId: number;
  messageId: number;
  userId: number;
  userIsBot: boolean;
  /** Name as shown in Telegram, for the journal only (never used for decisions). */
  userName?: string;
  /** The shown name and the username, checked for spam. Not stored. */
  nameParts?: string[];
  /** Telegram's own note ("X joined the group"), not something the person wrote. */
  isService?: boolean;
  /** Group title, for the journal only. */
  chatTitle?: string;
  text: string;
  isEdit: boolean;
  /** Sender is an admin, the owner, an anonymous admin, or the post is "as a channel" (invariant 2). */
  senderIsPrivileged: boolean;
  /** Message is a redirected post from the linked channel (invariant 2). */
  isLinkedChannelPost: boolean;
}

/** Someone came into the group. Telegram may tell it twice: as a member update and as a note in the chat. */
export interface JoinEvent {
  chatId: number;
  userId: number;
  userName?: string;
  nameParts: string[];
  chatTitle?: string;
  /** Id of the "X joined the group" note, when that is what we got. */
  noteId?: number;
  /** An admin, someone an admin added, or a bot: never touched. */
  exempt: boolean;
}

export type Mode = 'observe' | 'active';

/** What the bot should do. Pure data; the executor carries it out. */
export type Intent =
  | { kind: 'delete'; chatId: number; messageId: number }
  | { kind: 'ban'; chatId: number; userId: number }
  | { kind: 'mute'; chatId: number; userId: number; seconds: number }
  /** appealId set: the notice gets the "Why?" and "This is a mistake" buttons for this undo record. */
  | { kind: 'explain'; chatId: number; userId: number; text: string; appealId?: string }
  /** `undoId` set: the journal message gets the "mistake" and "correct" buttons for this record. */
  | { kind: 'journal'; chatId: number; text: string; undoId?: string; grey?: boolean }
  | { kind: 'notify_admins'; chatId: number; text: string }
  /** A plain message in the group (replies to commands, rules, warnings). */
  /** privateTo set: the text goes to that user in private, not to the group (admin confirmations). */
  /** onlyFor set: shown in the group, but only to that member; if Telegram cannot do that, removed after a few seconds. */
  | { kind: 'say'; chatId: number; text: string; privateTo?: number; onlyFor?: number }
  /** A warning in the group, as an answer to the member's message. */
  | { kind: 'warn'; chatId: number; messageId: number; text: string }
  | { kind: 'unban'; chatId: number; userId: number }
  | { kind: 'unmute'; chatId: number; userId: number }
  /**
   * An admin's command: the actions run first, then the admin gets `okText` only if Telegram accepted them,
   * or the reason it refused. Never a success message for something that did not happen.
   */
  | { kind: 'admin_do'; chatId: number; adminId: number; actions: Intent[]; okText: string; failText: string };

export interface ChatSettings {
  chatId: number;
  mode: Mode;
  journalChatId: number | null;
  /** Clean messages a newcomer needs before becoming a member (PROMPT 4.2). */
  newcomerMessages: number;
  /** Member mutes for repeated grey-zone or clear rule breaks. */
  muteSecondsShort: number;
}

export interface UserRecord {
  chatId: number;
  userId: number;
  firstSeenAt: number;
  cleanMessages: number;
  trusted: boolean;
  /** Recent rule breaks by timestamp (ms), used to escalate for members. */
  violationsAt: number[];
}

/**
 * What the bot did, kept so an admin can undo it from the journal. The text of the message is
 * NOT stored here: it lives only in the journal message (PROMPT.md 4.7).
 */
export interface UndoRecord {
  id: string;
  chatId: number;
  userId: number;
  messageId: number;
  /** Which actions were carried out, in order: "delete", "ban", "mute". */
  actions: string[];
  createdAt: number;
}

export type { Level };
