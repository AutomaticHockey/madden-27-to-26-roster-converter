import { compareTags } from '../tdb2/tag.ts';
import { isDefaultScalar, structGet, structSet } from '../tdb2/record.ts';
import type { TdfField, TdfStruct, TdfValue } from '../tdb2/types.ts';
import { cloneValue } from './blob.ts';
import { AssetMatcher } from './assetMatcher.ts';
import { loadoutSignature, modeOf, type VisualCatalog } from './schema.ts';

/**
 * Sanitises Madden 27 character visuals (BLOB.BLBM -> CHVI) so they only reference
 * slots, asset names, keys and generic heads that exist in the Madden 26 base roster.
 */

export interface VisualStats {
  blobsFromM26: number;
  blobsFromM27: number;
  blobsSynthesized: number;
  slotsStripped: Record<string, number>;
  keysStripped: Record<string, number>;
  loadoutsDropped: number;
  itanRemapped: number;
  itanDropped: number;
  itanRemaps: Record<string, { to: string | null; count: number; reason: string }>;
  requiredSlotsAdded: number;
  chviValuesFixed: Record<string, number>;
  genrRemapped: number;
  genrRemaps: Record<string, { to: string; count: number }>;
  asnmRegenerated: number;
  gnhdAssigned: number;
  /** Madden 24/25 gear pins moved from a legacy slot number to the Madden 26 slot number. */
  legacySlotsRemapped: number;
  /** Loadouts (outfits) a player lacked that every Madden 26 player has; created with default gear. */
  loadoutsAdded: number;
}

export function newVisualStats(): VisualStats {
  return {
    blobsFromM26: 0,
    blobsFromM27: 0,
    blobsSynthesized: 0,
    slotsStripped: {},
    keysStripped: {},
    loadoutsDropped: 0,
    itanRemapped: 0,
    itanDropped: 0,
    itanRemaps: {},
    requiredSlotsAdded: 0,
    chviValuesFixed: {},
    genrRemapped: 0,
    genrRemaps: {},
    asnmRegenerated: 0,
    gnhdAssigned: 0,
    legacySlotsRemapped: 0,
    loadoutsAdded: 0,
  };
}

const bump = (o: Record<string, number>, k: string, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
};

/**
 * Madden 24 / 25 gear slot number -> Madden 26 slot number(s). Madden 26 renumbered most gear
 * slots (helmet 61 -> 106, socks 8 -> 109 ...). Derived empirically: for every player present in
 * both the M24/M25 and the M26 sample rosters, the legacy slot's asset equals the M26 slot's asset
 * for 65-100% of players (the rest are genuine gear changes between seasons). Slot 1 (facemask)
 * becomes the M26 "omitted SLOT" pin (slot 0); the single legacy thigh-pad slot feeds both M26
 * thigh-pad slots. Legacy slots with no M26 equivalent (e.g. 15, jersey sleeve) are dropped by the
 * regular slot validation. Slots not listed keep their number (2, 9-12, 25-30, 43-51, 54, 88).
 */
export const LEGACY_SLOT_REMAP: Readonly<Record<number, readonly number[]>> = {
  1: [0], // facemask
  4: [125], // jersey sleeve style
  5: [122], // mouthpiece
  8: [109], // socks
  16: [110], // arm sleeve (left)
  17: [111], // arm sleeve (right)
  19: [117], // elbow (right)
  20: [116], // elbow (left)
  21: [120], // wrist (left)
  53: [121], // wrist (right)
  22: [114], // glove (left)
  23: [115], // glove (right)
  27: [127], // hand warmer
  28: [101], // hand warmer style
  31: [108], // undershirt
  60: [118], // knee pad
  61: [106], // helmet
  64: [142, 143], // thigh pads
};

/** Slots present in at least this share of a loadout type in M26 are added to new players when missing. */
const REQUIRED_SLOT_COVERAGE = 0.98;

export class VisualSanitizer {
  readonly catalog: VisualCatalog;
  readonly stats: VisualStats;
  private readonly matchers = new Map<number, AssetMatcher>();
  private readonly requiredSlots = new Map<string, { slot: number; itan: string }[]>();

