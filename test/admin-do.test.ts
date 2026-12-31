// An admin's command reports the truth: success only after Telegram accepted it; the reason otherwise;
// and if the admin cannot be reached in private, the journal says so.
import { describe, expect, it } from 'vitest';
import { execute, type ExecOptions, type TelegramPort } from '../src/bot/executor.js';
import type { Intent } from '../src/bot/types.js';

type Sent = { chatId: number; text: string };

function port(opts: { unmuteError?: { description: string }; blockAdminDm?: boolean }) {
  const sent: Sent[] = [];
  const p: TelegramPort = {
    deleteMessage: async () => undefined,
    banMember: async () => undefined,
    muteMember: async () => undefined,
    unbanMember: async () => undefined,
    unmuteMember: async () => {
      if (opts.unmuteError) throw Object.assign(new Error('refused'), { error_code: 400, description: opts.unmuteError.description });
    },
    sendMessage: async (chatId, text) => {
      if (opts.blockAdminDm && chatId === 7) throw Object.assign(new Error('blocked'), { error_code: 403 });
      sent.push({ chatId, text });
    },
    sendOnlyTo: async () => undefined,
    sendNotice: async () => undefined,
    answerCallback: async () => undefined,
  };
  return { p, sent };
}

const exec: Omit<ExecOptions, 'log'> = {
  journalFor: () => -5,
  now: () => 0,
  sleep: async () => undefined,
} as never;

const adminIntent = (): Intent => ({
  kind: 'admin_do',
  chatId: -100,
  adminId: 7,
  actions: [{ kind: 'unmute', chatId: -100, userId: 555 }],
  okText: 'Unmuted 555.',
  failText: 'Not done (unmute).',
});

describe('admin command results', () => {
  it('success: the admin gets the success text', async () => {
    const { p, sent } = port({});
    await execute(p, [adminIntent()], { ...exec, log: () => undefined } as ExecOptions);
    expect(sent).toEqual([{ chatId: 7, text: 'Unmuted 555.' }]);
  });

  it('refusal: the admin gets the failure and Telegram\'s reason, never the success text', async () => {
    const { p, sent } = port({ unmuteError: { description: 'Bad Request: user is an administrator of the chat' } });
    await execute(p, [adminIntent()], { ...exec, log: () => undefined } as ExecOptions);
    expect(sent).toHaveLength(1);
    expect(sent[0]!.text).toContain('Not done (unmute).');
    expect(sent[0]!.text).toContain('user is an administrator of the chat');
    expect(sent[0]!.text).not.toContain('Unmuted 555.');
  });

  it('admin never opened the bot in private: the journal says so', async () => {
    const { p, sent } = port({ blockAdminDm: true });
    await execute(p, [adminIntent()], { ...exec, log: () => undefined } as ExecOptions);
    expect(sent.some((s) => s.chatId === -5 && s.text.includes('press Start'))).toBe(true);
  });
});
