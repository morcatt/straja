// Opt-in evaluation of a real model (PROMPT.md 4.4). Skipped unless you set both variables:
//   AI_EVAL_ENDPOINT=http://localhost:11434/v1  AI_EVAL_MODEL=qwen2.5:1.5b  npx vitest run test/ai-eval.test.ts
// Prints precision, recall, invalid answers and latency. Nothing is written to the repo.
// The tuning corpus was used to write the rules, so its numbers are optimistic; holdout-2 is the
// better signal, and it was written by the assistant, so it is not independent either.

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { AiJudge } from '../src/ai/judge.js';

const endpoint = process.env['AI_EVAL_ENDPOINT'];
const model = process.env['AI_EVAL_MODEL'];
const RULES = [
  'No advertising of paid services, investments, betting, or easy-money offers.',
  'No requests to contact in private for paid work.',
  'Normal questions and help about the NAS and its software are always fine.',
].join('\n');

const C = fileURLToPath(new URL('./corpus/', import.meta.url));
const spam = (JSON.parse(readFileSync(C + 'spam.json', 'utf8')) as { text: string }[]).map((x) => x.text);
const ham = (JSON.parse(readFileSync(C + 'ham.json', 'utf8')) as { text: string }[]).map((x) => x.text);
const h2 = JSON.parse(readFileSync(C + 'holdout-2.json', 'utf8')) as { spam: { text: string }[]; ham: { text: string }[] };

describe.skipIf(!endpoint || !model)('AI evaluation (opt-in)', () => {
  it('reports how the model does on the corpus', { timeout: 60 * 60_000 }, async () => {
    const judge = new AiJudge({ endpoint: endpoint!, model: model!, timeoutMs: 60_000, maxQueue: 1000, cacheSize: 0 });
    const run = async (texts: string[], label: 'spam' | 'ham') => {
      const out = { violation: 0, ok: 0, uncertain: 0, invalid: 0, ms: 0 };
      for (const text of texts) {
        const t0 = Date.now();
        const v = await judge.judge({ text, rules: RULES, level: 'new' });
        out.ms += Date.now() - t0;
        if (v.source === 'invalid') out.invalid++;
        if (v.verdict === 'violation') out.violation++;
        else if (v.verdict === 'ok') out.ok++;
        else out.uncertain++;
      }
      return { label, ...out, avgMs: Math.round(out.ms / Math.max(1, texts.length)) };
    };
    const results = [
      await run([...spam, ...h2.spam.map((x) => x.text)], 'spam'),
      await run([...ham, ...h2.ham.map((x) => x.text)], 'ham'),
    ];
    console.log(JSON.stringify({ endpoint: 'redacted', model, results }, null, 2));
    expect(results[0]!.violation + results[0]!.ok + results[0]!.uncertain).toBeGreaterThan(0);
  });
});
