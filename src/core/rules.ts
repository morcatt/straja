// Rules are data, not code (PROMPT.md 4.3). This file validates a rule file
// and compiles it into matchers. Rules never run arbitrary code.

import { type NormalizedText, normalize } from './normalize.js';

export const LEVELS = ['new', 'member', 'trusted'] as const;
export type Level = (typeof LEVELS)[number];

export const SEVERITIES = ['clear', 'gray'] as const;
export type Severity = (typeof SEVERITIES)[number];

export type Pattern =
  | { type: 'words'; words: string[] }
  | { type: 'regex'; source: string; flags?: string }
  | { type: 'all_of'; patterns: Pattern[] };

export interface RuleExample {
  text: string;
  /** Optional level to evaluate the example at; defaults to the rule's first level. */
  level?: Level;
}

export interface RuleFile {
  id: string;
  title: string;
  severity: Severity;
  levels: Level[];
  /** What the rule looks at: messages, people's names, or both (when absent). */
  where?: 'text' | 'name';
  pattern: Pattern;
  /** Messages that this rule MUST catch (checked by CI). */
  positives: RuleExample[];
  /** Messages that this rule must NOT catch (checked by CI). */
  negatives: RuleExample[];
}

export interface RulePack {
  id: string;
  title: string;
  language: string;
  rules: RuleFile[];
}

export interface ValidationError {
  path: string;
  message: string;
}

