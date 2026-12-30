import { mkdtempSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SCHEMA_VERSION, openStore, type SqliteStore } from '../src/bot/sqlite-store.js';
import { levelOf } from '../src/bot/store.js';
import type { ChatSettings, UserRecord } from '../src/bot/types.js';

const chat: ChatSettings = { chatId: -100, mode: 'active', journalChatId: -5, newcomerMessages: 5, muteSecondsShort: 600 };
const user: UserRecord = { chatId: -100, userId: 42, firstSeenAt: 1234, cleanMessages: 3, trusted: false, violationsAt: [1, 2] };

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'straja-test-'));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('SqliteStore: same behaviour as the memory store', () => {
  it('round-trips chat settings, including a null journal id', () => {
    const s = openStore(':memory:');
    s.putChat({ ...chat, journalChatId: null });
    expect(s.getChat(-100)).toEqual({ ...chat, journalChatId: null });
    s.putChat({ ...chat, mode: 'observe' });
    expect(s.getChat(-100)?.mode).toBe('observe');
  });

  it('round-trips user records including the violation history', () => {
    const s = openStore(':memory:');
    s.putUser(user);
    expect(s.getUser(-100, 42)).toEqual(user);
    expect(s.getUser(-100, 43)).toBeUndefined();
  });

  it('keeps users of different chats apart', () => {
    const s = openStore(':memory:');
    s.putUser(user);
    expect(s.getUser(-200, 42)).toBeUndefined();
  });
});

describe('moveChat (group -> supergroup)', () => {
  it('moves settings, users and undo records; a second call changes nothing', () => {
    const s = openStore(':memory:');
    s.putChat(chat);
    s.putUser(user);
    s.putUser({ ...user, userId: 43, cleanMessages: 9 });
    s.putUndo({ id: 'abcdefgh', chatId: -100, userId: 42, messageId: 1, actions: ['delete', 'ban'], createdAt: 5 });

    s.moveChat(-100, -1001);
    s.moveChat(-100, -1001);

    expect(s.getChat(-100)).toBeUndefined();
    expect(s.getChat(-1001)?.mode).toBe('active');
    expect(s.getUser(-1001, 42)?.violationsAt).toEqual([1, 2]);
    expect(s.getUser(-1001, 43)?.cleanMessages).toBe(9);
    expect(s.getUser(-100, 42)).toBeUndefined();
    expect(s.getUndo('abcdefgh')?.chatId).toBe(-1001);
  });

  it('a journal that gets a new id is followed by the groups that report to it', () => {
    const s = openStore(':memory:');
    s.putChat({ ...chat, journalChatId: -5 });
    s.moveChat(-5, -1005);
    expect(s.getChat(-100)?.journalChatId).toBe(-1005);
  });

  it('when the new id already has data, that data is kept', () => {
    const s = openStore(':memory:');
    s.putChat(chat);
    s.putChat({ ...chat, chatId: -1001, mode: 'observe' });
    s.putUser({ ...user, chatId: -1001, cleanMessages: 7 });
    s.putUser({ ...user, cleanMessages: 1 });
    s.moveChat(-100, -1001);
    expect(s.getChat(-1001)?.mode).toBe('observe');
    expect(s.getUser(-1001, 42)?.cleanMessages).toBe(7);
  });
});

describe('persistence across restarts (stage 2 requirement)', () => {
  it('counters, trust and mode survive closing and reopening the file', () => {
    const path = join(dir, 'straja.db');
    const first = openStore(path) as SqliteStore;
    first.putChat(chat);
    first.putUser({ ...user, cleanMessages: 5 });
    first.close();

    const second = openStore(path);
    expect(second.getChat(-100)?.mode).toBe('active');
    const back = second.getUser(-100, 42);
    expect(back?.cleanMessages).toBe(5);
    // Five clean messages means the person is no longer a newcomer after the restart.
    expect(levelOf(back, 5)).toBe('member');
  });

  it('an unknown user after restart is still treated as a member', () => {
    const path = join(dir, 'straja.db');
    openStore(path).close();
    expect(levelOf(openStore(path).getUser(-100, 999), 5)).toBe('member');
  });
});

describe('migrations', () => {
  it('sets the schema version on a new database', () => {
    const path = join(dir, 'v.db');
    openStore(path).close();
    const db = new DatabaseSync(path);
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: SCHEMA_VERSION });
    db.close();
  });

  it('refuses a database that is newer than this bot', () => {
    const path = join(dir, 'future.db');
    const db = new DatabaseSync(path);
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    db.close();
    expect(() => openStore(path)).toThrowError(/newer than this bot/);
  });

  it('does not create a backup for a brand-new database', () => {
    const path = join(dir, 'new.db');
    openStore(path, { backupBeforeMigrate: true }).close();
    expect(readdirSync(dir).filter((f) => f.includes('.bak'))).toEqual([]);
  });

  it('creates the data folder when it does not exist', () => {
    const path = join(dir, 'nested', 'deeper', 'straja.db');
    openStore(path).close();
    expect(existsSync(path)).toBe(true);
  });
});
