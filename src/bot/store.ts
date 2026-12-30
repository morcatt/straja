// Storage interface. The bot only keeps what it needs (PROMPT.md 4.7):
// user id, first sighting, counters, flags, and rule-break timestamps.
// Message text is never stored here. In-memory now; SQLite comes in a later step.

import type { ChatSettings, UndoRecord, UserRecord } from './types.js';
import type { Level } from '../core/rules.js';

export interface Store {
  getChat(chatId: number): ChatSettings | undefined;
  putChat(settings: ChatSettings): void;
  getUser(chatId: number, userId: number): UserRecord | undefined;
  putUser(record: UserRecord): void;
  /** Small key/value area, e.g. the last processed update id (survives restarts). */
  getMeta(key: string): string | undefined;
  putMeta(key: string, value: string): void;
  putUndo(record: UndoRecord): void;
  getUndo(id: string): UndoRecord | undefined;
  deleteUndo(id: string): void;
  /** Records about one person that no admin has decided yet, newest first. */
  undoForUser(userId: number): UndoRecord[];
  /**
   * Group became a supergroup: move settings, users and undo records from `fromChat` to `toChat`.
   * Idempotent. If `toChat` already has data, that data wins and the old data is dropped.
   */
  moveChat(fromChat: number, toChat: number): void;
}

const key = (chatId: number, userId: number): string => `${chatId}:${userId}`;

export class MemoryStore implements Store {
  private chats = new Map<number, ChatSettings>();
  private users = new Map<string, UserRecord>();
  private meta = new Map<string, string>();
  private undo = new Map<string, UndoRecord>();

  getMeta(key: string): string | undefined {
    return this.meta.get(key);
  }

  putMeta(key: string, value: string): void {
    this.meta.set(key, value);
  }

  putUndo(record: UndoRecord): void {
    this.undo.set(record.id, { ...record, actions: [...record.actions] });
  }

  getUndo(id: string): UndoRecord | undefined {
    const r = this.undo.get(id);
    return r ? { ...r, actions: [...r.actions] } : undefined;
  }

  deleteUndo(id: string): void {
    this.undo.delete(id);
  }

  undoForUser(userId: number): UndoRecord[] {
    return [...this.undo.values()]
      .filter((r) => r.userId === userId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .map((r) => ({ ...r, actions: [...r.actions] }));
  }

  moveChat(fromChat: number, toChat: number): void {
    if (fromChat === toChat) return;
    const from = this.chats.get(fromChat);
    if (from && !this.chats.has(toChat)) this.chats.set(toChat, { ...from, chatId: toChat });
    this.chats.delete(fromChat);
    for (const [id, c] of this.chats) if (c.journalChatId === fromChat) this.chats.set(id, { ...c, journalChatId: toChat });

    for (const [k, u] of [...this.users.entries()]) {
      if (u.chatId !== fromChat) continue;
      const target = `${toChat}:${u.userId}`;
      if (!this.users.has(target)) this.users.set(target, { ...u, chatId: toChat });
      this.users.delete(k);
    }
    for (const [id, r] of [...this.undo.entries()]) {
      if (r.chatId === fromChat) this.undo.set(id, { ...r, chatId: toChat });
    }
  }

  getChat(chatId: number): ChatSettings | undefined {
    return this.chats.get(chatId);
  }

  putChat(settings: ChatSettings): void {
    this.chats.set(settings.chatId, { ...settings });
  }

  getUser(chatId: number, userId: number): UserRecord | undefined {
    const u = this.users.get(key(chatId, userId));
    return u ? { ...u, violationsAt: [...u.violationsAt] } : undefined;
  }

  putUser(record: UserRecord): void {
    this.users.set(key(record.chatId, record.userId), {
      ...record,
      violationsAt: [...record.violationsAt],
    });
  }
}

/**
 * Trust level (PROMPT.md 4.2).
 * - Trusted only when marked trusted (automatic trust by age and activity is not built yet).
 * - No record: the bot never saw this person join, so they count as a member.
 *   That is the rule for everyone who was in the group before the bot was installed.
 * - Fewer clean messages than the threshold: newcomer.
 */
export function levelOf(record: UserRecord | undefined, newcomerMessages: number): Level {
  if (!record) return 'member';
  if (record.trusted) return 'trusted';
  return record.cleanMessages < newcomerMessages ? 'new' : 'member';
}
