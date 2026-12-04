/**
 * Finds the closest valid Madden 26 asset name (ITAN / GENR) for an asset that only exists in Madden 27.
 *
 * Scoring is an IDF-weighted token overlap: names are split on underscores, camelCase and digit
 * boundaries; tokens that are rare within the candidate slot (brand / model / colour) weigh more
 * than tokens every option shares ("gear", "hand", "glove"). Partial (prefix) token matches earn
 * partial credit (e.g. "highest" vs "high"). "None"-style sources map to the slot's None option,
 * and weak matches fall back to the slot's None/Standard option or its most common asset.
 */

export function tokenize(name: string): string[] {
  const out: string[] = [];
  for (const part of name.split(/[^A-Za-z0-9]+/)) {
    if (!part) continue;
    const m = part.match(/[A-Z]+(?![a-z])|[A-Z]?[a-z]+|\d+/g);
    if (m) for (const t of m) out.push(t.toLowerCase());
  }
  return out;
}

const NONE_TOKENS = new Set(['none', 'off', 'nothing']);
const STANDARD_TOKENS = new Set(['standard', 'regular', 'default', 'normal', 'basic']);

export interface AssetMatch {
  value: string | null;
  score: number;
  reason: 'exact' | 'case-insensitive' | 'none-option' | 'similar' | 'fallback-none' | 'fallback-standard' | 'fallback-mode' | 'drop';
}

interface Candidate {
  name: string;
  tokens: string[];
  freq: number;
  isNone: boolean;
  isStandard: boolean;
}

export class AssetMatcher {
  private readonly candidates: Candidate[];
  private readonly byLower = new Map<string, string>();
  private readonly idf = new Map<string, number>();
  private readonly cache = new Map<string, AssetMatch>();
  readonly threshold: number;

  constructor(options: Map<string, number> | Iterable<string>, threshold = 0.2) {
    const freq = options instanceof Map ? options : new Map([...options].map((o) => [o, 1] as [string, number]));
    this.threshold = threshold;
    this.candidates = [];
    const df = new Map<string, number>();
    for (const [name, f] of freq) {
      if (!name) continue;
      const tokens = tokenize(name);
      const uniq = new Set(tokens);
      for (const t of uniq) df.set(t, (df.get(t) ?? 0) + 1);
      this.candidates.push({
        name,
        tokens: [...uniq],
        freq: f,
        isNone: tokens.some((t) => NONE_TOKENS.has(t)),
        isStandard: tokens.some((t) => STANDARD_TOKENS.has(t)),
      });
      this.byLower.set(name.toLowerCase(), name);
    }
    const n = this.candidates.length;
    for (const [t, d] of df) this.idf.set(t, Math.log((n + 1) / d) + 0.05);
  }

  get size(): number {
    return this.candidates.length;
  }

  has(name: string): boolean {
    return this.byLower.get(name.toLowerCase()) === name;
  }

  private weight(t: string): number {
    // Tokens never seen among candidates are informative on the source side.
    return this.idf.get(t) ?? Math.log(this.candidates.length + 1) + 0.05;
  }

  private similarity(src: string[], cand: Candidate): number {
    if (src.length === 0 || cand.tokens.length === 0) return 0;
    let shared = 0;
    let srcTotal = 0;
    for (const t of src) {
      const w = this.weight(t);
      srcTotal += w;
      let best = 0;
      for (const c of cand.tokens) {
        if (c === t) {
          best = w;
          break;
        }
        if (t.length >= 3 && c.length >= 3 && (c.startsWith(t) || t.startsWith(c))) best = Math.max(best, 0.6 * w);
      }
      shared += best;
    }
    let candTotal = 0;
    for (const c of cand.tokens) candTotal += this.weight(c);
    return (2 * shared) / (srcTotal + candTotal);
  }

  private mostFrequent(list: Candidate[]): Candidate | undefined {
    let best: Candidate | undefined;
    for (const c of list) if (!best || c.freq > best.freq) best = c;
    return best;
  }

  match(name: string): AssetMatch {
    const cached = this.cache.get(name);
    if (cached) return cached;
    const res = this.computeMatch(name);
    this.cache.set(name, res);
    return res;
  }

  private computeMatch(name: string): AssetMatch {
    if (this.candidates.length === 0) return { value: null, score: 0, reason: 'drop' };
    if (this.has(name)) return { value: name, score: 1, reason: 'exact' };
    const ci = this.byLower.get(name.toLowerCase());
    if (ci) return { value: ci, score: 1, reason: 'case-insensitive' };

    const src = tokenize(name);
    const srcIsNone = src.some((t) => NONE_TOKENS.has(t));
    const noneOptions = this.candidates.filter((c) => c.isNone);
    if (srcIsNone) {
      if (noneOptions.length === 0) return { value: null, score: 0, reason: 'drop' };
      let best = noneOptions[0];
      let bestScore = -1;
      for (const c of noneOptions) {
        const s = this.similarity(src, c);
        if (s > bestScore || (s === bestScore && c.freq > best.freq)) {
          best = c;
          bestScore = s;
        }
      }
      return { value: best.name, score: bestScore, reason: 'none-option' };
    }

    let best: Candidate | undefined;
    let bestScore = -1;
    for (const c of this.candidates) {
      if (c.isNone) continue;
      let s = this.similarity(src, c);
      if (c.isStandard) s += 0.001;
      if (s > bestScore || (best && s === bestScore && c.freq > best.freq)) {
        best = c;
        bestScore = s;
      }
    }
    if (best && bestScore >= this.threshold) return { value: best.name, score: bestScore, reason: 'similar' };

    const none = this.mostFrequent(noneOptions);
    if (none) return { value: none.name, score: bestScore, reason: 'fallback-none' };
    const std = this.mostFrequent(this.candidates.filter((c) => c.isStandard));
    if (std) return { value: std.name, score: bestScore, reason: 'fallback-standard' };
    const mode = this.mostFrequent(this.candidates);
    return { value: mode ? mode.name : null, score: bestScore, reason: mode ? 'fallback-mode' : 'drop' };
  }
}
