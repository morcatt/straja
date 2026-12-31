// A fake Telegram port for tests. It records calls and can be told to fail (e.g. with 429).
// It is not a full Bot API server: it covers what the executor and pipeline use.

import type { TelegramPort } from '../../src/bot/executor.js';

export type Call =
  | { op: 'deleteMessage'; chatId: number; messageId: number }
  | { op: 'banMember'; chatId: number; userId: number }
  | { op: 'muteMember'; chatId: number; userId: number; untilUnix: number }
  | { op: 'sendMessage'; chatId: number; text: string }
  | { op: 'unbanMember'; chatId: number; userId: number }
  | { op: 'unmuteMember'; chatId: number; userId: number }
  | { op: 'answerCallback' };

export class FakeTelegram implements TelegramPort {
  calls: Call[] = [];
  /** Queue of failures returned in order before a call succeeds. */
  failures: Array<{ op: Call['op']; error: unknown }> = [];

  private maybeFail(op: Call['op']): void {
    const i = this.failures.findIndex((f) => f.op === op);
    if (i >= 0) {
      const [f] = this.failures.splice(i, 1);
      throw f!.error;
    }
  }

  async deleteMessage(chatId: number, messageId: number): Promise<void> {
    this.maybeFail('deleteMessage');
    this.calls.push({ op: 'deleteMessage', chatId, messageId });
  }
  async banMember(chatId: number, userId: number): Promise<void> {
    this.maybeFail('banMember');
    this.calls.push({ op: 'banMember', chatId, userId });
  }
  async muteMember(chatId: number, userId: number, untilUnix: number): Promise<void> {
    this.maybeFail('muteMember');
    this.calls.push({ op: 'muteMember', chatId, userId, untilUnix });
  }
  async sendMessage(chatId: number, text: string): Promise<void> {
    this.maybeFail('sendMessage');
    this.calls.push({ op: 'sendMessage', chatId, text });
  }
  async sendOnlyTo(chatId: number, _userId: number, text: string): Promise<number> {
    this.maybeFail('sendMessage');
    this.calls.push({ op: 'sendMessage', chatId, text });
    return 0;
  }

  async sendNotice(chatId: number, text: string, appealId: string): Promise<void> {
    this.maybeFail('sendMessage');
    this.calls.push({ op: 'sendMessage', chatId, text: `${text}\n[notice ${appealId}]` });
  }
  async unbanMember(chatId: number, userId: number): Promise<void> {
    this.calls.push({ op: 'unbanMember', chatId, userId });
  }
  async unmuteMember(chatId: number, userId: number): Promise<void> {
    this.calls.push({ op: 'unmuteMember', chatId, userId });
  }
  async answerCallback(): Promise<void> {
    this.calls.push({ op: 'answerCallback' });
  }
}

/** The error shape grammY throws for a flood wait. */
export function floodError(retryAfter: number): Error & { error_code: number; parameters: { retry_after: number } } {
  return Object.assign(new Error(`Too Many Requests: retry after ${retryAfter}`), {
    error_code: 429,
    parameters: { retry_after: retryAfter },
  });
}