  constructor(catalog: VisualCatalog, stats: VisualStats) {
    this.catalog = catalog;
    this.stats = stats;
    for (const [sig, cov] of catalog.slotCoverage) {
      const total = catalog.loadoutCounts.get(sig) ?? 0;
      const req: { slot: number; itan: string }[] = [];
      for (const [slot, n] of cov) {
        if (total > 0 && n / total >= REQUIRED_SLOT_COVERAGE) {
          const itan = modeOf(catalog.slots.get(slot));
          if (itan) req.push({ slot, itan });
        }
      }
      this.requiredSlots.set(sig, req);
    }
  }

  private matcherFor(slot: number): AssetMatcher {
    let m = this.matchers.get(slot);
    if (!m) {
      m = new AssetMatcher(this.catalog.slots.get(slot) ?? new Map());
      this.matchers.set(slot, m);
    }
    return m;
  }

  isValidSlot(slot: number): boolean {
    return this.catalog.slots.has(slot);
  }

  isValidItan(slot: number, itan: string): boolean {
    return this.catalog.slots.get(slot)?.has(itan) ?? false;
  }

  isValidGenr(genr: string): boolean {
    return this.catalog.genr.has(genr);
  }

  /**
   * Map any GENR to a valid M26 generic head. Generic head names look like
   * gen_<skinTone>_<hair>_<facialHair>_<variant>; the skin-tone group is kept (falling back to the
   * CHVI SKNT value), then hair and facial-hair codes are matched, then the closest variant number.
   */
  fixGenr(genr: string, sknt: number): string {
    if (this.isValidGenr(genr)) return genr;
    const normalized = /^\d+_/.test(genr) ? `gen_${genr}` : genr;
    if (this.isValidGenr(normalized)) return this.recordGenr(genr, normalized);
    const parts = normalized.split('_').filter(Boolean);
    const all = [...this.catalog.genr.keys()];
    const hasPrefix = (p: string) => all.some((g) => g.startsWith(p));
    let prefix = /^gen_\d+$/i.test(`${parts[0]}_${parts[1]}`) ? `gen_${parts[1]}_` : '';
    if (!prefix || !hasPrefix(prefix)) prefix = sknt > 0 && hasPrefix(`gen_${sknt}_`) ? `gen_${sknt}_` : '';
    const pool = all.filter((g) => g.startsWith(prefix));
    const num = (s: string | undefined) => (s && /^\d+$/.test(s) ? Number(s) : NaN);
    let best = '';
    let bestScore = -Infinity;
    for (const cand of pool.length ? pool : all) {
      const cp = cand.split('_').filter(Boolean);
      let score = 0;
      if (prefix && parts[0] === 'gen') {
        if (cp[2] === parts[2]) score += 4;
        if (cp[3] === parts[3]) score += 2;
        if (cp.length === parts.length) score += 0.5;
        const d = Math.abs(num(cp[cp.length - 1]) - num(parts[parts.length - 1]));
        if (Number.isFinite(d)) score += 1 / (1 + d);
      }
      score += (this.catalog.genr.get(cand) ?? 0) / 1e6; // frequency tie-break
      if (score > bestScore) [best, bestScore] = [cand, score];
    }
    return this.recordGenr(genr, best || modeOf(this.catalog.genr) || genr);
  }

  private recordGenr(genr: string, res: string): string {
    this.stats.genrRemapped++;
    const e = (this.stats.genrRemaps[genr || '(empty)'] ??= { to: res, count: 0 });
    e.count++;
    return res;
  }

  gnhdFor(genr: string): number {
    return modeOf(this.catalog.genrToGnhd.get(genr)) ?? 0;
  }

  /** Remove CHVI / top-level keys that M26 does not know, and fix out-of-vocabulary enum values. */
  sanitizeChvi(chvi: TdfStruct, skipValueCheck: Set<string>): void {
    chvi.fields = chvi.fields.filter((f) => {
      if (this.catalog.chviKeys.has(f.tag)) return true;
      bump(this.stats.keysStripped, `CHVI.${f.tag}`);
      return false;
    });
    for (const f of chvi.fields) {
      if (f.value.type !== 0 || skipValueCheck.has(f.tag)) continue;
      const allowed = this.catalog.chviIntValues.get(f.tag);
      if (!allowed || allowed.has(f.value.value) || f.value.value === 0) continue;
      const mode = modeOf(allowed);
      if (mode === undefined) continue;
      bump(this.stats.chviValuesFixed, `${f.tag}:${f.value.value}->${mode}`);
      f.value = { type: 0, value: mode };
    }
  }

