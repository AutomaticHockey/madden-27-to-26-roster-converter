import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFbchunks, crc32Bzip2, HEADER_SIZE } from '../src/fbchunks/index.ts';
import { parseTdb2 } from '../src/tdb2/reader.ts';
import { writeTdb2 } from '../src/tdb2/writer.ts';
import { getInt, getStr, getTableRows, structToRec, type Rec } from '../src/tdb2/record.ts';
import type { TdbDocument, TdfStruct, TdfValue } from '../src/tdb2/types.ts';
import { convertRoster, type ConversionReport } from '../src/converter/convert.ts';
import { GENERIC_PORTRAIT_IDS } from '../src/converter/genericPortraits.ts';
import { decodeBlobEntry, getBlobTable, getChvi } from '../src/converter/blob.ts';
import { bitWidthMax, extractRosterSchema, extractVisualCatalog, type VisualCatalog } from '../src/converter/schema.ts';
import { inspectRoster } from '../src/converter/inspect.ts';
import { readM26, readM27, skipReason } from './helpers.ts';

const structs = (v: TdfValue | undefined): TdfStruct[] => (v?.type === 4 ? v.items.filter((i): i is TdfStruct => i.type === 3) : []);

interface Converted {
  buffer: Buffer;
  report: ConversionReport;
  doc: TdbDocument;
  play: Rec[];
}

function convertAndReparse(opts: Parameters<typeof convertRoster>[2]): Converted {
  const { outputBuffer, report } = convertRoster(readM27(), readM26(), opts);
  // Re-parse the output from scratch (no shared state with the converter).
  const f = readFbchunks(Buffer.from(outputBuffer));
  const doc = parseTdb2(f.data);
  return { buffer: outputBuffer, report, doc, play: (getTableRows(doc, 'PLAY') ?? []).map(structToRec) };
}

