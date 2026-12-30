import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluate } from '../src/core/verdict.js';
import { type RulePack, type Level, loadRulePack } from '../src/core/rules.js';

// Corpus written by hand (synthetic). IMPORTANT: this corpus was also used to write the rules,
// so these numbers are NOT an honest measure of real-world accuracy. A held-out set is needed
// before any figure is reported (see docs/PROGRESS.md).
const load = <T>(rel: string): T =>
  JSON.parse(readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8')) as T;

const rules = loadRulePack(load<RulePack>('../packs/balanced.json')).rules;
const spam = load<Array<{ text: string; level: Level }>>('./corpus/spam.json');
const ham = load<Array<{ text: string }>>('./corpus/ham.json');
const ALLOW = ['github.com', 'xpenology.com', 't.me'];

describe('corpus: spam is caught (recall)', () => {
  it('catches at least 90% of spam with an action', () => {
    const caught = spam.filter(
      (s) => evaluate({ text: s.text, level: s.level }, rules, { allowDomains: ALLOW }).action !== 'none',
    );
    const recall = caught.length / spam.length;
    expect(recall, `recall ${(recall * 100).toFixed(1)}%`).toBeGreaterThanOrEqual(0.9);
  });
});

describe('corpus: ham is not punished', () => {
  it('no ham message gets an action as a member (target: zero hard actions)', () => {
    const hits = ham.filter(
      (h) => evaluate({ text: h.text, level: 'member' }, rules, { allowDomains: ALLOW }).action !== 'none',
    );
    expect(hits.map((h) => h.text)).toEqual([]);
  });

  it('no ham message gets a ban as a new-comer', () => {
    const bans = ham.filter(
      (h) => evaluate({ text: h.text, level: 'new' }, rules, { allowDomains: ALLOW }).action === 'delete_ban',
    );
    expect(bans.map((h) => h.text)).toEqual([]);
  });
});
