import { readFbchunks, writeFbchunks, gameFromYear, HEADER_SIZE } from '../fbchunks/index.ts';
import { parseTdb2 } from '../tdb2/reader.ts';
import { writeTdb2 } from '../tdb2/writer.ts';
import { compareTags } from '../tdb2/tag.ts';
import {
  getInt,
  getStr,
  getTableRows,
  makeStructList,
  recToStruct,
  setInt,
  setStr,
  structSet,
  structToRec,
  type Rec,
} from '../tdb2/record.ts';
import type { TdbDocument, TdfField, TdfValue } from '../tdb2/types.ts';
import { cloneFields, cloneValue, decodeBlobEntry, encodeBlobEntry, getBlobTable, getChvi, getSourceVisuals } from './blob.ts';
import { contractLayoutFromSchema, migrateContract, newContractStats, normalizeInlineContract } from './contracts.ts';
import { matchPlayers } from './matcher.ts';
import { bitWidthMax, extractRosterSchema, extractVisualCatalog, modeOf, type TableSchema } from './schema.ts';
import { newVisualStats, omitDefaultsDeep, VisualSanitizer } from './visuals.ts';
import { findGenericPortrait } from './genericPortraits.ts';
import type { ClampRecord, ConversionReport, ConvertOptions, MatchedVisualMode } from './types.ts';

export type { ConversionReport, ConvertOptions, MatchedVisualMode } from './types.ts';

/** Tables the converter emits (when they have a source). Everything else is dropped. */
export const OUTPUT_TABLES = ['BLOB', 'DCHT', 'DFTP', 'INJY', 'PLAY', 'PLGS', 'TEAM'] as const;
/** Tables that only exist in Madden 27 and must never reach a Madden 26 roster. */
export const M27_ONLY_TABLES = ['PRSN', 'PLCT', 'INJY'] as const;
/** Header years accepted as a conversion source: Madden 24, 25 and 27. */
export const SUPPORTED_SOURCE_YEARS = [2024, 2025, 2027] as const;

const CONTRACT_FIELD_RE = /^(PCON|PCYL|PVCO|PTSA|PVTS|PSBO|PVSB|PCSA|PSA\d+|PSB\d+)$/;
/** Fields whose M27 values are not meaningful for M26; matched players keep their M26 value. */
const PREFER_M26_FIELDS = ['EPAV', 'ISCN', 'PSXP'];
/** Visual identity fields restored from M26 (generic head, skin, style). */
const HEAD_FIELDS = ['PGHE', 'PSKI', 'PSTY'];
/** CHVI fields that represent the face/head and are kept from M26 in 'm27-equipment-m26-face'. */
const FACE_FIELDS = ['ASNM', 'GENR', 'GNHD', 'SKNT', 'USKT'];

export class ConversionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConversionError';
  }
}

function fieldSetOf(schema: TableSchema | undefined): Set<string> {
  return new Set(schema ? schema.keys() : []);
}

function canonicalAsnm(first: string, last: string, pgid: number): string {
  const clean = (s: string) =>
    s
      .normalize('NFKD')
      .replace(/\p{M}/gu, '')
      .replace(/[^A-Za-z0-9]/g, '');
  return `${clean(last)}${clean(first)}_${pgid}`;
}

class Clamper {
  private readonly records = new Map<string, ClampRecord>();

  apply(table: string, rec: Rec, schema: TableSchema | undefined, label: string): void {
    if (!schema) return;
    for (const [tag, v] of rec) {
      if (v.type !== 0) continue;
      const max = bitWidthMax(schema.get(tag));
      if (max === undefined || v.value <= max) continue;
      const key = `${table}.${tag}`;
      let r = this.records.get(key);
      if (!r) this.records.set(key, (r = { table, field: tag, max, count: 0, values: {}, examples: [] }));
      r.count++;
      r.values[String(v.value)] = (r.values[String(v.value)] ?? 0) + 1;
      if (r.examples.length < 5) r.examples.push(`${label}: ${v.value} -> ${max}`);
      rec.set(tag, { type: 0, value: max });
    }
  }

  list(): ClampRecord[] {
    return [...this.records.values()];
  }
}

function rowsAsRecs(doc: TdbDocument, table: string): Rec[] {
  return (getTableRows(doc, table) ?? []).map(structToRec);
}

