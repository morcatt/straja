import { describe, expect, it } from 'vitest';
import { NaiveBayes, MIN_DOCS, features, featureKey } from '../src/core/classifier.js';
import { evaluate, CLASSIFIER_RULE_ID } from '../src/core/verdict.js';
import { compileRule } from '../src/core/rules.js';

// Synthetic training texts with clearly different vocabulary. The point is the mechanics,
// not the accuracy: accuracy is measured separately (docs/PROGRESS.md, stage 5).
const SPAM_WORDS = ['заработок', 'инвестиции', 'доход', 'пишите', 'лс', 'бонус', 'ставки', 'кошелек'];
const HAM_WORDS = ['драйвер', 'диск', 'сервер', 'обновил', 'логи', 'раздел', 'бэкап', 'папка'];

function sample(words: string[], n: number, seed: number): string[] {
  return Array.from({ length: n }, (_, i) => {
    const a = words[(i + seed) % words.length]!;
    const b = words[(i * 3 + seed + 1) % words.length]!;
    const c = words[(i * 5 + seed + 2) % words.length]!;
    return `${a} ${b} сегодня ${c} ${i}`;
  });
}

function trained(n = MIN_DOCS): NaiveBayes {
  const m = new NaiveBayes();
  for (const t of sample(SPAM_WORDS, n, 0)) m.learn(t, 'spam');
  for (const t of sample(HAM_WORDS, n, 0)) m.learn(t, 'ham');
  return m;
}

describe('features', () => {
  it('gives unigrams and bigrams of the normalised text, each once', () => {
    const f = features('Кошелек бонус Кошелек');
    expect(f).toContain('кошелек');
    expect(f).toContain('кошелек бонус');
    expect(f.filter((x) => x === 'кошелек')).toHaveLength(1);
  });

  it('joins letters split by separators, so spaced words still count as one word', () => {
    expect(features('а б в')).toEqual(['абв']);
  });
});

describe('NaiveBayes', () => {
  it('stays silent until both classes have enough examples', () => {
    const m = new NaiveBayes();
    for (const t of sample(SPAM_WORDS, MIN_DOCS - 1, 0)) m.learn(t, 'spam');
    for (const t of sample(HAM_WORDS, MIN_DOCS, 0)) m.learn(t, 'ham');
    expect(m.ready()).toBe(false);
    expect(m.isSpam('заработок инвестиции доход')).toBe(false);
  });

  it('separates the two kinds of text once trained', () => {
    const m = trained();
    expect(m.ready()).toBe(true);
    expect(m.isSpam('доход бонус ставки заработок сегодня')).toBe(true);
    expect(m.isSpam('драйвер обновил диск сегодня сервер')).toBe(false);
    expect(m.logOdds('доход бонус ставки')).toBeGreaterThan(m.logOdds('драйвер диск сервер'));
  });

  it('round-trips through its stored form and keeps the counts', () => {
    const m = trained();
    const back = NaiveBayes.fromJSON(m.toJSON());
    expect(back.counts()).toEqual({ spam: MIN_DOCS, ham: MIN_DOCS });
    expect(back.logOdds('доход бонус')).toBeCloseTo(m.logOdds('доход бонус'), 10);
  });

  it('stores hashed feature keys: no word of the message can be read back from the model', () => {
    const secret = 'мой личный номер 79990001122 не для чужих глаз';
    const m = new NaiveBayes();
    m.learn(secret, 'spam');
    const stored = m.toJSON();
    expect(stored).not.toContain(secret);
    expect(stored).not.toContain('79990001122');
    expect(stored).not.toContain('личный');
    expect(stored).toContain(featureKey('79990001122'));
  });

  it('a broken stored model is treated as empty, not as trained', () => {
    expect(NaiveBayes.fromJSON('{not json').ready()).toBe(false);
    expect(NaiveBayes.fromJSON('{"spam":{"docs":"x"}}').ready()).toBe(false);
    expect(NaiveBayes.fromJSON(undefined).ready()).toBe(false);
  });
});

describe('the classifier in the verdict (grey zone only)', () => {
  const rules = [
    compileRule({
      id: 'clear_rule',
      title: 'clear rule',
      severity: 'clear',
      levels: ['new', 'member'],
      pattern: { type: 'words', words: ['секретныйтриггер'] },
      positives: [{ text: 'секретныйтриггер' }],
      negatives: [{ text: 'обычный текст' }],
    }),
  ];

  it('never acts while untrained', () => {
    const v = evaluate({ text: 'доход бонус ставки', level: 'new' }, [], { classifier: new NaiveBayes() });
    expect(v.action).toBe('none');
  });

  it('a new member gets mute and review, never a ban, from the classifier alone', () => {
    const v = evaluate({ text: 'доход бонус ставки заработок', level: 'new' }, [], { classifier: trained() });
    expect(v.matches.map((m) => m.ruleId)).toEqual([CLASSIFIER_RULE_ID]);
    expect(v.matches[0]!.severity).toBe('gray');
    expect(v.action).toBe('mute_review');
    expect(v.explanation).toContain('classifier');
  });

  it('a member gets review only, never a delete or a ban, from the classifier alone', () => {
    const v = evaluate({ text: 'доход бонус ставки заработок', level: 'member' }, [], { classifier: trained() });
    expect(v.action).toBe('review');
  });

  it('is not consulted when a rule already matched', () => {
    const v = evaluate({ text: 'секретныйтриггер доход бонус', level: 'new' }, rules, { classifier: trained() });
    expect(v.matches.map((m) => m.ruleId)).toEqual(['clear_rule']);
    expect(v.action).toBe('delete_ban');
  });

  it('a normal message is not flagged by a trained classifier', () => {
    const v = evaluate({ text: 'драйвер обновил диск сегодня сервер', level: 'member' }, [], { classifier: trained() });
    expect(v.action).toBe('none');
  });
});
