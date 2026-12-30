import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { normalize } from '../src/core/normalize.js';
import { type RulePack, loadRulePack, validateRulePack } from '../src/core/rules.js';

const packPath = fileURLToPath(new URL('../packs/balanced.json', import.meta.url));
const pack = JSON.parse(readFileSync(packPath, 'utf8')) as RulePack;

// CI rule (PROMPT.md 4.3): every rule must catch its positives and must not catch its negatives.
describe('balanced pack: examples', () => {
  const loaded = loadRulePack(pack);

  for (const rule of loaded.rules) {
    describe(rule.id, () => {
      it('has examples on both sides', () => {
        expect(rule.file.positives.length).toBeGreaterThan(0);
        expect(rule.file.negatives.length).toBeGreaterThan(0);
      });

      it('catches every positive example', () => {
        for (const ex of rule.file.positives) {
          expect(rule.matches(normalize(ex.text)), ex.text).toBe(true);
        }
      });

      it('does not catch any negative example', () => {
        for (const ex of rule.file.negatives) {
          expect(rule.matches(normalize(ex.text)), ex.text).toBe(false);
        }
      });
    });
  }
});

describe('validateRulePack', () => {
  const base = () => JSON.parse(JSON.stringify(pack)) as RulePack;

  it('accepts the shipped pack', () => {
    expect(validateRulePack(pack)).toEqual([]);
  });

  it('rejects duplicate rule ids', () => {
    const p = base();
    p.rules.push(JSON.parse(JSON.stringify(p.rules[0])));
    expect(validateRulePack(p).some((e) => e.message.includes('duplicate'))).toBe(true);
  });

  it('rejects a regex that does not compile', () => {
    const p = base();
    p.rules[3]!.pattern = { type: 'regex', source: '(unclosed' };
    expect(validateRulePack(p).some((e) => e.message.startsWith('invalid regex'))).toBe(true);
  });

  it('rejects a nested quantifier (ReDoS tripwire)', () => {
    const p = base();
    p.rules[3]!.pattern = { type: 'regex', source: '(a+)+b' };
    expect(validateRulePack(p).some((e) => e.message.includes('nested quantifier'))).toBe(true);
  });

  it('rejects unknown levels and severities', () => {
    const p = base() as unknown as { rules: Array<Record<string, unknown>> };
    p.rules[0]!['levels'] = ['admin'];
    p.rules[0]!['severity'] = 'ban';
    const errors = validateRulePack(p);
    expect(errors.map((e) => e.path)).toEqual(
      expect.arrayContaining(['rules[0].levels', 'rules[0].severity']),
    );
  });

  it('rejects a rule without positive examples', () => {
    const p = base();
    p.rules[0]!.positives = [];
    expect(validateRulePack(p).some((e) => e.path.endsWith('positives'))).toBe(true);
  });

  it('rejects an example level that the rule does not use', () => {
    const p = base();
    p.rules[0]!.positives = [{ text: 'x', level: 'trusted' }];
    expect(validateRulePack(p).some((e) => e.message.includes('example level'))).toBe(true);
  });

  it('loadRulePack throws and lists every error at once', () => {
    const p = base();
    p.rules[0]!.severity = 'ban' as never;
    p.rules[1]!.id = 'BAD ID';
    expect(() => loadRulePack(p)).toThrowError(/severity[\s\S]*rule id/);
  });
});
