import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { evaluate, stripAllowedLinks } from '../src/core/verdict.js';
import { type CompiledRule, type RulePack, compileRule, loadRulePack } from '../src/core/rules.js';

const packPath = fileURLToPath(new URL('../packs/balanced.json', import.meta.url));
const rules = loadRulePack(JSON.parse(readFileSync(packPath, 'utf8')) as RulePack).rules;

const ALLOW = ['github.com', 'xpenology.com', 'xpenology_faq'];

describe('policy table (PROMPT.md 4.2)', () => {
  it('new-comer + clear spam -> delete and ban', () => {
    const v = evaluate({ text: 'Продаю VPN, пишите в лс', level: 'new' }, rules);
    expect(v.action).toBe('delete_ban');
    expect(v.matches.map((m) => m.ruleId)).toContain('vpn_commercial');
  });

  it('new-comer + grey zone -> mute and review', () => {
    const v = evaluate({ text: 'Заходи https://example-offer.test/bonus', level: 'new' }, rules);
    expect(v.action).toBe('mute_review');
  });

  it('member + clear spam -> delete and explain, never ban', () => {
    const v = evaluate({ text: 'Продам VPN на год, цена 300р', level: 'member' }, rules);
    expect(v.action).toBe('delete_explain');
  });

  it('member + a link is not a reason to act', () => {
    const v = evaluate({ text: 'Вот статья https://example-offer.test/x', level: 'member' }, rules);
    expect(v.action).toBe('none');
  });

  it('trusted users only get a review, even on clear spam', () => {
    const v = evaluate({ text: 'Продам VPN, пишите в лс', level: 'trusted' }, rules);
    expect(v.action).toBe('review');
  });

  it('a clean message gets no action and says why', () => {
    const v = evaluate({ text: 'Спасибо, всё заработало', level: 'new' }, rules);
    expect(v.action).toBe('none');
    expect(v.explanation).toBe('no rule matched');
  });
});

describe('exemptions and allowlist', () => {
  it('exempt senders are never matched (invariant 2)', () => {
    const v = evaluate({ text: 'Продаю VPN, пишите в лс', level: 'new', exempt: true }, rules);
    expect(v.action).toBe('none');
    expect(v.matches).toEqual([]);
  });

  it('links to allowlisted domains are stripped before matching', () => {
    const v = evaluate(
      { text: 'Исходники здесь https://github.com/example/tool', level: 'new' },
      rules,
      { allowDomains: ALLOW },
    );
    expect(v.action).toBe('none');
  });

  it('allowlist matches whole domains and subdomains only', () => {
    expect(stripAllowedLinks('https://github.com/a', ALLOW)).not.toContain('github');
    expect(stripAllowedLinks('https://evil-github.com/a', ALLOW)).toContain('evil-github');
    expect(stripAllowedLinks('https://gist.github.com/a', ALLOW)).not.toContain('gist');
    expect(stripAllowedLinks('https://github.com.evil.test/a', ALLOW)).toContain('evil');
  });
});

describe('fail-open (invariant 1)', () => {
  it('an internal error gives no action and reports the error', () => {
    const broken: CompiledRule = compileRule({
      id: 'broken_rule',
      title: 'throws on purpose',
      severity: 'clear',
      levels: ['new'],
      pattern: { type: 'words', words: ['x'] },
      positives: [{ text: 'x' }],
      negatives: [{ text: 'y' }],
    });
    broken.matches = () => {
      throw new Error('boom');
    };
    const v = evaluate({ text: 'anything', level: 'new' }, [broken]);
    expect(v.action).toBe('none');
    expect(v.error).toBe('boom');
  });
});
