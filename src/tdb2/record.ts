import { compareTags } from './tag.ts';
import type { TdbDocument, TdfField, TdfList, TdfStruct, TdfValue } from './types.ts';

/**
 * Mutable, map-backed view of a TDF struct. Convenient for conversion logic;
 * convert back with `toStruct()` which writes fields in ascending tag order.
 */
export type Rec = Map<string, TdfValue>;

export function structToRec(s: TdfStruct): Rec {
  const m: Rec = new Map();
  for (const f of s.fields) m.set(f.tag, f.value);
  return m;
}

export interface ToStructOptions {
  /** Omit scalar fields holding their TDF default (int 0, float 0, empty string), like the M26 serializer does. */
  omitDefaults?: boolean;
  /** Sort fields by tag (TDF canonical order). Default true. */
  sort?: boolean;
}

export function isDefaultScalar(v: TdfValue): boolean {
  switch (v.type) {
    case 0:
    case 11:
      return v.value === 0;
    case 10:
      return v.value === 0 && !Object.is(v.value, -0);
    case 1:
      return v.value === '';
    default:
      return false;
  }
}

export function recToStruct(rec: Rec, opts: ToStructOptions = {}): TdfStruct {
  const fields: TdfField[] = [];
  for (const [tag, value] of rec) {
    if (opts.omitDefaults && isDefaultScalar(value)) continue;
    fields.push({ tag, value });
  }
  if (opts.sort !== false) fields.sort((a, b) => compareTags(a.tag, b.tag));
  return { type: 3, fields };
}

export function getInt(rec: Rec, tag: string, fallback = 0): number {
  const v = rec.get(tag);
  if (!v) return fallback;
  if (v.type === 0 || v.type === 11) return v.value;
  return fallback;
}

export function getStr(rec: Rec, tag: string, fallback = ''): string {
  const v = rec.get(tag);
  return v && v.type === 1 ? v.value : fallback;
}

export function setInt(rec: Rec, tag: string, value: number): void {
  rec.set(tag, { type: 0, value: Math.trunc(value) });
}

export function setStr(rec: Rec, tag: string, value: string): void {
  rec.set(tag, { type: 1, value });
}

/** Struct-level helpers (no Map conversion). */
export function structGet(s: TdfStruct, tag: string): TdfValue | undefined {
  for (const f of s.fields) if (f.tag === tag) return f.value;
  return undefined;
}

export function structSet(s: TdfStruct, tag: string, value: TdfValue): void {
  for (const f of s.fields) {
    if (f.tag === tag) {
      f.value = value;
      return;
    }
  }
  s.fields.push({ tag, value });
  s.fields.sort((a, b) => compareTags(a.tag, b.tag));
}

export function structInt(s: TdfStruct, tag: string, fallback = 0): number {
  const v = structGet(s, tag);
  return v && v.type === 0 ? v.value : fallback;
}

export function structStr(s: TdfStruct, tag: string, fallback = ''): string {
  const v = structGet(s, tag);
  return v && v.type === 1 ? v.value : fallback;
}

/** Top-level table lookup. Main roster tables are lists of structs. */
export function getTopField(doc: TdbDocument, tag: string): TdfValue | undefined {
  return doc.fields.find((f) => f.tag === tag)?.value;
}

export function getTableRows(doc: TdbDocument, tag: string): TdfStruct[] | undefined {
  const v = getTopField(doc, tag);
  if (!v || v.type !== 4) return undefined;
  return v.items.filter((i): i is TdfStruct => i.type === 3);
}

export function makeStructList(rows: TdfStruct[]): TdfList {
  return { type: 4, elemType: 3, items: rows };
}

/** Normalised field schema of a list-of-struct table. */
export interface FieldStats {
  type: number;
  count: number;
  min: number;
  max: number;
  /** Frequency of each integer value (only kept while cardinality stays small). */
  values?: Map<number, number>;
}

export function tableFieldStats(rows: TdfStruct[], maxCardinality = 64): Map<string, FieldStats> {
  const stats = new Map<string, FieldStats>();
  for (const row of rows) {
    for (const f of row.fields) {
      let s = stats.get(f.tag);
      if (!s) {
        s = { type: f.value.type, count: 0, min: Infinity, max: -Infinity, values: new Map() };
        stats.set(f.tag, s);
      }
      s.count++;
      if (f.value.type === 0) {
        const n = f.value.value;
        if (n < s.min) s.min = n;
        if (n > s.max) s.max = n;
        if (s.values) {
          s.values.set(n, (s.values.get(n) ?? 0) + 1);
          if (s.values.size > maxCardinality) s.values = undefined;
        }
      }
    }
  }
  return stats;
}