/** Copy only the fields M26 knows about (in M26's types). */
function restrictToSchema(src: Rec, allowed: Set<string>, schema: TableSchema | undefined, stripped: Map<string, number>): Rec {
  const out: Rec = new Map();
  for (const [tag, v] of src) {
    const s = schema?.get(tag);
    if (!allowed.has(tag) || (s && s.type !== v.type)) {
      stripped.set(tag, (stripped.get(tag) ?? 0) + 1);
      continue;
    }
    out.set(tag, cloneValue(v));
  }
  return out;
}

export function convertRoster(m27Buffer: Buffer, m26BaseBuffer: Buffer, options: ConvertOptions = {}): { outputBuffer: Buffer; report: ConversionReport } {
  const started = Date.now();
  const mode: MatchedVisualMode = options.matchedVisualMode ?? 'keep-m26';
  if (mode !== 'keep-m26' && mode !== 'm27-equipment-m26-face') throw new ConversionError(`Unknown matchedVisualMode "${String(mode)}"`);
  const includeInjuries = options.includeInjuries === true;
  const genericPortraits = options.genericPortraits !== false;
  const warnings: string[] = [];

  // ---- 1. containers ----------------------------------------------------------------------
  const src = readFbchunks(m27Buffer);
  const base = readFbchunks(m26BaseBuffer);
  if (base.header.year !== 2026) {
    throw new ConversionError(`The base roster must be a Madden 26 roster (header year ${base.header.year}, ${gameFromYear(base.header.year)})`);
  }
  if (!(SUPPORTED_SOURCE_YEARS as readonly number[]).includes(src.header.year)) {
    warnings.push(`Source roster header year is ${src.header.year} (${gameFromYear(src.header.year)}), expected Madden 24, 25 or 27 (2024 / 2025 / 2027).`);
  }
  if (!src.checksumValid) warnings.push('Source roster checksum does not match its data (file may have been edited by a tool).');
  if (!base.checksumValid) warnings.push('Base roster checksum does not match its data.');

  const m27 = parseTdb2(src.data);
  const m26 = parseTdb2(base.data);
  const m27Schema = extractRosterSchema(m27);
  const m26Schema = extractRosterSchema(m26);
  const catalog = extractVisualCatalog(m26);
  const visualStats = newVisualStats();
  const visuals = new VisualSanitizer(catalog, visualStats);
  const clamper = new Clamper();

  const m27Play = rowsAsRecs(m27, 'PLAY');
  const m26Play = rowsAsRecs(m26, 'PLAY');
  if (m27Play.length === 0) throw new ConversionError('Source roster has no PLAY table');
  if (m26Play.length === 0) throw new ConversionError('Base roster has no PLAY table');

  const playSchema = m26Schema.tables.get('PLAY')!;
  const playFields = fieldSetOf(playSchema);
  const m27PlayFields = fieldSetOf(m27Schema.tables.get('PLAY'));
  const strippedPlayFields = [...m27PlayFields].filter((f) => !playFields.has(f)).sort();
  const m26OnlyPlayFields = [...playFields].filter((f) => !m27PlayFields.has(f)).sort();
  // Integer fields with a single value across every M26 record (e.g. TR* = 1, PLPO = 99). Older games
  // use different encodings for some of them (M24 TRxx = 0/1 flags, TRCB 1..5), so M26's value wins.
  const m26ConstantFields = [...playSchema]
    .filter(([f, st]) => st.type === 0 && st.count === m26Play.length && st.min === st.max && f !== 'PGID' && !CONTRACT_FIELD_RE.test(f))
    .map(([f]) => f);
  const restoreFields = [...new Set([...m26OnlyPlayFields, ...PREFER_M26_FIELDS, ...m26ConstantFields].filter((f) => playFields.has(f) && !CONTRACT_FIELD_RE.test(f)))];
  const layout = contractLayoutFromSchema(playFields);
  // Integer fields every M26 record carries with a non-zero value (e.g. PDPI): 0 is outside M26's domain.
  const neverZeroFields = [...playSchema]
    .filter(([f, s]) => s.type === 0 && s.count === m26Play.length && s.min > 0 && !CONTRACT_FIELD_RE.test(f) && f !== 'PGID' && f !== 'POID')
    .map(([f]) => f);
  const fieldsZeroFilled: Record<string, number> = {};

  // per-position modes for new players
  const posModes = new Map<number, Map<string, Map<number, number>>>();
  const globalModes = new Map<string, Map<number, number>>();
  for (const r of m26Play) {
    const pos = getInt(r, 'PPOS');
    let pm = posModes.get(pos);
    if (!pm) posModes.set(pos, (pm = new Map()));
    for (const f of new Set([...restoreFields, ...neverZeroFields])) {
      const v = getInt(r, f);
      for (const m of [pm, globalModes]) {
        let fm = m.get(f);
        if (!fm) m.set(f, (fm = new Map()));
        fm.set(v, (fm.get(v) ?? 0) + 1);
      }
    }
  }
  const positionalDefault = (pos: number, f: string) => modeOf(posModes.get(pos)?.get(f)) ?? modeOf(globalModes.get(f)) ?? 0;

  // GENR -> PSKI / SKNT -> PSKI modes from the M26 base (PLAY join BLOB)
  const pskiByGenr = new Map<string, Map<number, number>>();
  const pskiBySknt = new Map<number, Map<number, number>>();
  for (const r of m26Play) {
    const pgid = getInt(r, 'PGID');
    const pski = getInt(r, 'PSKI');
    const g = catalog.genrByPgid.get(pgid);
    if (g) {
      let m = pskiByGenr.get(g);
      if (!m) pskiByGenr.set(g, (m = new Map()));
      m.set(pski, (m.get(pski) ?? 0) + 1);
    }
    const s = catalog.skntByPgid.get(pgid);
    if (s !== undefined) {
      let m = pskiBySknt.get(s);
      if (!m) pskiBySknt.set(s, (m = new Map()));
      m.set(pski, (m.get(pski) ?? 0) + 1);
    }
  }

  // ---- 2. matching ------------------------------------------------------------------------
  const match = matchPlayers(m27Play, m26Play);
  // M27 keeps contracts in PLCT; M24 / M25 (like M26) keep them inline on PLAY.
  const contractsFromPlct = getTableRows(m27, 'PLCT') !== undefined;
  const plct = new Map<number, Rec>();
  for (const r of rowsAsRecs(m27, 'PLCT')) plct.set(getInt(r, 'PGID'), r);
  const contractStats = newContractStats();

  const srcVisuals = getSourceVisuals(m27);
  const m26Blobs = getBlobTable(m26);
  if (!m26Blobs) throw new ConversionError('Base roster has no BLOB table');
  const validPsxp = new Set<number>();
  for (const r of m26Play) validPsxp.add(getInt(r, 'PSXP'));

  // ---- 3. PLAY + BLOB ---------------------------------------------------------------------
  const order = m27Play.map((r, i) => ({ i, pgid: getInt(r, 'PGID') })).sort((a, b) => a.pgid - b.pgid);
  const seenPgid = new Set<number>();
  const duplicatePgids: number[] = [];
  const outPlay: Rec[] = [];
  const outBlob = new Map<number, Buffer>();
  const strippedCounts = new Map<string, number>();
  const portraitStats = { keptFromM26: 0, keptFromM27: 0, genericAssigned: 0, reset: 0 };
  const newPlayerNames: string[] = [];
  const m26PgidToOut = new Map<number, number>();
  const usedPsxp = new Set<number>();
  let asnmNotInBase = 0;
  let iscnCleared = 0;

  // Reserve matched players' portraits first so new players cannot steal them.
  for (const { i } of order) {
    const mm = match.matches.get(i);
    if (mm) {
      const p = getInt(m26Play[mm.m26Index], 'PSXP');
      if (p) usedPsxp.add(p);
    }
  }

  for (const { i, pgid } of order) {
    if (seenPgid.has(pgid)) {
      duplicatePgids.push(pgid);
      continue;
    }
    seenPgid.add(pgid);
    const srcRow = m27Play[i];
    const mm = match.matches.get(i);
    const baseRow = mm ? m26Play[mm.m26Index] : undefined;
    const label = `${getStr(srcRow, 'PFNA')} ${getStr(srcRow, 'PLNA')} (#${pgid})`;
    const out = restrictToSchema(srcRow, playFields, playSchema, strippedCounts);
    const pos = getInt(out, 'PPOS');

    if (baseRow) {
      m26PgidToOut.set(getInt(baseRow, 'PGID'), pgid);
      for (const f of [...restoreFields, ...HEAD_FIELDS.filter((h) => playFields.has(h))]) {
        const v = baseRow.get(f);
        if (v) out.set(f, cloneValue(v));
        else out.delete(f);
      }
      if (getInt(out, 'PSXP')) portraitStats.keptFromM26++;
    } else {
      newPlayerNames.push(label);
      for (const f of restoreFields) {
        if (f === 'PSXP' || f === 'ISCN') continue;
        setInt(out, f, positionalDefault(pos, f));
      }
      const psxp = getInt(srcRow, 'PSXP');
      if (psxp && validPsxp.has(psxp) && !usedPsxp.has(psxp)) {
        usedPsxp.add(psxp);
        portraitStats.keptFromM27++;
      } else {
        if (psxp) portraitStats.reset++;
        setInt(out, 'PSXP', 0);
      }
    }

    if (contractsFromPlct) migrateContract(out, plct.get(pgid), layout, contractStats, label);
    else normalizeInlineContract(out, layout, contractStats, label);

    // ---- visuals ----
    let fields: TdfField[];
    const hasSrcVisual = srcVisuals?.has(pgid) ?? false;
    const m26Gz = baseRow ? m26Blobs.entries.get(getInt(baseRow, 'PGID')) : undefined;
    let fromBase = false;
    let fromLegacy = false;
    if (m26Gz && (mode === 'keep-m26' || !hasSrcVisual)) {
      fields = decodeBlobEntry(m26Gz);
      fromBase = true;
      visualStats.blobsFromM26++;
    } else if (hasSrcVisual) {
      fields = visuals.sanitizeTopLevel(srcVisuals!.get(pgid)!);
      fromLegacy = srcVisuals!.legacy;
      visualStats.blobsFromM27++;
    } else {
      // No visuals at all: borrow a base-roster template from the same position.
      const tmpl = m26Play.find((r) => getInt(r, 'PPOS') === pos && m26Blobs.entries.has(getInt(r, 'PGID'))) ?? m26Play[0];
      fields = decodeBlobEntry(m26Blobs.entries.get(getInt(tmpl, 'PGID'))!);
      visualStats.blobsSynthesized++;
      warnings.push(`${label} had no visual (BLOB) entry; a ${pos ? `position ${pos} ` : ''}template from the base roster was used.`);
    }
    if (!getChvi(fields)) {
      fields = cloneFields(decodeBlobEntry(m26Blobs.entries.values().next().value!));
      visualStats.blobsSynthesized++;
    }
    const chvi = getChvi(fields)!;

    if (!fromBase) {
      if (fromLegacy) visuals.normalizeLegacyChvi(chvi);
      visuals.sanitizeChvi(chvi, new Set(['CNID', 'CJNO', 'GNHD', 'HINC', 'WLBS']));
      visuals.sanitizeLoadouts(chvi, true);
      const baseChvi = m26Gz ? getChvi(decodeBlobEntry(m26Gz)) : undefined;
      if (baseChvi && mode === 'm27-equipment-m26-face') {
        const b = structToRec(baseChvi);
        for (const f of FACE_FIELDS) {
          const v = b.get(f);
          if (v) structSet(chvi, f, cloneValue(v));
          else chvi.fields = chvi.fields.filter((x) => x.tag !== f);
        }
      } else {
        const cur = structToRec(chvi);
        const genr = visuals.fixGenr(getStr(cur, 'GENR'), getInt(cur, 'SKNT'));
        structSet(chvi, 'GENR', { type: 1, value: genr });
        if (catalog.chviKeys.has('GNHD')) {
          structSet(chvi, 'GNHD', { type: 0, value: visuals.gnhdFor(genr) });
          visualStats.gnhdAssigned++;
        }
      }
    }
    // keep identity in sync with PLAY
    const asnmNow = getStr(structToRec(chvi), 'ASNM');
    let asnm = asnmNow;
    if (!catalog.asnm.has(asnmNow)) {
      asnmNotInBase++;
      asnm = canonicalAsnm(getStr(out, 'PFNA'), getStr(out, 'PLNA'), pgid);
      if (asnm !== asnmNow) visualStats.asnmRegenerated++;
      if (getInt(out, 'ISCN') !== 0) {
        iscnCleared++;
        setInt(out, 'ISCN', 0);
      }
    }
    structSet(chvi, 'ASNM', { type: 1, value: asnm });
    structSet(chvi, 'CNID', { type: 0, value: pgid });
    structSet(chvi, 'CFNM', { type: 1, value: getStr(out, 'PFNA') });
    structSet(chvi, 'CLNM', { type: 1, value: getStr(out, 'PLNA') });
    structSet(chvi, 'CJNO', { type: 0, value: getInt(out, 'PJEN') });
    setStr(out, 'PEPS', asnm);

    if (!baseRow) {
      const c = structToRec(chvi);
      let genr = getStr(c, 'GENR');
      if (genericPortraits && getInt(out, 'PSXP') === 0) {
        const gp = findGenericPortrait(genr, pgid);
        if (gp) {
          // If we matched a nearby M26 generic head (same skin/hair/beard), sync GENR & GNHD so 3D head and 2D portrait match 1-to-1.
          if (!gp.exact && catalog.genr.has(gp.matchedHead)) {
            genr = gp.matchedHead;
            structSet(chvi, 'GENR', { type: 1, value: genr });
            if (catalog.chviKeys.has('GNHD')) {
              structSet(chvi, 'GNHD', { type: 0, value: visuals.gnhdFor(genr) });
            }
          }
          setInt(out, 'PSXP', gp.psxp);
          portraitStats.genericAssigned++;
        }
      }
      const c2 = structToRec(chvi);
      if (playFields.has('PGHE')) setInt(out, 'PGHE', getInt(c2, 'GNHD'));
      if (playFields.has('PSKI')) {
        setInt(out, 'PSKI', modeOf(pskiByGenr.get(genr)) ?? modeOf(pskiBySknt.get(getInt(c2, 'SKNT'))) ?? positionalDefault(pos, 'PSKI'));
      }
    } else if (genericPortraits && getInt(out, 'PSXP') === 0) {
      const gp = findGenericPortrait(getStr(structToRec(chvi), 'GENR'), pgid);
      if (gp) {
        setInt(out, 'PSXP', gp.psxp);
        portraitStats.genericAssigned++;
      }
    }

    for (const f of neverZeroFields) {
      if (getInt(out, f) !== 0) continue;
      const fill = (baseRow ? getInt(baseRow, f) : 0) || positionalDefault(pos, f);
      if (fill === 0) continue;
      setInt(out, f, fill);
      fieldsZeroFilled[f] = (fieldsZeroFilled[f] ?? 0) + 1;
    }

    clamper.apply('PLAY', out, playSchema, label);
    outPlay.push(out);

    chvi.fields.sort((a, b) => compareTags(a.tag, b.tag));
    for (const f of fields) omitDefaultsDeep(f.value);
    outBlob.set(pgid, encodeBlobEntry(fields));
  }

  // ---- 4. other tables --------------------------------------------------------------------
  const validPgids = new Set(outPlay.map((r) => getInt(r, 'PGID')));
  const tableStripped: Record<string, string[]> = { PLAY: strippedPlayFields };
  const simpleTable = (name: string, rows: Rec[], filter?: (r: Rec) => boolean) => {
    const schema = m26Schema.tables.get(name);
    const allowed = fieldSetOf(schema);
    const stripped = new Map<string, number>();
    const out: Rec[] = [];
    let dropped = 0;
    for (const r of rows) {
      if (filter && !filter(r)) {
        dropped++;
        continue;
      }
      const o = schema ? restrictToSchema(r, allowed, schema, stripped) : new Map([...r].map(([k, v]) => [k, cloneValue(v)] as [string, TdfValue]));
      clamper.apply(name, o, schema, `${name} row ${out.length}`);
      out.push(o);
    }
    tableStripped[name] = [...stripped.keys()].sort();
    return { rows: out, dropped };
  };

  const dcht = simpleTable('DCHT', rowsAsRecs(m27, 'DCHT'), (r) => validPgids.has(getInt(r, 'PGID')));
  // Madden 24 rosters have no DFTP table: keep the base roster's draft picks so M26 always gets one.
  const dftpFromBase = getTableRows(m27, 'DFTP') === undefined && getTableRows(m26, 'DFTP') !== undefined;
  const dftp = simpleTable('DFTP', rowsAsRecs(dftpFromBase ? m26 : m27, 'DFTP'));
  if (dftpFromBase) tableStripped.DFTP = [];
  const team = simpleTable('TEAM', rowsAsRecs(m27, 'TEAM'));
  // TEAM fields that only exist in M26 (e.g. TMAN for M24 / M25 sources): copy them from the base team.
  const teamFieldsFilled: Record<string, number> = {};
  {
    const srcTeamFields = fieldSetOf(m27Schema.tables.get('TEAM'));
    const m26OnlyTeamFields = [...fieldSetOf(m26Schema.tables.get('TEAM'))].filter((f) => !srcTeamFields.has(f));
    if (m26OnlyTeamFields.length) {
      const baseTeams = new Map(rowsAsRecs(m26, 'TEAM').map((r) => [getInt(r, 'TGID'), r]));
      for (const r of team.rows) {
        const b = baseTeams.get(getInt(r, 'TGID'));
        if (!b) continue;
        for (const f of m26OnlyTeamFields) {
          const v = b.get(f);
          if (!v || r.has(f)) continue;
          r.set(f, cloneValue(v));
          teamFieldsFilled[f] = (teamFieldsFilled[f] ?? 0) + 1;
        }
      }
    }
  }

  // PLGS: preserved from the base roster; PGIDs remapped to the matched M27 player.
  let plgs: { rows: Rec[]; dropped: number; remapped: number } | undefined;
  if (getTableRows(m26, 'PLGS')) {
    let remapped = 0;
    const rows: Rec[] = [];
    let dropped = 0;
    for (const r of rowsAsRecs(m26, 'PLGS')) {
      const old = getInt(r, 'PGID');
      const mapped = m26PgidToOut.get(old);
      if (mapped === undefined) {
        dropped++;
        continue;
      }
      if (mapped !== old) {
        setInt(r, 'PGID', mapped);
        remapped++;
      }
      rows.push(r);
    }
    plgs = { rows, dropped, remapped };
  }

  let injy: { rows: Rec[]; dropped: number } | undefined;
  const injuryInfo = { requested: includeInjuries, included: false, rows: 0, dropped: 0, sourceRows: getTableRows(m27, 'INJY')?.length ?? 0 };
  if (includeInjuries) {
    const srcRows = rowsAsRecs(m27, 'INJY');
    if (srcRows.length === 0) {
      warnings.push('includeInjuries was requested but the source roster has no INJY table.');
    } else {
      const teamOf = new Map(outPlay.map((r) => [getInt(r, 'PGID'), getInt(r, 'TGID')]));
      injy = simpleTable('INJY', srcRows, (r) => teamOf.has(getInt(r, 'PGID')) && (!r.has('TGID') || teamOf.get(getInt(r, 'PGID')) === getInt(r, 'TGID')));
      injuryInfo.included = true;
      injuryInfo.rows = injy.rows.length;
      injuryInfo.dropped = injy.dropped;
      if (!m26Schema.tables.has('INJY')) {
        warnings.push('INJY was included on request, but the Madden 26 base roster has no INJY table, so its schema could not be validated against M26.');
      }
    }
  }

  // ---- 5. assemble ------------------------------------------------------------------------
  const outFields: TdfField[] = [];
  // BLOB: reuse the base container (TREF etc.), swap in the new BLBM map.
  const blobTop = cloneValue(m26.fields.find((f) => f.tag === 'BLOB')!.value);
  const blobDoc: TdbDocument = { fields: [{ tag: 'BLOB', value: blobTop }] };
  const outBlobTable = getBlobTable(blobDoc)!;
  outBlobTable.map.entries = [...outBlob.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([k, v]) => [{ type: 0, value: k }, { type: 2, value: v }] as [TdfValue, TdfValue]);
  outFields.push({ tag: 'BLOB', value: blobTop });

  const toList = (rows: Rec[]) => makeStructList(rows.map((r) => recToStruct(r, { omitDefaults: true })));
  outFields.push({ tag: 'DCHT', value: toList(dcht.rows) });
  outFields.push({ tag: 'DFTP', value: toList(dftp.rows) });
  if (injy) outFields.push({ tag: 'INJY', value: toList(injy.rows) });
  outFields.push({ tag: 'PLAY', value: toList(outPlay) });
  if (plgs) outFields.push({ tag: 'PLGS', value: toList(plgs.rows) });
  outFields.push({ tag: 'TEAM', value: toList(team.rows) });
  outFields.sort((a, b) => compareTags(a.tag, b.tag));

  const data = writeTdb2({ fields: outFields });
  const outputBuffer = writeFbchunks(data, {
    templateHeader: base.header.raw,
    year: 2026,
    timestamp: options.timestamp === false ? undefined : options.timestamp instanceof Date ? options.timestamp : new Date(),
    name: options.rosterName,
  });

  // ---- 6. verify --------------------------------------------------------------------------
  const verify = readFbchunks(outputBuffer);
  if (!verify.checksumValid || !verify.sizeValid) throw new ConversionError('Internal error: output roster failed container verification');
  if (duplicatePgids.length) warnings.push(`Source roster has duplicate PGIDs (kept first occurrence): ${duplicatePgids.slice(0, 10).join(', ')}`);
  for (const rec of clamper.list()) warnings.push(`${rec.table}.${rec.field}: ${rec.count} value(s) above the Madden 26 limit ${rec.max} were clamped.`);
  if (contractStats.yearsClamped) warnings.push(`${contractStats.yearsClamped} contract(s) longer than ${Math.min(layout.salaryYears, layout.bonusYears)} years were shortened.`);

  const droppedTables = m27.fields.map((f) => f.tag).filter((t) => !outFields.some((o) => o.tag === t));
  const report: ConversionReport = {
    generatedAt: new Date().toISOString(),
    durationMs: Date.now() - started,
    options: { matchedVisualMode: mode, includeInjuries, genericPortraits },
    source: {
      game: gameFromYear(src.header.year),
      year: src.header.year,
      rosterName: src.header.name,
      checksumValid: src.checksumValid,
      players: m27Play.length,
      visualTable: srcVisuals?.kind ?? null,
      contractSource: contractsFromPlct ? 'PLCT' : 'PLAY',
      tables: Object.fromEntries([...m27.fields].map((f) => [f.tag, m27Schema.rowCounts.get(f.tag) ?? 1])),
    },
    base: {
      game: gameFromYear(base.header.year),
      year: base.header.year,
      rosterName: base.header.name,
      checksumValid: base.checksumValid,
      players: m26Play.length,
      tables: Object.fromEntries([...m26.fields].map((f) => [f.tag, m26Schema.rowCounts.get(f.tag) ?? 1])),
    },
    output: {
      game: gameFromYear(2026),
      year: verify.header.year,
      rosterName: verify.header.name,
      fileSize: outputBuffer.length,
      headerSize: HEADER_SIZE,
      decompressedSize: verify.data.length,
      compressedSize: verify.compressedLength,
      checksum: `0x${verify.header.checksum.toString(16).toUpperCase().padStart(8, '0')}`,
      checksumValid: verify.checksumValid,
      players: outPlay.length,
      blobEntries: outBlob.size,
      tables: Object.fromEntries(outFields.map((f) => [f.tag, f.value.type === 4 ? f.value.items.length : outBlob.size])),
    },
    tables: {
      emitted: outFields.map((f) => f.tag),
      droppedFromSource: droppedTables,
      fieldsStripped: tableStripped,
      fieldsRestoredFromBase: restoreFields,
      fieldsZeroFilled,
    },
    players: {
      sourcePlayers: m27Play.length,
      outputPlayers: outPlay.length,
      matched: match.matches.size,
      matchedBy: { ...match.counts },
      newPlayers: newPlayerNames.length,
      newPlayerExamples: newPlayerNames.slice(0, 25),
      basePlayersNotInSource: match.unmatchedM26.length,
      pgidCollisions: match.collisions.length,
      pgidCollisionExamples: match.collisions.slice(0, 50),
      duplicatePgidsSkipped: duplicatePgids.length,
    },
    contracts: contractStats,
    portraits: portraitStats,
    visuals: {
      ...visualStats,
      asnmNotInBase,
      iscnCleared,
    },
    depthChart: { kept: dcht.rows.length, droppedOrphans: dcht.dropped },
    draftPicks: { kept: dftp.rows.length, fromBase: dftpFromBase },
    teams: { kept: team.rows.length, fieldsFilledFromBase: teamFieldsFilled },
    legends: plgs ? { kept: plgs.rows.length, dropped: plgs.dropped, remapped: plgs.remapped } : null,
    injuries: injuryInfo,
    clamped: clamper.list(),
    warnings,
  };
  return { outputBuffer, report };
}