const ID_RE = /^[a-z][a-z0-9_]{1,63}$/;
const MAX_REGEX_SOURCE = 300;
const MAX_WORDS = 200;
// Crude guard against catastrophic backtracking: a quantified group that
// itself contains a quantifier, e.g. "(a+)+" or "(.*)*". Rule packs are
// reviewed by hand, so this is a tripwire, not a proof.
const NESTED_QUANTIFIER = /\((?:[^()\\]|\\.)*[+*](?:[^()\\]|\\.)*\)[+*{]/;

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validatePattern(p: unknown, path: string, out: ValidationError[]): void {
  if (!isObject(p)) {
    out.push({ path, message: 'pattern must be an object' });
    return;
  }
  switch (p['type']) {
    case 'words': {
      const words = p['words'];
      if (!Array.isArray(words) || words.length === 0) {
        out.push({ path: `${path}.words`, message: 'words must be a non-empty array' });
        return;
      }
      if (words.length > MAX_WORDS) {
        out.push({ path: `${path}.words`, message: `at most ${MAX_WORDS} words` });
      }
      words.forEach((w, i) => {
        if (typeof w !== 'string' || w.trim() === '') {
          out.push({ path: `${path}.words[${i}]`, message: 'word must be a non-empty string' });
        }
      });
      return;
    }
    case 'regex': {
      const source = p['source'];
      if (typeof source !== 'string' || source.length === 0) {
        out.push({ path: `${path}.source`, message: 'regex source must be a non-empty string' });
        return;
      }
      if (source.length > MAX_REGEX_SOURCE) {
        out.push({ path: `${path}.source`, message: `regex longer than ${MAX_REGEX_SOURCE} chars` });
      }
      if (NESTED_QUANTIFIER.test(source)) {
        out.push({ path: `${path}.source`, message: 'nested quantifier (possible ReDoS)' });
      }
      const flags = p['flags'] ?? '';
      if (typeof flags !== 'string' || !/^[iu]*$/.test(flags)) {
        out.push({ path: `${path}.flags`, message: 'only "i" and "u" flags are allowed' });
        return;
      }
      try {
        new RegExp(source, `${flags.includes('u') ? '' : 'u'}${flags}`);
      } catch (e) {
        out.push({ path: `${path}.source`, message: `invalid regex: ${(e as Error).message}` });
      }
      return;
    }
    case 'all_of': {
      const list = p['patterns'];
      if (!Array.isArray(list) || list.length < 2) {
        out.push({ path: `${path}.patterns`, message: 'all_of needs at least two patterns' });
        return;
      }
      list.forEach((sub, i) => validatePattern(sub, `${path}.patterns[${i}]`, out));
      return;
    }
    default:
      out.push({ path: `${path}.type`, message: 'type must be words, regex or all_of' });
  }
}

function validateExamples(
  list: unknown,
  path: string,
  out: ValidationError[],
  levels: Level[],
): void {
  if (!Array.isArray(list)) {
    out.push({ path, message: 'must be an array' });
    return;
  }
  list.forEach((ex, i) => {
    if (!isObject(ex) || typeof ex['text'] !== 'string' || ex['text'].length === 0) {
      out.push({ path: `${path}[${i}]`, message: 'example needs a non-empty text' });
      return;
    }
    if (ex['level'] !== undefined && !levels.includes(ex['level'] as Level)) {
      out.push({ path: `${path}[${i}].level`, message: 'example level must be one of the rule levels' });
    }
  });
}

export function validateRulePack(pack: unknown): ValidationError[] {
  const out: ValidationError[] = [];
  if (!isObject(pack)) return [{ path: '', message: 'pack must be an object' }];
  if (typeof pack['id'] !== 'string' || !ID_RE.test(pack['id'])) {
    out.push({ path: 'id', message: 'pack id must be lowercase letters, digits, underscores' });
  }
  if (typeof pack['title'] !== 'string') out.push({ path: 'title', message: 'title is required' });
  if (typeof pack['language'] !== 'string') out.push({ path: 'language', message: 'language is required' });
  if (!Array.isArray(pack['rules']) || pack['rules'].length === 0) {
    out.push({ path: 'rules', message: 'rules must be a non-empty array' });
    return out;
  }
  const seen = new Set<string>();
  pack['rules'].forEach((r, i) => {
    const path = `rules[${i}]`;
    if (!isObject(r)) {
      out.push({ path, message: 'rule must be an object' });
      return;
    }
    if (typeof r['id'] !== 'string' || !ID_RE.test(r['id'])) {
      out.push({ path: `${path}.id`, message: 'rule id must be lowercase letters, digits, underscores' });
    } else if (seen.has(r['id'])) {
      out.push({ path: `${path}.id`, message: `duplicate rule id ${r['id']}` });
    } else {
      seen.add(r['id']);
    }
    if (typeof r['title'] !== 'string' || r['title'].trim() === '') {
      out.push({ path: `${path}.title`, message: 'title is required' });
    }
    if (!SEVERITIES.includes(r['severity'] as Severity)) {
      out.push({ path: `${path}.severity`, message: 'severity must be clear or gray' });
    }
    const levels = r['levels'];
    if (!Array.isArray(levels) || levels.length === 0 || !levels.every((l) => LEVELS.includes(l))) {
      out.push({ path: `${path}.levels`, message: 'levels must be a non-empty list of new, member, trusted' });
    }
    if (r['where'] !== undefined && r['where'] !== 'text' && r['where'] !== 'name') {
      out.push({ path: `${path}.where`, message: 'where must be text or name (or absent for both)' });
    }
    validatePattern(r['pattern'], `${path}.pattern`, out);
    const lv = Array.isArray(levels) ? (levels.filter((l) => LEVELS.includes(l)) as Level[]) : [];
    validateExamples(r['positives'], `${path}.positives`, out, lv);
    validateExamples(r['negatives'], `${path}.negatives`, out, lv);
    if (Array.isArray(r['positives']) && r['positives'].length === 0) {
      out.push({ path: `${path}.positives`, message: 'at least one positive example is required' });
    }
    if (Array.isArray(r['negatives']) && r['negatives'].length === 0) {
      out.push({ path: `${path}.negatives`, message: 'at least one negative example is required' });
    }
  });
  return out;
}

// ---- compiled matchers -------------------------------------------------------

type Matcher = (forms: NormalizedText) => boolean;

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

// An abbreviation without vowels, such as "vpn" or "впн". No ordinary word is one of these with a letter
// doubled, so "vpnn" and "ввпн" can safely count as the same word. "бал" and "балл" are different words.
const ABBREVIATION = /^[bcdfghjklmnpqrstvwxzбвгджзйклмнпрстфхцчшщ]{3,}$/u;
const wordPattern = (w: string): string => (ABBREVIATION.test(w) ? [...w].map((c) => `${c}+`).join('') : escapeRe(w));

function compileWords(words: string[]): Matcher {
  // Words match whole tokens on the spaced form. Lookalike letters are handled by the skeleton: the word is
  // turned into its own skeleton too, or a Cyrillic word would never match there ("п0рн0" for "порно").
  const forms = words.map((w) => normalize(w));
  const tokens = (alts: string[]): RegExp =>
    new RegExp(`(?<![\\p{L}\\p{N}])(?:${[...new Set(alts)].filter((w) => w.length > 0).map(wordPattern).join('|')})(?![\\p{L}\\p{N}])`, 'u');
  const plain = tokens(forms.map((w) => w.spaced));
  const skeleton = tokens(forms.flatMap((w) => [w.spaced, w.skeletonSpaced]));
  return (f) => plain.test(f.spaced) || skeleton.test(f.skeletonSpaced) || plain.test(f.squeezed) || skeleton.test(f.skeletonSqueezed);
}

function compileRegex(source: string, flags = ''): Matcher {
  const re = new RegExp(source, flags.includes('u') ? flags : `${flags}u`);
  // Regex rules see the raw lowercased text (so "www." and punctuation survive)
  // and the collapsed text (so "vpnnnn" is still caught).
  return (f) => re.test(f.raw) || re.test(f.text) || re.test(f.skeleton);
}

function compilePattern(p: Pattern): Matcher {
  switch (p.type) {
    case 'words':
      return compileWords(p.words);
    case 'regex':
      return compileRegex(p.source, p.flags);
    case 'all_of': {
      const subs = p.patterns.map(compilePattern);
      return (f) => subs.every((m) => m(f));
    }
  }
}

export interface CompiledRule {
  id: string;
  title: string;
  severity: Severity;
  levels: Level[];
  where?: 'text' | 'name';
  matches: Matcher;
  file: RuleFile;
}

export function compileRule(rule: RuleFile): CompiledRule {
  return {
    id: rule.id,
    title: rule.title,
    severity: rule.severity,
    levels: rule.levels,
    where: rule.where,
    matches: compilePattern(rule.pattern),
    file: rule,
  };
}

/** Validates and compiles a pack. Throws with every error listed, so CI shows all of them. */
export function loadRulePack(pack: unknown): { id: string; rules: CompiledRule[] } {
  const errors = validateRulePack(pack);
  if (errors.length > 0) {
    throw new Error(
      'invalid rule pack:\n' + errors.map((e) => `  ${e.path}: ${e.message}`).join('\n'),
    );
  }
  const p = pack as RulePack;
  return { id: p.id, rules: p.rules.map(compileRule) };
}