describe('end-to-end: ROSTER-JAEGER (M27) + ROSTER-Official (M26) -> M26', { skip: skipReason }, () => {
  let out: Converted;
  let base: TdbDocument;
  let catalog: VisualCatalog;
  let baseSchema: ReturnType<typeof extractRosterSchema>;

  before(() => {
    out = convertAndReparse({ timestamp: new Date(2026, 11, 3, 12, 0, 0) });
    base = parseTdb2(readFbchunks(readM26()).data);
    catalog = extractVisualCatalog(base);
    baseSchema = extractRosterSchema(base);
  });

  it('produces a valid FBCHUNKS container for Madden 26', () => {
    const buf = out.buffer;
    assert.equal(buf.length, 6_291_530);
    assert.equal(buf.toString('latin1', 0, 8), 'FBCHUNKS');
    const f = readFbchunks(buf);
    assert.equal(f.header.year, 2026);
    assert.equal(buf.readUInt16LE(0x16), 2026);
    assert.equal(f.header.decompressedSize, f.data.length);
    assert.equal(buf.readUInt32LE(0x1a), crc32Bzip2(f.data));
    assert.ok(f.checksumValid);
    assert.ok(f.sizeValid);
    assert.equal(f.nonZeroPadding, 0);
    // Header bytes other than size / checksum / timestamp come from the M26 base roster.
    const baseHdr = readM26().subarray(0, HEADER_SIZE);
    for (const [s, e] of [[0, 0x12], [0x16, 0x1a], [0x1e, 0x22], [0x2e, HEADER_SIZE]]) {
      assert.ok(buf.subarray(s, e).equals(baseHdr.subarray(s, e)), `header bytes ${s}..${e} match M26 base`);
    }
    assert.deepEqual(f.header.timestamp, { year: 2026, month: 12, day: 3, hour: 12, minute: 0, second: 0 });
    assert.equal(inspectRoster(buf).game, 'Madden 26');
  });

  it('output TDB2 round-trips byte-identically', () => {
    const { data } = readFbchunks(out.buffer);
    assert.ok(writeTdb2(out.doc).equals(data));
  });

  it('emits only whitelisted tables and no M27-only tables', () => {
    const tags = out.doc.fields.map((f) => f.tag);
    assert.deepEqual(tags, ['BLOB', 'DCHT', 'DFTP', 'PLAY', 'PLGS', 'TEAM']);
    for (const t of ['PRSN', 'PLCT', 'INJY']) assert.ok(!tags.includes(t), `${t} must not be present`);
  });

  it('contains no M27-only fields and only M26 fields with M26 types', () => {
    for (const table of ['PLAY', 'TEAM', 'DCHT', 'DFTP', 'PLGS']) {
      const schema = baseSchema.tables.get(table)!;
      for (const row of getTableRows(out.doc, table) ?? []) {
        for (const f of row.fields) {
          assert.ok(schema.has(f.tag), `${table}.${f.tag} is not an M26 field`);
          assert.equal(f.value.type, schema.get(f.tag)!.type, `${table}.${f.tag} type`);
        }
      }
    }
    for (const r of out.play) assert.ok(!r.has('PLCE'));
    for (const r of getTableRows(out.doc, 'TEAM') ?? []) assert.ok(!r.fields.some((f) => f.tag === 'TPST'));
  });

  it('every PLAY record has the M26 fields every base record has (TR*, PGHE, ...), plus valid contracts', () => {
    const schema = baseSchema.tables.get('PLAY')!;
    const baseCount = baseSchema.rowCounts.get('PLAY')!;
    const alwaysPresent = [...schema].filter(([, s]) => s.count === baseCount).map(([k]) => k);
    for (const req of ['PGHE', 'TRBH', 'TRBR', 'TRCB', 'TRCL', 'TRDO', 'TRDS', 'TRFB', 'TRFK', 'TRFY', 'TRHM', 'TRJR', 'TRSB', 'TRSW', 'TRTA', 'TRTL', 'TRTS', 'TRWU']) {
      assert.ok(alwaysPresent.includes(req), `${req} is mandatory in M26`);
    }
    const plct = new Map((getTableRows(parseTdb2(readFbchunks(readM27()).data), 'PLCT') ?? []).map((r) => [getInt(structToRec(r), 'PGID'), structToRec(r)]));
    for (const r of out.play) {
      const who = `${getStr(r, 'PFNA')} ${getStr(r, 'PLNA')} #${getInt(r, 'PGID')}`;
      for (const f of alwaysPresent) assert.ok(r.has(f), `${who} lacks ${f}`);
      assert.ok(getInt(r, 'PGHE') > 0, `${who} PGHE`);
      for (const f of ['PSKI', 'PSTY']) {
        const allowed = schema.get(f)!.values!;
        const v = getInt(r, f);
        assert.ok(v === 0 || allowed.has(v), `${who} ${f}=${v}`);
      }
      // Contracts rebuilt from PLCT, consistent with M26 invariants.
      const pcon = getInt(r, 'PCON');
      const c = plct.get(getInt(r, 'PGID'));
      assert.equal(pcon, c ? Math.min(getInt(c, 'PCON'), 7) : 0, `${who} PCON`);
      assert.equal(getInt(r, 'PCYL'), pcon);
      assert.equal(getInt(r, 'PVCO'), pcon);
      let sa = 0;
      let sb = 0;
      for (let i = 0; i < 7; i++) {
        sa += getInt(r, `PSA${i}`);
        sb += getInt(r, `PSB${i}`);
        if (i >= pcon) assert.equal(getInt(r, `PSA${i}`), 0, `${who} PSA${i} beyond contract`);
      }
      assert.equal(getInt(r, 'PTSA'), sa);
      assert.equal(getInt(r, 'PVTS'), sa);
      assert.equal(getInt(r, 'PSBO'), sb);
      assert.equal(getInt(r, 'PVSB'), sb);
      if (pcon > 0) assert.equal(getInt(r, 'PCSA'), getInt(r, 'PSA0') + getInt(r, 'PSB0'));
    }
  });

  it('no integer exceeds an M26 bit-width limit (e.g. PCYL <= 7, TRV* <= 1023)', () => {
    for (const table of ['PLAY', 'TEAM', 'DCHT', 'DFTP']) {
      const schema = baseSchema.tables.get(table)!;
      for (const row of getTableRows(out.doc, table) ?? []) {
        for (const f of row.fields) {
          const max = bitWidthMax(schema.get(f.tag));
          if (max !== undefined && f.value.type === 0) assert.ok(f.value.value <= max, `${table}.${f.tag}=${f.value.value} > ${max}`);
        }
      }
    }
  });

  it('has zero duplicate PGIDs and a BLOB entry for every player', () => {
    const pgids = out.play.map((r) => getInt(r, 'PGID'));
    assert.equal(new Set(pgids).size, pgids.length);
    assert.equal(pgids.length, 3041);
    const blob = getBlobTable(out.doc)!;
    assert.deepEqual([...blob.entries.keys()].sort((a, b) => a - b), [...pgids].sort((a, b) => a - b));
  });

  it('every BLOB entry parses and uses only M26 slots, assets, keys and heads', () => {
    const blob = getBlobTable(out.doc)!;
    const playBy = new Map(out.play.map((r) => [getInt(r, 'PGID'), r]));
    const baseBlobs = getBlobTable(base)!;
    const baseNoGnhd = new Set<string>();
    for (const gz of baseBlobs.entries.values()) {
      const c = getChvi(decodeBlobEntry(gz))!;
      if (!c.fields.some((f) => f.tag === 'GNHD')) baseNoGnhd.add(getStr(structToRec(c), 'ASNM'));
    }
    const m27OnlySlots = [71, 72, 94, 107, 112, 113, 124, 128, 140, 145];
    for (const [pgid, gz] of blob.entries) {
      const fields = decodeBlobEntry(gz);
      for (const f of fields) assert.ok(catalog.topLevelTags.has(f.tag), `top-level ${f.tag}`);
      const chvi = getChvi(fields);
      assert.ok(chvi, `CHVI for ${pgid}`);
      const c = structToRec(chvi);
      for (const k of c.keys()) assert.ok(catalog.chviKeys.has(k), `CHVI.${k}`);
      assert.equal(getInt(c, 'CNID'), pgid);
      const p = playBy.get(pgid)!;
      assert.equal(getStr(c, 'CFNM'), getStr(p, 'PFNA'));
      assert.equal(getStr(c, 'CLNM'), getStr(p, 'PLNA'));
      assert.equal(getInt(c, 'CJNO'), getInt(p, 'PJEN'));
      assert.equal(getStr(c, 'ASNM'), getStr(p, 'PEPS'));
      assert.ok(c.has('GNHD') || baseNoGnhd.has(getStr(c, 'ASNM')), `GNHD for ${pgid}`);
      assert.ok(catalog.genr.has(getStr(c, 'GENR')), `GENR ${getStr(c, 'GENR')}`);
      for (const k of ['USKT', 'BTYP', 'SKNT']) {
        const allowed = catalog.chviIntValues.get(k)!;
        if (c.has(k)) assert.ok(allowed.has(getInt(c, k)), `CHVI.${k}=${getInt(c, k)}`);
      }
      const louts = structs(c.get('LOUT'));
      assert.ok(louts.length > 0);
      for (const lo of louts) {
        for (const f of lo.fields) assert.ok(catalog.loutKeys.has(f.tag), `LOUT.${f.tag}`);
        for (const pin of structs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
          const pr = structToRec(pin);
          for (const k of pr.keys()) assert.ok(catalog.pinsKeys.has(k), `PINS.${k}`);
          const slot = getInt(pr, 'SLOT');
          assert.ok(catalog.slots.has(slot), `slot ${slot} for ${pgid}`);
          assert.ok(!m27OnlySlots.includes(slot));
          const itan = getStr(pr, 'ITAN');
          if (itan) assert.ok(catalog.slots.get(slot)!.has(itan), `ITAN ${itan} invalid for slot ${slot} (${pgid})`);
        }
      }
    }
  });

  it('every DCHT entry references a PLAY PGID', () => {
    const pgids = new Set(out.play.map((r) => getInt(r, 'PGID')));
    const dcht = getTableRows(out.doc, 'DCHT')!;
    assert.ok(dcht.length > 0);
    for (const r of dcht) assert.ok(pgids.has(getInt(structToRec(r), 'PGID')));
    for (const r of getTableRows(out.doc, 'PLGS') ?? []) assert.ok(pgids.has(getInt(structToRec(r), 'PGID')));
  });

  it('portraits are valid M26 portraits (real photos unique, generic 3D heads valid)', () => {
    const valid = new Set((getTableRows(base, 'PLAY') ?? []).map((r) => getInt(structToRec(r), 'PSXP')));
    const seenReal = new Set<number>();
    let genericCount = 0;
    for (const r of out.play) {
      const p = getInt(r, 'PSXP');
      assert.ok(p === 0 || valid.has(p) || GENERIC_PORTRAIT_IDS.has(p), `PSXP ${p}`);
      if (GENERIC_PORTRAIT_IDS.has(p)) {
        genericCount++;
      } else if (p) {
        assert.ok(!seenReal.has(p), `PSXP ${p} reused`);
        seenReal.add(p);
      }
    }
    assert.ok(genericCount > 300, `expected >300 generic 3D portraits, got ${genericCount}`);
  });

  it('matched players keep their M26 visuals, names synced from M27', () => {
    const r = out.report;
    assert.ok(r.players.matched > 2600, `matched ${r.players.matched}`);
    assert.equal(r.players.matched + r.players.newPlayers, r.players.outputPlayers);
    assert.equal(r.visuals.blobsFromM26, r.players.matched);
    assert.equal(r.visuals.blobsFromM27, r.players.newPlayers);
    const heyward = out.play.find((p) => getInt(p, 'PGID') === 10698)!;
    assert.equal(getStr(heyward, 'PFNA'), 'Cam');
    assert.equal(getStr(heyward, 'PEPS'), 'HeywardCameron_10698');
  });

  it('reports the conversion', () => {
    const r = out.report;
    assert.deepEqual(r.tables.droppedFromSource.sort(), ['INJY', 'PLCT', 'PRSN']);
    assert.deepEqual(r.tables.fieldsStripped.PLAY, ['PLCE']);
    assert.deepEqual(r.tables.fieldsStripped.TEAM, ['TPST']);
    assert.equal(r.contracts.fromPlct, 2113);
    assert.equal(r.contracts.yearsClamped, 1);
    assert.equal(r.output.fileSize, 6_291_530);
    assert.ok(r.output.checksumValid);
    assert.ok(r.players.pgidCollisions > 0);
  });
});