  sanitizeTopLevel(fields: TdfField[]): TdfField[] {
    return fields.filter((f) => {
      if (this.catalog.topLevelTags.has(f.tag)) return true;
      bump(this.stats.keysStripped, f.tag);
      return false;
    });
  }

  /**
   * Bring a Madden 24 / 25 CHVI into Madden 26 shape before the regular sanitising:
   * drop legacy loadout keys (LDPO, LTAG) and explicit default values (LDTY=0, LDCT=0) so loadout
   * signatures match M26, and move gear pins to their M26 slot numbers (LEGACY_SLOT_REMAP).
   */
  normalizeLegacyChvi(chvi: TdfStruct): void {
    const lout = structGet(chvi, 'LOUT');
    if (!lout || lout.type !== 4) return;
    for (const lo of lout.items) {
      if (lo.type !== 3) continue;
      lo.fields = lo.fields.filter((f) => {
        if (f.tag === 'PINS') return true;
        if (!this.catalog.loutKeys.has(f.tag)) {
          bump(this.stats.keysStripped, `LOUT.${f.tag}`);
          return false;
        }
        return !isDefaultScalar(f.value);
      });
      const pins = structGet(lo, 'PINS');
      if (!pins || pins.type !== 4) continue;
      const slotOf = (pin: TdfStruct) => {
        const v = structGet(pin, 'SLOT');
        return v?.type === 0 ? v.value : 0;
      };
      const pinStructs = pins.items.filter((p): p is TdfStruct => p.type === 3);
      // Slots that legacy data already uses natively win over remapped duplicates.
      const taken = new Set(pinStructs.map(slotOf).filter((sl) => !LEGACY_SLOT_REMAP[sl]));
      const out: TdfValue[] = [];
      for (const pin of pinStructs) {
        const targets = LEGACY_SLOT_REMAP[slotOf(pin)];
        if (!targets) {
          out.push(pin);
          continue;
        }
        targets.forEach((target, i) => {
          if (taken.has(target)) return;
          taken.add(target);
          const p = i === 0 ? pin : cloneValue(pin);
          if (target === 0) p.fields = p.fields.filter((f) => f.tag !== 'SLOT');
          else structSet(p, 'SLOT', { type: 0, value: target });
          out.push(p);
          this.stats.legacySlotsRemapped++;
        });
      }
      pins.items = out;
    }
  }

  /** Loadout signatures every Madden 26 character has (e.g. "LDCT=5" and "LDTY=1"), in M26 order. */
  private requiredLoadouts(): string[] {
    return [...this.catalog.loadoutCounts]
      .filter(([sig, n]) => n === this.catalog.entryCount && sig.split(',').every((p) => /^[A-Z0-9]{4}=-?\d+$/.test(p)))
      .map(([sig]) => sig);
  }

  /** Sanitise the LOUT (loadout) list of a CHVI struct in place. */
  sanitizeLoadouts(chvi: TdfStruct, addRequiredSlots: boolean): void {
    let lout = structGet(chvi, 'LOUT');
    if ((!lout || lout.type !== 4) && addRequiredSlots && this.catalog.loutKeys.size) {
      lout = { type: 4, elemType: 3, items: [] };
      structSet(chvi, 'LOUT', lout);
    }
    if (!lout || lout.type !== 4) return;
    const kept: TdfValue[] = [];
    const seenSig = new Set<string>();
    for (const item of lout.items) {
      if (item.type !== 3) continue;
      const unknownKeys = item.fields.filter((f) => !this.catalog.loutKeys.has(f.tag));
      const sig = loadoutSignature(item);
      // Extra M27-only outfits (OTTY) or duplicate loadout types are dropped entirely.
      if (unknownKeys.length > 0 || seenSig.has(sig) || !this.catalog.loadoutCounts.has(sig)) {
        for (const f of unknownKeys) bump(this.stats.keysStripped, `LOUT.${f.tag}`);
        this.stats.loadoutsDropped++;
        continue;
      }
      seenSig.add(sig);
      this.sanitizePins(item, addRequiredSlots ? (this.requiredSlots.get(sig) ?? []) : []);
      kept.push(item);
    }
    if (addRequiredSlots) {
      // Every M26 character has the same outfits; create any that the source lacks (default gear).
      const required = this.requiredLoadouts();
      let added = false;
      for (const sig of required) {
        if (seenSig.has(sig)) continue;
        const fields: TdfField[] = sig.split(',').map((p) => {
          const [tag, v] = p.split('=');
          return { tag, value: { type: 0, value: Number(v) } };
        });
        if (this.catalog.loutKeys.has('PINS')) fields.push({ tag: 'PINS', value: { type: 4, elemType: 3, items: [] } });
        fields.sort((a, b) => compareTags(a.tag, b.tag));
        const lo: TdfStruct = { type: 3, fields };
        this.sanitizePins(lo, this.requiredSlots.get(sig) ?? []);
        kept.push(lo);
        seenSig.add(sig);
        this.stats.loadoutsAdded++;
        added = true;
      }
      const rank = (lo: TdfValue) => {
        const i = lo.type === 3 ? required.indexOf(loadoutSignature(lo)) : -1;
        return i < 0 ? required.length : i;
      };
      if (added) kept.sort((a, b) => rank(a) - rank(b));
    }
    lout.items = kept;
  }

