// Turns a message into a verdict with an explanation (PROMPT.md 4.1 and 4.2).
// Pure: the caller (the bot) decides how to carry it out.

import { type CompiledRule, type Level, type Severity } from './rules.js';
import { normalize } from './normalize.js';

export type Action =
  | 'none'
  /** New member + clear spam: delete and ban (invariant 3 applies to old members, not here). */
  | 'delete_ban'
  /** New member + grey zone: short mute and send to admins. */
  | 'mute_review'
  /** Member + clear rule break: delete and explain. Repeats are handled by the bot. */
  | 'delete_explain'
  /** Only send to admins. Used for grey zone of members and for trusted users. */
  | 'review';

export interface MessageInput {
  text: string;
  level: Level;
  /** Admins, owner, anonymous admins, linked-channel posts, allowlisted users (invariant 2). */
  exempt?: boolean;
}

/** The local classifier (core/classifier.ts). Only consulted when no rule matched. */
export interface Scorer {
  isSpam(text: string): boolean;
  logOdds(text: string): number;
}

export interface EvaluateOptions {
  /** Domains whose links are never a reason to act (e.g. github.com). Suffix match. */
  allowDomains?: string[];
  classifier?: Scorer;
}

/** Id of the classifier's match, so explanations and the journal can say where it came from. */
export const CLASSIFIER_RULE_ID = 'classifier';

export interface Match {
  ruleId: string;
  title: string;
  severity: CompiledRule['severity'];
}

export interface Verdict {
  action: Action;
  matches: Match[];
  mixedScript: boolean;
  explanation: string;
  /** Set when evaluation failed; the verdict is then 'none' (fail-open, invariant 1). */
  error?: string;
}

const URL_RE = /(?:https?:\/\/|www\.|t\.me\/)[^\s<>"']+/giu;

function hostOf(url: string): string {
  const withScheme = /^[a-z]+:\/\//i.test(url) ? url : `http://${url}`;
  try {
    return new URL(withScheme).hostname.toLowerCase();
  } catch {
    return '';
  }
}

function isAllowed(host: string, allow: string[]): boolean {
  return allow.some((d) => {
    const dom = d.toLowerCase();
    return host === dom || host.endsWith(`.${dom}`);
  });
}

/** Removes links that point at allowlisted domains, so they cannot trigger rules. */
export function stripAllowedLinks(text: string, allow: string[]): string {
  if (allow.length === 0) return text;
  return text.replace(URL_RE, (url) => (isAllowed(hostOf(url), allow) ? ' ' : url));
}

/** Policy table from PROMPT.md 4.2 ("Scara implicită"). */
export function decide(matches: Match[], level: Level): Action {
  if (matches.length === 0) return 'none';
  const hasClear = matches.some((m) => m.severity === 'clear');
  switch (level) {
    case 'new':
      return hasClear ? 'delete_ban' : 'mute_review';
    case 'member':
      return hasClear ? 'delete_explain' : 'review';
    case 'trusted':
      return 'review';
  }
}

export function evaluate(
  input: MessageInput,
  rules: CompiledRule[],
  opts: EvaluateOptions = {},
): Verdict {
  if (input.exempt) {
    return { action: 'none', matches: [], mixedScript: false, explanation: 'exempt' };
  }
  try {
    const cleaned = stripAllowedLinks(input.text, opts.allowDomains ?? []);
    const forms = normalize(cleaned);
    const matches: Match[] = [];
    // Trusted users are checked with the member rules; their action is only ever "review".
    const ruleLevel: Level = input.level === 'trusted' ? 'member' : input.level;
    for (const rule of rules) {
      if (rule.where === 'name' || !rule.levels.includes(ruleLevel)) continue;
      if (rule.matches(forms)) {
        matches.push({ ruleId: rule.id, title: rule.title, severity: rule.severity });
      }
    }
    // Grey zone only: the classifier never adds a clear match, so it can never ban on its own.
    let score: number | undefined;
    if (matches.length === 0 && opts.classifier && opts.classifier.isSpam(cleaned)) {
      score = opts.classifier.logOdds(cleaned);
      matches.push({ ruleId: CLASSIFIER_RULE_ID, title: 'statistical classifier', severity: 'gray' });
    }
    const action = decide(matches, input.level);
    const explanation =
      matches.length === 0
        ? 'no rule matched'
        : `${input.level}: ${matches
            .map((m) => (m.ruleId === CLASSIFIER_RULE_ID ? `classifier (gray, log-odds ${(score ?? 0).toFixed(1)})` : `${m.ruleId} (${m.severity})`))
            .join(', ')} -> ${action}`;
    return { action, matches, mixedScript: forms.mixedScript, explanation };
  } catch (e) {
    // Fail-open: an internal error never deletes or bans anyone.
    return {
      action: 'none',
      matches: [],
      mixedScript: false,
      explanation: 'internal error, fail-open',
      error: (e as Error).message,
    };
  }
}

// ---- spam in a person's name (checked when they join, and when a newcomer writes) ----

export interface NameVerdict {
  severity: Severity;
  ruleIds: string[];
  /** The parts of the name that matched. */
  matched: string[];
}

/**
 * Checks each part of a name (the shown name, the username) on its own, so that words from two parts
 * never add up to a phrase. Returns null when nothing matched. An internal error is "nothing" (fail-open).
 */
export function evaluateName(parts: readonly string[], rules: readonly CompiledRule[]): NameVerdict | null {
  try {
    const forms = parts.filter((p) => p.trim() !== '').map((p) => ({ part: p, form: normalize(p) }));
    const hits = rules.filter((r) => r.where !== 'text' && r.levels.includes('new') && forms.some((f) => r.matches(f.form)));
    if (hits.length === 0) return null;
    return { severity: hits.some((r) => r.severity === 'clear') ? 'clear' : 'gray', ruleIds: hits.map((r) => r.id), matched: forms.filter((f) => hits.some((r) => r.matches(f.form))).map((f) => f.part) };
  } catch {
    return null;
  }
}
