import { describe, expect, it } from 'vitest';
import { GROUP_ANONYMOUS_BOT_ID, extractText, toIncoming } from '../src/bot/adapter.js';
import { ConfigError, loadConfig, redact } from '../src/config.js';

const admins = new Set([7]);
const base = { updateId: 1, isEdit: false, adminIds: admins };

describe('adapter: what the pipeline sees', () => {
  it('adds the hidden address behind a text_link entity to the text', () => {
    const text = extractText({
      message_id: 1,
      chat: { id: -1 },
      text: 'Нажми сюда',
      entities: [{ type: 'text_link', url: 'https://spam.example.test/x' }],
    });
    expect(text).toContain('https://spam.example.test/x');
  });

  it('reads captions as well as text', () => {
    expect(extractText({ message_id: 1, chat: { id: -1 }, caption: 'VPN продам' })).toBe('VPN продам');
  });

  it('marks admins, anonymous admins and channel-as-chat posts as privileged', () => {
    const adminMsg = toIncoming({ message_id: 1, chat: { id: -1 }, from: { id: 7 }, text: 'x' }, base);
    const anon = toIncoming({ message_id: 2, chat: { id: -1 }, from: { id: GROUP_ANONYMOUS_BOT_ID }, text: 'x' }, base);
    const asChannel = toIncoming({ message_id: 3, chat: { id: -1 }, from: { id: 9 }, sender_chat: { id: -100 }, text: 'x' }, base);
    expect(adminMsg.senderIsPrivileged).toBe(true);
    expect(anon.senderIsPrivileged).toBe(true);
    expect(asChannel.senderIsPrivileged).toBe(true);
  });

  it('marks auto-forwarded linked-channel posts', () => {
    const m = toIncoming({ message_id: 1, chat: { id: -1 }, from: { id: 9 }, text: 'x', is_automatic_forward: true }, base);
    expect(m.isLinkedChannelPost).toBe(true);
  });

  it('a plain member is not privileged', () => {
    const m = toIncoming({ message_id: 1, chat: { id: -1 }, from: { id: 9 }, text: 'x' }, base);
    expect(m.senderIsPrivileged).toBe(false);
    expect(m.isLinkedChannelPost).toBe(false);
  });
});

describe('config', () => {
  it('requires BOT_TOKEN and names the variable without echoing any value', () => {
    try {
      loadConfig({});
      throw new Error('should not reach here');
    } catch (e) {
      expect(e).toBeInstanceOf(ConfigError);
      expect((e as ConfigError).problems.join('\n')).toContain('BOT_TOKEN is required');
    }
  });

  it('rejects a malformed token but does not print it', () => {
    const fake = 'SECRETVALUE-not-a-token';
    try {
      loadConfig({ BOT_TOKEN: fake });
      throw new Error('should not reach here');
    } catch (e) {
      const text = (e as Error).message;
      expect(text).toContain('does not look like a Telegram token');
      expect(text).not.toContain(fake);
    }
  });

  it('accepts a well-formed token and parses the lists', () => {
    const cfg = loadConfig({
      BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef',
      JOURNAL_CHAT_ID: '-1001234',
      ALLOW_USER_IDS: '1, 2,3',
      ACTIVE_CHAT_IDS: '-100',
    });
    expect(cfg.journalChatId).toBe(-1001234);
    expect(cfg.allowUserIds).toEqual([1, 2, 3]);
    expect(cfg.activeChatIds).toEqual([-100]);
    expect(cfg.allowDomains).toContain('github.com');
  });

  it('reports every bad variable at once', () => {
    try {
      loadConfig({ BOT_TOKEN: '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef', JOURNAL_CHAT_ID: 'abc', ALLOW_USER_IDS: 'x', LOG_LEVEL: 'loud' });
      throw new Error('should not reach here');
    } catch (e) {
      const problems = (e as ConfigError).problems;
      expect(problems).toHaveLength(3);
    }
  });

  it('redact removes the token from any text', () => {
    const token = '123456:ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdef';
    expect(redact(`GET /bot${token}/getMe failed`, token)).not.toContain(token);
  });
});
