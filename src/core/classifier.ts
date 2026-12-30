// Small local classifier (PROMPT.md 4.1, layer 6): binary Naive Bayes over word unigrams and
// bigrams of the normalised text. Trained only from the admins' decisions, never shipped with
// spam examples, and it stays silent until both classes have enough examples (MIN_DOCS).
// It can only add a grey-zone match; it never gives a clear verdict on its own.

import { createHash } from 'node:crypto';
import { normalize } from './normalize.js';

export type Label = 'spam' | 'ham';

interface ClassState {
  docs: number;
  /** How many documents of this class contain the feature. */
  features: Record<string, number>;
}

export interface ClassifierState {
  spam: ClassState;
  ham: ClassState;
}

/** Both classes need at least this many learned messages before the classifier speaks. */
export const MIN_DOCS = 20;
/**
 * Log-odds needed for a grey-zone match. Chosen on 5-fold cross-validation of the tuning corpus
 * (threshold 4: ~21% recall, ~6% false positives; threshold 8 caught nothing at that data size).
 * Only ever a grey-zone match, so a false positive costs a mute and a review, never a ban.
 */
export const LOG_ODDS_THRESHOLD = 4;
/** Feature table cap per class; the least frequent features are dropped when it grows past this. */
export const MAX_FEATURES = 20_000;

const MIN_WORD = 2;
const MAX_WORD = 40;

/** Unique unigrams and bigrams of the normalised text. Unique per message: short texts stay stable. */
export function features(text: string): string[] {
  const words = normalize(text)
    .text.split(/[^\p{L}\p{N}]+/u)
    .filter((w) => w.length >= MIN_WORD && w.length <= MAX_WORD);
  const out = new Set<string>(words);
  for (let i = 0; i + 1 < words.length; i++) out.add(`${words[i]} ${words[i + 1]}`);
  return [...out];
}

/**
 * What the model stores: a short hash of each feature, never the word itself. A rare word such
 * as a phone number then cannot be read back out of the stored model. 12 base64 characters
 * (72 bits) make collisions negligible at this size.
 */
export function featureKey(feature: string): string {
  return createHash('sha256').update(feature).digest('base64url').slice(0, 12);
}

function emptyClass(): ClassState {
  return { docs: 0, features: {} };
}

export function emptyState(): ClassifierState {
  return { spam: emptyClass(), ham: emptyClass() };
}

export class NaiveBayes {
  private state: ClassifierState;

  constructor(state: ClassifierState = emptyState()) {
    this.state = state;
  }

  /** Learn one message. Only feature counts are kept, never the text itself. */
  learn(text: string, label: Label): void {
    const cls = this.state[label];
    cls.docs += 1;
    for (const f of features(text)) {
      const k = featureKey(f);
      cls.features[k] = (cls.features[k] ?? 0) + 1;
    }
    this.prune(cls);
  }

  private prune(cls: ClassState): void {
    const keys = Object.keys(cls.features);
    if (keys.length <= MAX_FEATURES) return;
    keys.sort((a, b) => (cls.features[b] ?? 0) - (cls.features[a] ?? 0));
    for (const k of keys.slice(MAX_FEATURES)) delete cls.features[k];
  }

  /** True once both classes have enough examples. Before that the classifier must stay silent. */
  ready(minDocs = MIN_DOCS): boolean {
    return this.state.spam.docs >= minDocs && this.state.ham.docs >= minDocs;
  }

  /** Log-odds of spam against ham. Positive means spam. */
  logOdds(text: string): number {
    const { spam, ham } = this.state;
    let total = Math.log((spam.docs + 1) / (ham.docs + 1));
    for (const f of features(text)) {
      const k = featureKey(f);
      const ps = ((spam.features[k] ?? 0) + 1) / (spam.docs + 2);
      const ph = ((ham.features[k] ?? 0) + 1) / (ham.docs + 2);
      total += Math.log(ps) - Math.log(ph);
    }
    return total;
  }

  /** The grey-zone decision: true only when ready and the evidence is above the threshold. */
  isSpam(text: string): boolean {
    return this.ready() && this.logOdds(text) >= LOG_ODDS_THRESHOLD;
  }

  toJSON(): string {
    return JSON.stringify(this.state);
  }

  /** Reads a stored model. Anything that does not have the expected shape gives an empty model. */
  static fromJSON(raw: string | undefined): NaiveBayes {
    if (!raw) return new NaiveBayes();
    try {
      const s = JSON.parse(raw) as Partial<ClassifierState>;
      const ok = (c: unknown): c is ClassState =>
        typeof c === 'object' && c !== null && typeof (c as ClassState).docs === 'number' && typeof (c as ClassState).features === 'object';
      if (ok(s.spam) && ok(s.ham)) return new NaiveBayes({ spam: s.spam, ham: s.ham });
    } catch {
      // fall through: a broken model is treated as empty, and the classifier stays silent.
    }
    return new NaiveBayes();
  }

  counts(): { spam: number; ham: number } {
    return { spam: this.state.spam.docs, ham: this.state.ham.docs };
  }
}
