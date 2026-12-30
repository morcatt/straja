import { describe, expect, it } from 'vitest';
import { execute, retryAfterSeconds, withFloodRetry } from '../src/bot/executor.js';
import type { Intent } from '../src/bot/types.js';
import { FakeTelegram, floodError } from './fakes/fake-telegram.js';

const noSleep = async (): Promise<void> => {};
const logs = (): { log: (e: string, d: Record<string, unknown>) => void; out: Array<[string, Record<string, unknown>]> } => {
  const out: Array<[string, Record<string, unknown>]> = [];
  return { log: (e, d) => out.push([e, d]), out };
};

describe('429 flood control (PROMPT.md 5: respect retry_after)', () => {
  it('reads retry_after only from a 429 error', () => {
    expect(retryAfterSeconds(floodError(7))).toBe(7);
    expect(retryAfterSeconds({ error_code: 400, parameters: { retry_after: 7 } })).toBeUndefined();
    expect(retryAfterSeconds(new Error('x'))).toBeUndefined();
  });

  it('waits and retries, then succeeds', async () => {
    let calls = 0;
    const waits: number[] = [];
    const result = await withFloodRetry(
      async () => {
        calls++;
        if (calls < 3) throw floodError(2);
        return 'ok';
      },
      async (ms) => {
        waits.push(ms);
      },
    );
    expect(result).toBe('ok');
    expect(calls).toBe(3);
    expect(waits).toEqual([3000, 3000]);
  });

  it('gives up after the retry limit', async () => {
    await expect(
      withFloodRetry(
        async () => {
          throw floodError(1);
        },
        noSleep,
        2,
      ),
    ).rejects.toThrow(/retry after 1/);
  });
});

describe('executor', () => {
  it('runs every intent kind through the port', async () => {
    const tg = new FakeTelegram();
    const { log } = logs();
    const intents: Intent[] = [
      { kind: 'delete', chatId: -1, messageId: 10 },
      { kind: 'ban', chatId: -1, userId: 5 },
      { kind: 'mute', chatId: -1, userId: 5, seconds: 600 },
      { kind: 'explain', chatId: -1, userId: 5, text: 'removed' },
      { kind: 'journal', chatId: -1, text: 'journal line' },
      { kind: 'notify_admins', chatId: -1, text: 'admins' },
    ];
    await execute(tg, intents, { journalFor: () => -9, now: () => 1_000_000, sleep: noSleep, log });
    expect(tg.calls.map((c) => c.op)).toEqual([
      'deleteMessage',
      'banMember',
      'muteMember',
      'sendMessage',
      'sendMessage',
      'sendMessage',
    ]);
    const mute = tg.calls.find((c) => c.op === 'muteMember');
    expect(mute).toMatchObject({ untilUnix: 1000 + 600 });
    const journal = tg.calls.filter((c) => c.op === 'sendMessage' && c.chatId === -9);
    expect(journal).toHaveLength(2);
  });

  it('one failed action does not stop the rest, and logs only the error code', async () => {
    const tg = new FakeTelegram();
    tg.failures.push({ op: 'deleteMessage', error: Object.assign(new Error('Bad Request: message to delete not found'), { error_code: 400 }) });
    const { log, out } = logs();
    await execute(
      tg,
      [
        { kind: 'delete', chatId: -1, messageId: 1 },
        { kind: 'ban', chatId: -1, userId: 5 },
      ],
      { journalFor: () => null, now: () => 0, sleep: noSleep, log },
    );
    expect(tg.calls.map((c) => c.op)).toEqual(['banMember']);
    expect(out).toEqual([['action_failed', { kind: 'delete', code: 400 }]]);
    expect(JSON.stringify(out)).not.toContain('not found');
  });

  it('journal intents are skipped when no journal chat is configured', async () => {
    const tg = new FakeTelegram();
    await execute(tg, [{ kind: 'journal', chatId: -1, text: 'x' }], { journalFor: () => null, now: () => 0, sleep: noSleep, log: logs().log });
    expect(tg.calls).toEqual([]);
  });
});