describe('end-to-end options', { skip: skipReason }, () => {
  it("'m27-equipment-m26-face' keeps M26 faces and only valid M27 gear", () => {
    const out = convertAndReparse({ matchedVisualMode: 'm27-equipment-m26-face', timestamp: false });
    const base = parseTdb2(readFbchunks(readM26()).data);
    const catalog = extractVisualCatalog(base);
    assert.equal(out.report.visuals.blobsFromM27, out.report.players.outputPlayers);
    const blob = getBlobTable(out.doc)!;
    const baseByAsnm = new Map<string, Rec>();
    for (const gz of getBlobTable(base)!.entries.values()) {
      const c = structToRec(getChvi(decodeBlobEntry(gz))!);
      baseByAsnm.set(getStr(c, 'ASNM'), c);
    }
    let faceKept = 0;
    for (const gz of blob.entries.values()) {
      const c = structToRec(getChvi(decodeBlobEntry(gz))!);
      assert.ok(catalog.genr.has(getStr(c, 'GENR')));
      const b = baseByAsnm.get(getStr(c, 'ASNM'));
      if (b) {
        assert.equal(getStr(c, 'GENR'), getStr(b, 'GENR'));
        assert.equal(getInt(c, 'GNHD'), getInt(b, 'GNHD'));
        faceKept++;
      }
      for (const lo of structs(c.get('LOUT')))
        for (const pin of structs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
          const pr = structToRec(pin);
          const itan = getStr(pr, 'ITAN');
          if (itan) assert.ok(catalog.slots.get(getInt(pr, 'SLOT'))?.has(itan), itan);
        }
    }
    assert.ok(faceKept >= out.report.players.matched - 5, `faces kept ${faceKept}`);
    assert.deepEqual(readFbchunks(out.buffer).header.timestamp, readFbchunks(readM26()).header.timestamp);
  });

  it('includeInjuries carries over INJY rows for players in the output', () => {
    const out = convertAndReparse({ includeInjuries: true });
    const injy = getTableRows(out.doc, 'INJY');
    assert.ok(injy && injy.length > 0);
    const pgids = new Set(out.play.map((r) => getInt(r, 'PGID')));
    for (const r of injy) assert.ok(pgids.has(getInt(structToRec(r), 'PGID')));
    assert.ok(out.report.injuries.included);
    assert.ok(!out.doc.fields.some((f) => f.tag === 'PLCT' || f.tag === 'PRSN'));
  });

  it('rejects a non-M26 base roster', () => {
    assert.throws(() => convertRoster(readM27(), readM27()), /Madden 26/);
  });
});
