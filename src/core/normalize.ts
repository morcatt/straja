// Normalisation before any rule runs (PROMPT.md 4.1, layer 2).
// Pure function: no I/O, no Telegram types.

export interface NormalizedText {
  /** Lowercased, NFKC, no invisible characters. Keeps "www" and punctuation intact (for regex rules). */
  raw: string;
  /** Lowercased, NFKC, no invisible or combining marks, split letters joined. */
  text: string;
  /** `text` with lookalike Cyrillic/Greek letters and leet digits mapped to Latin. */
  skeleton: string;
  /** Word-level view of `text`: punctuation turned into single spaces. */
  spaced: string;
  /** Word-level view of `skeleton`. */
  skeletonSpaced: string;
  /** `spaced` and `skeletonSpaced` with stretched letters cut to one ("казинооо" -> "казино"). Same as those when nothing is stretched. */
  squeezed: string;
  skeletonSqueezed: string;
  /** True when one word mixes Latin and Cyrillic letters (a signal in itself). */
  mixedScript: boolean;
}

// Zero-width, bidi and other invisible characters.
const INVISIBLE =
  /[\u00AD\u034F\u061C\u115F\u1160\u17B4\u17B5\u180B-\u180F\u200B-\u200F\u202A-\u202E\u2060-\u206F\u3164\uFE00-\uFE0F\uFEFF\uFFA0]/gu;

// Lookalike letters that people use to dodge filters. Only letters that are
// visually almost identical; common Cyrillic letters without a clear Latin twin
// (в, н, т, м) are left out on purpose, to avoid turning Russian words into noise.
const LOOKALIKE: Record<string, string> = {
  а: 'a', с: 'c', е: 'e', о: 'o', р: 'p', х: 'x', у: 'y', к: 'k',
  і: 'i', ї: 'i', ј: 'j', ѕ: 's', һ: 'h',
  α: 'a', ο: 'o', ρ: 'p', ι: 'i',
};

const LEET: Record<string, string> = { '0': 'o', '3': 'e', '4': 'a', '@': 'a', $: 's' };

const SEPARATOR = '[\\s._\\-*/\\\\|·]+';
// Three or more single letters split by separators, such as "v.p.n" or "в п н".
// Two single letters ("я в") are ordinary Russian words and are left alone.
const SPLIT_LETTERS = new RegExp(
  `(?<![\\p{L}\\p{N}])(\\p{L})((?:${SEPARATOR}\\p{L}(?![\\p{L}\\p{N}])){2,})`,
  'gu',
);
const SEPARATOR_ONLY = new RegExp(SEPARATOR, 'gu');
const REPEATED_LETTER = /(\p{L})\1{2,}/gu;
// "й" is decomposed by NFD into "и" + breve; keep it as a placeholder while stripping marks.
const J_PLACEHOLDER = '\uE000';

function lowerNfkc(input: string): string {
  return input.normalize('NFKC').replace(INVISIBLE, '').toLowerCase();
}

/** `keep`: what a run of three or more identical letters becomes. Two keeps "касса" readable, one finds "казинооо". */
function base(lower: string, keep: '$1$1' | '$1' = '$1$1'): string {
  let s = lower.replace(/й/g, J_PLACEHOLDER);
  s = s.normalize('NFD').replace(/\p{M}/gu, '').normalize('NFC');
  s = s.split(J_PLACEHOLDER).join('й');
  // "оооооо" -> "оо": long runs are used to dodge filters and carry no meaning.
  s = s.replace(REPEATED_LETTER, keep);
  // "v.p.n" -> "vpn", "в п н" -> "впн".
  s = s.replace(SPLIT_LETTERS, (m) => m.replace(SEPARATOR_ONLY, ''));
  return s;
}

function toSkeleton(s: string): string {
  let out = '';
  for (const ch of s) {
    out += LOOKALIKE[ch] ?? LEET[ch] ?? ch;
  }
  return out;
}

function toSpaced(s: string): string {
  return s.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

function hasMixedScriptWord(s: string): boolean {
  for (const word of s.split(/[^\p{L}\p{N}]+/u)) {
    if (word.length === 0) continue;
    if (/\p{Script=Latin}/u.test(word) && /\p{Script=Cyrillic}/u.test(word)) {
      return true;
    }
  }
  return false;
}

export function normalize(input: string): NormalizedText {
  const lower = lowerNfkc(input);
  const text = base(lower);
  const skeleton = toSkeleton(text);
  const single = base(lower, '$1');
  return {
    raw: lower,
    text,
    skeleton,
    spaced: toSpaced(text),
    skeletonSpaced: toSpaced(skeleton),
    squeezed: toSpaced(single),
    skeletonSqueezed: toSpaced(toSkeleton(single)),
    mixedScript: hasMixedScriptWord(text),
  };
}
