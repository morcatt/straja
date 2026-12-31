import { describe, expect, it } from 'vitest';
import { normalize } from '../src/core/normalize.js';

describe('normalize', () => {
  it('lowercases and applies NFKC (fullwidth letters)', () => {
    expect(normalize('ＶＰＮ').text).toBe('vpn');
  });

  it('removes zero-width and bidi characters', () => {
    expect(normalize('v\u200Bp\u200Dn\u202E').text).toBe('vpn');
  });

  it('removes combining marks, so "ё" and "е" compare equal', () => {
    expect(normalize('ёлка').text).toBe(normalize('елка').text);
  });

  it('joins letters split by separators (V.P.N, в п н, v_p_n)', () => {
    expect(normalize('V.P.N').text).toBe('vpn');
    expect(normalize('в п н').text).toBe('впн');
    expect(normalize('v_p_n').text).toBe('vpn');
  });

  it('does not join ordinary words', () => {
    expect(normalize('я в лс').text).toBe('я в лс');
    expect(normalize('a big cat').text).toBe('a big cat');
  });

  it('also keeps a form with stretched letters cut to one', () => {
    expect(normalize('казинооо').squeezed).toBe('казино');
    expect(normalize('касса').squeezed).toBe('касса');
  });

  it('collapses runs of 3+ identical letters to two', () => {
    expect(normalize('vpnnnnn').text).toBe('vpnn');
  });

  it('maps Cyrillic and Greek lookalikes to Latin in the skeleton only', () => {
    const n = normalize('рrоxу'); // р, о, у are Cyrillic
    expect(n.skeleton).toBe('proxy');
    expect(n.text).toBe('рrоxу');
  });

  it('maps leet digits in the skeleton only', () => {
    expect(normalize('v9n').skeleton).toBe('v9n');
    expect(normalize('c4sin0').skeleton).toBe('casino');
  });

  it('builds a spaced word view with punctuation removed', () => {
    expect(normalize('Пишите в ЛС, пожалуйста!').spaced).toBe('пишите в лс пожалуйста');
  });

  it('flags a word that mixes Latin and Cyrillic letters', () => {
    expect(normalize('Вpн продам').mixedScript).toBe(true);
    expect(normalize('VPN через WireGuard').mixedScript).toBe(false);
    expect(normalize('обычный текст').mixedScript).toBe(false);
  });

  it('is stable: normalising twice changes nothing', () => {
    const samples = ['V.P.N ЦЕНА 300р!!!', 'ааааа bbbb', 'c4sin0 ｖｐｎ', '  пробелы   и\tтабы '];
    for (const s of samples) {
      const once = normalize(s).text;
      expect(normalize(once).text).toBe(once);
    }
  });

  it('never throws on empty or odd input', () => {
    expect(normalize('').text).toBe('');
    expect(() => normalize('\uD800')).not.toThrow();
  });
});