  private sanitizePins(loadout: TdfStruct, required: { slot: number; itan: string }[]): void {
    let pins = structGet(loadout, 'PINS');
    if ((!pins || pins.type !== 4) && required.length && this.catalog.loutKeys.has('PINS')) {
      pins = { type: 4, elemType: 3, items: [] };
      loadout.fields.push({ tag: 'PINS', value: pins });
      loadout.fields.sort((a, b) => compareTags(a.tag, b.tag));
    }
    if (!pins || pins.type !== 4) return;
    const out: TdfValue[] = [];
    const present = new Set<number>();
    for (const pin of pins.items) {
      if (pin.type !== 3) continue;
      const slotV = structGet(pin, 'SLOT');
      const slot = slotV?.type === 0 ? slotV.value : 0;
      if (!this.isValidSlot(slot)) {
        bump(this.stats.slotsStripped, String(slot));
        continue;
      }
      pin.fields = pin.fields.filter((f) => {
        if (!this.catalog.pinsKeys.has(f.tag)) {
          bump(this.stats.keysStripped, `PINS.${f.tag}`);
          return false;
        }
        const nested = this.catalog.nestedKeys.get(f.tag);
        if (nested && f.value.type === 4) {
          for (const s of f.value.items) {
            if (s.type !== 3) continue;
            s.fields = s.fields.filter((sf) => {
              if (nested.has(sf.tag)) return true;
              bump(this.stats.keysStripped, `${f.tag}.${sf.tag}`);
              return false;
            });
          }
        }
        return true;
      });
      const itanV = structGet(pin, 'ITAN');
      if (itanV?.type === 1 && itanV.value !== '' && !this.isValidItan(slot, itanV.value)) {
        const res = this.matcherFor(slot).match(itanV.value);
        const e = (this.stats.itanRemaps[`${slot}:${itanV.value}`] ??= { to: res.value, count: 0, reason: res.reason });
        e.count++;
        if (res.value === null) {
          this.stats.itanDropped++;
          continue;
        }
        this.stats.itanRemapped++;
        structSet(pin, 'ITAN', { type: 1, value: res.value });
      }
      present.add(slot);
      out.push(pin);
    }
    for (const r of required) {
      if (present.has(r.slot)) continue;
      const fields: TdfField[] = [{ tag: 'ITAN', value: { type: 1, value: r.itan } }];
      if (r.slot !== 0) fields.push({ tag: 'SLOT', value: { type: 0, value: r.slot } });
      fields.sort((a, b) => compareTags(a.tag, b.tag));
      out.push({ type: 3, fields });
      this.stats.requiredSlotsAdded++;
    }
    pins.items = out;
  }
}

/** Recursively drop default-valued scalar fields from structs (M26 serializer behaviour). */
export function omitDefaultsDeep(v: TdfValue): void {
  if (v.type === 3) {
    v.fields = v.fields.filter((f) => !isDefaultScalar(f.value));
    for (const f of v.fields) omitDefaultsDeep(f.value);
  } else if (v.type === 4) {
    for (const i of v.items) omitDefaultsDeep(i);
  } else if (v.type === 5) {
    for (const [, x] of v.entries) omitDefaultsDeep(x);
  }
}
