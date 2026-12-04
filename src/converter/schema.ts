import { tableFieldStats, type FieldStats } from '../tdb2/record.ts';
import type { TdbDocument, TdfStruct, TdfValue } from '../tdb2/types.ts';
import { decodeBlobEntry, getBlobTable, getChvi } from './blob.ts';

export type TableSchema = Map<string, FieldStats>;

export interface RosterSchema {
  /** List-of-struct tables keyed by name. */
  tables: Map<string, TableSchema>;
  rowCounts: Map<string, number>;
}

export function listTables(doc: TdbDocument): string[] {
  return doc.fields.map((f) => f.tag);
}

export function extractRosterSchema(doc: TdbDocument): RosterSchema {
  const tables = new Map<string, TableSchema>();
  const rowCounts = new Map<string, number>();
  for (const f of doc.fields) {
    if (f.value.type !== 4) continue;
    const rows = f.value.items.filter((i): i is TdfStruct => i.type === 3);
    tables.set(f.tag, tableFieldStats(rows));
    rowCounts.set(f.tag, rows.length);
  }
  return { tables, rowCounts };
}

/** Field whose observed maximum looks like a bit-width limit (2^n - 1, n >= 2). */
export function bitWidthMax(stats: FieldStats | undefined): number | undefined {
  if (!stats || stats.type !== 0 || !Number.isFinite(stats.max) || stats.max < 3) return undefined;
  const m = stats.max + 1;
  return (m & (m - 1)) === 0 ? stats.max : undefined;
}

export function modeOf<K>(m: Map<K, number> | undefined): K | undefined {
  if (!m) return undefined;
  let best: K | undefined;
  let bestN = -1;
  for (const [k, n] of m) if (n > bestN) [best, bestN] = [k, n];
  return best;
}

function inc<K>(m: Map<K, number>, k: K, n = 1): void {
  m.set(k, (m.get(k) ?? 0) + n);
}

/** Valid visual vocabulary of a roster, extracted from its BLOB table. */
export interface VisualCatalog {
  entryCount: number;
  topLevelTags: Set<string>;
  chviKeys: Set<string>;
  loutKeys: Set<string>;
  pinsKeys: Set<string>;
  /** Keys of structs nested in PINS lists (e.g. IBLD -> BARY/BASE). */
  nestedKeys: Map<string, Set<string>>;
  /** SLOT -> ITAN -> frequency. Slot 0 = omitted SLOT (facemask). */
  slots: Map<number, Map<string, number>>;
  /** Loadout signature (e.g. "LDTY=1") -> number of loadouts with that signature. */
  loadoutCounts: Map<string, number>;
  /** Loadout signature -> SLOT -> number of loadouts containing that slot. */
  slotCoverage: Map<string, Map<number, number>>;
  genr: Map<string, number>;
  genrToGnhd: Map<string, Map<number, number>>;
  asnm: Set<string>;
  /** Small-cardinality CHVI int fields: value -> frequency (USKT, BTYP, SKNT ...). */
  chviIntValues: Map<string, Map<number, number>>;
  /** PGID -> CHVI GENR / SKNT (for joining with PLAY). */
  genrByPgid: Map<number, string>;
  skntByPgid: Map<number, number>;
}

export function loadoutSignature(lo: TdfStruct): string {
  return lo.fields
    .filter((f) => f.tag !== 'PINS')
    .map((f) => (f.value.type === 0 ? `${f.tag}=${f.value.value}` : f.tag))
    .sort()
    .join(',');
}

function asStructs(v: TdfValue | undefined): TdfStruct[] {
  if (!v || v.type !== 4) return [];
  return v.items.filter((i): i is TdfStruct => i.type === 3);
}

export function extractVisualCatalog(doc: TdbDocument): VisualCatalog {
  const cat: VisualCatalog = {
    entryCount: 0,
    topLevelTags: new Set(),
    chviKeys: new Set(),
    loutKeys: new Set(),
    pinsKeys: new Set(),
    nestedKeys: new Map(),
    slots: new Map(),
    loadoutCounts: new Map(),
    slotCoverage: new Map(),
    genr: new Map(),
    genrToGnhd: new Map(),
    asnm: new Set(),
    chviIntValues: new Map(),
    genrByPgid: new Map(),
    skntByPgid: new Map(),
  };
  const blob = getBlobTable(doc);
  if (!blob) return cat;
  const intVals = new Map<string, Map<number, number> | null>();
  for (const [pgid, gz] of blob.entries) {
    const fields = decodeBlobEntry(gz);
    cat.entryCount++;
    for (const f of fields) cat.topLevelTags.add(f.tag);
    const chvi = getChvi(fields);
    if (!chvi) continue;
    let genr = '';
    let gnhd: number | undefined;
    for (const f of chvi.fields) {
      cat.chviKeys.add(f.tag);
      if (f.value.type === 0) {
        let m = intVals.get(f.tag);
        if (m === undefined) intVals.set(f.tag, (m = new Map()));
        if (m) {
          inc(m, f.value.value);
          if (m.size > 32) intVals.set(f.tag, null);
        }
      }
      if (f.tag === 'GENR' && f.value.type === 1) genr = f.value.value;
      if (f.tag === 'GNHD' && f.value.type === 0) gnhd = f.value.value;
      if (f.tag === 'ASNM' && f.value.type === 1 && f.value.value) cat.asnm.add(f.value.value);
      if (f.tag === 'SKNT' && f.value.type === 0) cat.skntByPgid.set(pgid, f.value.value);
    }
    if (!chvi.fields.some((f) => f.tag === 'SKNT')) cat.skntByPgid.set(pgid, 0);
    if (genr) {
      inc(cat.genr, genr);
      cat.genrByPgid.set(pgid, genr);
      let g = cat.genrToGnhd.get(genr);
      if (!g) cat.genrToGnhd.set(genr, (g = new Map()));
      inc(g, gnhd ?? 0);
    }
    const lout = chvi.fields.find((f) => f.tag === 'LOUT')?.value;
    for (const lo of asStructs(lout)) {
      for (const f of lo.fields) cat.loutKeys.add(f.tag);
      const sig = loadoutSignature(lo);
      inc(cat.loadoutCounts, sig);
      let cov = cat.slotCoverage.get(sig);
      if (!cov) cat.slotCoverage.set(sig, (cov = new Map()));
      const seen = new Set<number>();
      for (const pin of asStructs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
        let slot = 0;
        let itan = '';
        for (const f of pin.fields) {
          cat.pinsKeys.add(f.tag);
          if (f.tag === 'SLOT' && f.value.type === 0) slot = f.value.value;
          if (f.tag === 'ITAN' && f.value.type === 1) itan = f.value.value;
          if (f.value.type === 4) {
            let ks = cat.nestedKeys.get(f.tag);
            if (!ks) cat.nestedKeys.set(f.tag, (ks = new Set()));
            for (const s of asStructs(f.value)) for (const sf of s.fields) ks.add(sf.tag);
          }
        }
        let so = cat.slots.get(slot);
        if (!so) cat.slots.set(slot, (so = new Map()));
        if (itan) inc(so, itan);
        if (!seen.has(slot)) {
          seen.add(slot);
          inc(cov, slot);
        }
      }
    }
  }
  for (const [k, m] of intVals) if (m) cat.chviIntValues.set(k, m);
  return cat;
}
