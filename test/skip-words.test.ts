import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { loadRulePack, type RulePack } from '../src/core/rules.js';
import { evaluate } from '../src/core/verdict.js';
import { pruneRules } from '../src/app.js';

const rules = loadRulePack(
  JSON.parse(readFileSync(fileURLToPath(new URL('../packs/balanced.json', import.meta.url)), 'utf8')) as RulePack,
).rules;

describe('pruneRules: a word switched off for one group', () => {
  it('a message that only matched a switched-off word is no longer caught', () => {
    const before = evaluate({ text: 'Продам VPN, цена 300р', level: 'member' }, rules);
    expect(before.action).not.toBe('none');
    // The VPN word is switched off: the VPN rule needs it, so it cannot match. Other rules still can.
    const pruned = pruneRules(rules, new Set(['vpn']));
    const after = evaluate({ text: 'Продам VPN, цена 300р', level: 'member' }, pruned);
    expect(after.matches.some((m) => m.ruleId === 'vpn_commercial')).toBe(false);
  });

  it('the other rules are unchanged', () => {
    const pruned = pruneRules(rules, new Set(['казино']));
    const a = evaluate({ text: 'Продам VPN на год, цена 300р', level: 'member' }, pruned);
    expect(a.matches.some((m) => m.ruleId === 'vpn_commercial')).toBe(true);
  });
});
