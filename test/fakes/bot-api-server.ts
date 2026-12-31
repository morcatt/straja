// A small fake of the Telegram Bot API over HTTP (PROMPT.md 8, "server fals de Bot API").
// grammY talks to it through `apiRoot`, so the real client, serialisation and error handling run.
// It records every call and can fail a call on demand (400, 429 with retry_after, 500).

import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface RecordedCall {
  method: string;
  params: Record<string, unknown>;
}

export interface Injected {
  method: string;
  /** HTTP status to return; Telegram uses 200 with ok:false, but 429/400 are also shown as JSON errors. */
  status: number;
  body: { description: string; parameters?: { retry_after?: number } };
}

const BOT_ID = 1;

export class FakeBotApi {
  readonly calls: RecordedCall[] = [];
  /** Simulated round-trip time per request, in ms. 0 by default. */
  latencyMs = 0;
  /** Injected failures, consumed in order (first match per method). */
  readonly failures: Injected[] = [];
  /** chat id -> administrator user ids. A chat with no entry has no admins listed. */
  readonly admins = new Map<number, number[]>();
  /** Rights of the bot per chat (getChatMember for the bot itself). */
  readonly botRights = new Map<number, Record<string, unknown>>();
  /** Set to make getChatAdministrators fail with this error (fail-open test). */
  adminListFails = false;

  /** Ids given to messages the bot sends, high enough not to clash with ids written in tests. */
  lastMessageId = 5000;

  private server: Server | null = null;
  private constructor(private readonly token: string) {}

  static async start(token: string): Promise<FakeBotApi> {
    const api = new FakeBotApi(token);
    await new Promise<void>((resolve) => {
      api.server = createServer((req, res) => void api.handle(req, res));
      api.server.listen(0, '127.0.0.1', () => resolve());
    });
    return api;
  }

  get apiRoot(): string {
    const addr = this.server!.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  /** Calls of one method, in order. */
  of(method: string): RecordedCall[] {
    return this.calls.filter((c) => c.method === method);
  }

  reset(): void {
    this.calls.length = 0;
  }

  async stop(): Promise<void> {
    await new Promise<void>((resolve) => this.server?.close(() => resolve()));
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = req.url ?? '';
    const expected = `/bot${this.token}/`;
    if (!url.startsWith(expected)) {
      return this.send(res, 404, { ok: false, error_code: 404, description: 'Not Found' });
    }
    const method = url.slice(expected.length).split('?')[0]!;
    const raw = await readBody(req);
    if (this.latencyMs > 0) await new Promise((r) => setTimeout(r, this.latencyMs));
    let params: Record<string, unknown> = {};
    try {
      params = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
    } catch {
      params = Object.fromEntries(new URLSearchParams(raw));
    }
    this.calls.push({ method, params });

    const i = this.failures.findIndex((f) => f.method === method);
    if (i >= 0) {
      const [f] = this.failures.splice(i, 1);
      return this.send(res, f!.status, { ok: false, error_code: f!.status, ...f!.body });
    }
    if (method === 'getChatAdministrators' && this.adminListFails) {
      return this.send(res, 500, { ok: false, error_code: 500, description: 'Internal Server Error' });
    }
    return this.send(res, 200, { ok: true, result: this.resultFor(method, params) });
  }

  private resultFor(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case 'getMe':
        return { id: BOT_ID, is_bot: true, first_name: 'Straja', username: 'straja_test_bot', can_join_groups: true, can_read_all_group_messages: false, supports_inline_queries: false };
      case 'getChatAdministrators': {
        const chatId = Number(params['chat_id']);
        return (this.admins.get(chatId) ?? []).map((id) => ({
          status: 'administrator',
          user: { id, is_bot: false, first_name: `admin${id}` },
          can_be_edited: false,
        }));
      }
      case 'getChatMember':
        return this.botRights.get(Number(params['chat_id'])) ?? { status: 'member', user: { id: Number(params['user_id']), is_bot: true, first_name: 'Straja' } };
      case 'sendMessage':
        // A message shown to one member has message_id 0, as in the Bot API.
        return { message_id: params['ephemeral_message_parameters'] ? 0 : ++this.lastMessageId, date: 0, chat: { id: Number(params['chat_id']), type: 'supergroup' }, text: String(params['text'] ?? '') };
      default:
        return true;
    }
  }

  private send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  }
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => (data += c));
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}
