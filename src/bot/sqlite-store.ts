// SQLite persistence using Node's built-in node:sqlite (no native build, PROMPT.md 6).
// Only parameterised queries. Schema changes go through numbered migrations (PROMPT.md 5).

import { copyFileSync, existsSync, mkdirSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Store } from './store.js';
import type { ChatSettings, Mode, UndoRecord, UserRecord } from './types.js';

/** Each entry is one schema version. Never edit an old entry; append a new one. */
const MIGRATIONS: string[] = [
  `CREATE TABLE chats (
     chat_id INTEGER PRIMARY KEY,
     mode TEXT NOT NULL CHECK (mode IN ('observe','active')),
     journal_chat_id INTEGER,
     newcomer_messages INTEGER NOT NULL,
     mute_seconds_short INTEGER NOT NULL
   );
   CREATE TABLE users (
     chat_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     first_seen_at INTEGER NOT NULL,
     clean_messages INTEGER NOT NULL DEFAULT 0,
     trusted INTEGER NOT NULL DEFAULT 0,
     violations_at TEXT NOT NULL DEFAULT '[]',
     PRIMARY KEY (chat_id, user_id)
   );`,
  // v2: key/value area for the last processed update id (no re-processing after a restart).
  `CREATE TABLE meta (
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   );`,
  // v3: records behind the journal buttons. No message text is stored here.
  `CREATE TABLE undo (
     id TEXT PRIMARY KEY,
     chat_id INTEGER NOT NULL,
     user_id INTEGER NOT NULL,
     message_id INTEGER NOT NULL,
     actions TEXT NOT NULL,
     created_at INTEGER NOT NULL
   );`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

interface ChatRow {
  chat_id: number;
  mode: Mode;
  journal_chat_id: number | null;
  newcomer_messages: number;
  mute_seconds_short: number;
}

interface UserRow {
  chat_id: number;
  user_id: number;
  first_seen_at: number;
  clean_messages: number;
  trusted: number;
  violations_at: string;
}

interface UndoRow {
  id: string;
  chat_id: number;
  user_id: number;
  message_id: number;
  actions: string;
  created_at: number;
}

const toUndo = (r: UndoRow): UndoRecord => ({
  id: r.id,
  chatId: r.chat_id,
  userId: r.user_id,
  messageId: r.message_id,
  actions: JSON.parse(r.actions) as string[],
  createdAt: r.created_at,
});

export interface OpenOptions {
  /** Copy the file to `<file>.before-v<N>.bak` before migrating an existing database. */
  backupBeforeMigrate?: boolean;
}

export function openStore(path: string, opts: OpenOptions = {}): SqliteStore {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  migrate(db, path, opts);
  return new SqliteStore(db);
}

function userVersion(db: DatabaseSync): number {
  const row = db.prepare('PRAGMA user_version').get() as { user_version: number };
  return row.user_version;
}

function migrate(db: DatabaseSync, path: string, opts: OpenOptions): void {
  const current = userVersion(db);
  if (current > SCHEMA_VERSION) {
    throw new Error(`database schema v${current} is newer than this bot (v${SCHEMA_VERSION}); upgrade the bot`);
  }
  if (current === SCHEMA_VERSION) return;

  // Back up an existing, non-empty database before changing it.
  if (opts.backupBeforeMigrate && path !== ':memory:' && existsSync(path) && statSync(path).size > 0 && current > 0) {
    copyFileSync(path, `${path}.before-v${SCHEMA_VERSION}.bak`);
  }
  for (let v = current; v < SCHEMA_VERSION; v++) {
    db.exec('BEGIN');
    try {
      db.exec(MIGRATIONS[v]!);
      db.exec(`PRAGMA user_version = ${v + 1}`);
      db.exec('COMMIT');
    } catch (e) {
      db.exec('ROLLBACK');
      throw e;
    }
  }
}

export class SqliteStore implements Store {
  private readonly getChatStmt;
  private readonly putChatStmt;
  private readonly getUserStmt;
  private readonly putUserStmt;
  private readonly getMetaStmt;
  private readonly putMetaStmt;
  private readonly putUndoStmt;
  private readonly getUndoStmt;
  private readonly deleteUndoStmt;
  private readonly undoForUserStmt;

  constructor(private readonly db: DatabaseSync) {
    this.putUndoStmt = db.prepare(
      `INSERT INTO undo (id, chat_id, user_id, message_id, actions, created_at) VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET actions = excluded.actions`,
    );
    this.getUndoStmt = db.prepare('SELECT * FROM undo WHERE id = ?');
    this.deleteUndoStmt = db.prepare('DELETE FROM undo WHERE id = ?');
    this.undoForUserStmt = db.prepare('SELECT * FROM undo WHERE user_id = ? ORDER BY created_at DESC');
    this.getMetaStmt = db.prepare('SELECT value FROM meta WHERE key = ?');
    this.putMetaStmt = db.prepare(
      'INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    this.getChatStmt = db.prepare('SELECT * FROM chats WHERE chat_id = ?');
    this.putChatStmt = db.prepare(
      `INSERT INTO chats (chat_id, mode, journal_chat_id, newcomer_messages, mute_seconds_short)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET mode = excluded.mode, journal_chat_id = excluded.journal_chat_id,
         newcomer_messages = excluded.newcomer_messages, mute_seconds_short = excluded.mute_seconds_short`,
    );
    this.getUserStmt = db.prepare('SELECT * FROM users WHERE chat_id = ? AND user_id = ?');
    this.putUserStmt = db.prepare(
      `INSERT INTO users (chat_id, user_id, first_seen_at, clean_messages, trusted, violations_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(chat_id, user_id) DO UPDATE SET first_seen_at = excluded.first_seen_at,
         clean_messages = excluded.clean_messages, trusted = excluded.trusted, violations_at = excluded.violations_at`,
    );
  }

  getChat(chatId: number): ChatSettings | undefined {
    const r = this.getChatStmt.get(chatId) as ChatRow | undefined;
    if (!r) return undefined;
    return {
      chatId: r.chat_id,
      mode: r.mode,
      journalChatId: r.journal_chat_id,
      newcomerMessages: r.newcomer_messages,
      muteSecondsShort: r.mute_seconds_short,
    };
  }

  putChat(s: ChatSettings): void {
    this.putChatStmt.run(s.chatId, s.mode, s.journalChatId, s.newcomerMessages, s.muteSecondsShort);
  }

  getUser(chatId: number, userId: number): UserRecord | undefined {
    const r = this.getUserStmt.get(chatId, userId) as UserRow | undefined;
    if (!r) return undefined;
    return {
      chatId: r.chat_id,
      userId: r.user_id,
      firstSeenAt: r.first_seen_at,
      cleanMessages: r.clean_messages,
      trusted: r.trusted === 1,
      violationsAt: JSON.parse(r.violations_at) as number[],
    };
  }

  putUser(u: UserRecord): void {
    this.putUserStmt.run(
      u.chatId,
      u.userId,
      u.firstSeenAt,
      u.cleanMessages,
      u.trusted ? 1 : 0,
      JSON.stringify(u.violationsAt),
    );
  }

  getMeta(key: string): string | undefined {
    const r = this.getMetaStmt.get(key) as { value: string } | undefined;
    return r?.value;
  }

  putMeta(key: string, value: string): void {
    this.putMetaStmt.run(key, value);
  }

  putUndo(r: UndoRecord): void {
    this.putUndoStmt.run(r.id, r.chatId, r.userId, r.messageId, JSON.stringify(r.actions), r.createdAt);
  }

  getUndo(id: string): UndoRecord | undefined {
    const r = this.getUndoStmt.get(id) as UndoRow | undefined;
    return r ? toUndo(r) : undefined;
  }

  undoForUser(userId: number): UndoRecord[] {
    return (this.undoForUserStmt.all(userId) as unknown as UndoRow[]).map(toUndo);
  }

  deleteUndo(id: string): void {
    this.deleteUndoStmt.run(id);
  }

  moveChat(fromChat: number, toChat: number): void {
    if (fromChat === toChat) return;
    this.db.exec('BEGIN');
    try {
      // Settings: keep the target's row if it exists, otherwise move the old one.
      this.db.prepare(
        `UPDATE chats SET chat_id = ? WHERE chat_id = ?
           AND NOT EXISTS (SELECT 1 FROM chats WHERE chat_id = ?)`,
      ).run(toChat, fromChat, toChat);
      this.db.prepare('DELETE FROM chats WHERE chat_id = ?').run(fromChat);

      // The chat may be the journal of other groups.
      this.db.prepare('UPDATE chats SET journal_chat_id = ? WHERE journal_chat_id = ?').run(toChat, fromChat);

      // Users: move those the target does not have yet; drop the rest of the old rows.
      this.db.prepare(
        `UPDATE users SET chat_id = ? WHERE chat_id = ?
           AND user_id NOT IN (SELECT user_id FROM users WHERE chat_id = ?)`,
      ).run(toChat, fromChat, toChat);
      this.db.prepare('DELETE FROM users WHERE chat_id = ?').run(fromChat);

      this.db.prepare('UPDATE undo SET chat_id = ? WHERE chat_id = ?').run(toChat, fromChat);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }
}
