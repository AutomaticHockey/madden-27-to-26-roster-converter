import zlib from 'node:zlib';
import { TdfReader } from '../tdb2/reader.ts';
import { writeFields } from '../tdb2/writer.ts';
import type { TdbDocument, TdfField, TdfMap, TdfStruct, TdfValue } from '../tdb2/types.ts';

/**
 * BLOB table helpers.
 *
 * Shape (both M26 and M27):
 *   BLOB (struct) { BLOB (list<struct>) [ { BLBM (map<int, binary>), TREF (int) } ] }
 * Each BLBM value is a gzip member whose payload is a TDB2 field sequence:
 *   CHAN (struct) { CHAN (struct) {} }
 *   CHVI (struct) { ASNM, CFNM, CJNO, CLNM, CNID, GENR, GNHD(M26 only), HINC, LOUT, SKNT, USKT, WLBS, BTYP }
 */

export interface BlobTable {
  /** The BLOB list-item struct that holds BLBM and TREF. */
  holder: TdfStruct;
  map: TdfMap;
  /** BLBM entries keyed by PGID (raw gzip bytes). */
  entries: Map<number, Buffer>;
}

export function getBlobTable(doc: TdbDocument): BlobTable | undefined {
  const top = doc.fields.find((f) => f.tag === 'BLOB')?.value;
  if (!top) return undefined;
  const holders: TdfStruct[] = [];
  if (top.type === 3) {
    const inner = top.fields.find((f) => f.tag === 'BLOB')?.value;
    if (inner?.type === 4) for (const it of inner.items) if (it.type === 3) holders.push(it);
    if (holders.length === 0) holders.push(top);
  } else if (top.type === 4) {
    for (const it of top.items) if (it.type === 3) holders.push(it);
  }
  for (const holder of holders) {
    const m = holder.fields.find((f) => f.tag === 'BLBM')?.value;
    if (m?.type === 5) {
      const entries = new Map<number, Buffer>();
      for (const [k, v] of m.entries) {
        if (k.type === 0 && v.type === 2) entries.set(k.value, v.value);
      }
      return { holder, map: m, entries };
    }
  }
  return undefined;
}

export function decodeBlobEntry(gz: Buffer): TdfField[] {
  const raw = zlib.gunzipSync(gz);
  const r = new TdfReader(raw);
  const fields: TdfField[] = [];
  while (!r.eof) {
    const h = r.tagHeader();
    fields.push({ tag: h.tag, value: r.value(h.type) });
  }
  return fields;
}

/** gzip exactly like EA's writer: max compression (XFL=2), mtime 0, OS byte 0x0A. */
export function encodeBlobEntry(fields: TdfField[]): Buffer {
  const gz = zlib.gzipSync(writeFields(fields), { level: 9 });
  gz[9] = 0x0a;
  return gz;
}

export function getChvi(fields: TdfField[]): TdfStruct | undefined {
  const v = fields.find((f) => f.tag === 'CHVI')?.value;
  return v?.type === 3 ? v : undefined;
}

export function cloneValue<T extends TdfValue>(v: T): T {
  switch (v.type) {
    case 2:
      return { ...v, value: Buffer.from(v.value) } as T;
    case 3:
      return { type: 3, fields: v.fields.map((f) => ({ tag: f.tag, value: cloneValue(f.value) })) } as T;
    case 4:
      return { type: 4, elemType: v.elemType, items: v.items.map((i) => cloneValue(i)) } as T;
    case 5:
      return { ...v, entries: v.entries.map(([k, x]) => [cloneValue(k), cloneValue(x)] as [TdfValue, TdfValue]) } as T;
    case 6:
      return { ...v, member: v.member ? { tag: v.member.tag, value: cloneValue(v.member.value) } : undefined } as T;
    case 8:
    case 9:
      return { ...v, value: [...v.value] } as T;
    default:
      return { ...v };
  }
}

export function cloneFields(fields: TdfField[]): TdfField[] {
  return fields.map((f) => ({ tag: f.tag, value: cloneValue(f.value) }));
}

/**
 * Source visual tables across Madden years, normalised to the M26 BLBM entry layout
 * (`[CHAN { CHAN {} }, CHVI { ... }]`):
 *   - 'BLOB' (Madden 26 / 27): BLOB.BLBM map<PGID, gzip(TDB2 { CHAN, CHVI })>
 *   - 'PLEX' (Madden 25):      top-level map<PGID, gzip(TDB2 { CHVI })>  (no CHAN wrapper)
 *   - 'CVPM' (Madden 24):      top-level map<PGID, CHVI struct>          (uncompressed)
 */
export type SourceVisualKind = 'BLOB' | 'PLEX' | 'CVPM';

export interface SourceVisuals {
  kind: SourceVisualKind;
  /** True for the pre-M26 layouts (PLEX / CVPM) that use the legacy gear slot numbering. */
  legacy: boolean;
  size: number;
  has(pgid: number): boolean;
  /** Fresh, normalised `[CHAN, CHVI]` field list for a player (undefined when absent). */
  get(pgid: number): TdfField[] | undefined;
}

/** Top-level tables that hold character visuals in older rosters; never emitted to M26. */
export const LEGACY_VISUAL_TABLES = ['PLEX', 'CVPM'] as const;

const CHVI_HINT_TAGS = new Set(['ASNM', 'CNID', 'GENR', 'LOUT']);

/** Wrap a bare CHVI payload into the M26 `[CHAN { CHAN {} }, CHVI]` layout. */
export function wrapChvi(payload: TdfField[] | TdfStruct): TdfField[] {
  let fields: TdfField[];
  if (Array.isArray(payload)) {
    const hasChvi = payload.some((f) => f.tag === 'CHVI' && f.value.type === 3);
    // PLEX entries normally carry a CHVI struct; tolerate bare CHVI fields at the top level too.
    fields = hasChvi || !payload.some((f) => CHVI_HINT_TAGS.has(f.tag)) ? payload : [{ tag: 'CHVI', value: { type: 3, fields: payload } }];
  } else {
    fields = [{ tag: 'CHVI', value: payload }];
  }
  if (!fields.some((f) => f.tag === 'CHAN')) {
    fields = [{ tag: 'CHAN', value: { type: 3, fields: [{ tag: 'CHAN', value: { type: 3, fields: [] } }] } }, ...fields];
  }
  return fields;
}

function topLevelMap(doc: TdbDocument, tag: string): TdfMap | undefined {
  const v = doc.fields.find((f) => f.tag === tag)?.value;
  return v?.type === 5 ? v : undefined;
}

export function getSourceVisuals(doc: TdbDocument): SourceVisuals | undefined {
  const blob = getBlobTable(doc);
  if (blob) {
    return {
      kind: 'BLOB',
      legacy: false,
      size: blob.entries.size,
      has: (pgid) => blob.entries.has(pgid),
      get: (pgid) => {
        const gz = blob.entries.get(pgid);
        return gz ? decodeBlobEntry(gz) : undefined;
      },
    };
  }
  for (const kind of ['PLEX', 'CVPM'] as const) {
    const m = topLevelMap(doc, kind);
    if (!m) continue;
    const entries = new Map<number, TdfValue>();
    for (const [k, v] of m.entries) if (k.type === 0 && (v.type === 2 || v.type === 3)) entries.set(k.value, v);
    return {
      kind,
      legacy: true,
      size: entries.size,
      has: (pgid) => entries.has(pgid),
      get: (pgid) => {
        const v = entries.get(pgid);
        if (!v) return undefined;
        if (v.type === 2) return wrapChvi(decodeBlobEntry(v.value));
        if (v.type === 3) return wrapChvi(cloneValue(v));
        return undefined;
      },
    };
  }
  return undefined;
}
