import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFbchunks, crc32Bzip2 } from '../src/fbchunks/index.ts';
import { parseTdb2 } from '../src/tdb2/reader.ts';
import { writeTdb2 } from '../src/tdb2/writer.ts';
import { getInt, getStr, getTableRows, structToRec, type Rec } from '../src/tdb2/record.ts';
import type { TdbDocument, TdfStruct, TdfValue } from '../src/tdb2/types.ts';
import { convertRoster, type ConversionReport } from '../src/converter/convert.ts';
import { GENERIC_PORTRAIT_IDS } from '../src/converter/genericPortraits.ts';
import { decodeBlobEntry, getBlobTable, getChvi, getSourceVisuals, wrapChvi } from '../src/converter/blob.ts';
import { extractRosterSchema, extractVisualCatalog, loadoutSignature, type VisualCatalog } from '../src/converter/schema.ts';
import { LEGACY_SLOT_REMAP } from '../src/converter/visuals.ts';
import { inspectRoster } from '../src/converter/inspect.ts';
import { outputFilename } from '../src/server.ts';
import { M24_PATH, M25_PATH, legacySkipReason, readM26, readRoster } from './helpers.ts';

const structs = (v: TdfValue | undefined): TdfStruct[] => (v?.type === 4 ? v.items.filter((i): i is TdfStruct => i.type === 3) : []);
const CONTRACT_FIELDS = ['PCON', 'PCYL', 'PVCO', 'PTSA', 'PVTS', 'PSBO', 'PVSB', 'PCSA', ...[0, 1, 2, 3, 4, 5, 6].flatMap((i) => [`PSA${i}`, `PSB${i}`])];
const pinsBySlot = (chvi: Rec, ldSig: string): Map<number, string> => {
  const out = new Map<number, string>();
  for (const lo of structs(chvi.get('LOUT'))) {
    const sig = loadoutSignature({ type: 3, fields: lo.fields.filter((f) => !(f.value.type === 0 && f.value.value === 0) && ['LDCT', 'LDTY', 'PINS'].includes(f.tag)) });
    if (sig !== ldSig) continue;
    for (const pin of structs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
      const pr = structToRec(pin);
      out.set(getInt(pr, 'SLOT'), getStr(pr, 'ITAN'));
    }
  }
  return out;
};

interface Case {
  name: string;
  path: string;
  year: number;
  visualTable: 'CVPM' | 'PLEX';
  players: number;
  dftpFromBase: boolean;
  strippedPlay: string[];
}

const CASES: Case[] = [
  { name: 'Madden 24', path: M24_PATH, year: 2024, visualTable: 'CVPM', players: 3177, dftpFromBase: true, strippedPlay: ['TRCT', 'TRDP', 'TRFP', 'TRIC', 'TRPB', 'TRSC', 'TRSP', 'TRTR', 'TSPM', 'PJER', 'PHLM'] },
  { name: 'Madden 25', path: M25_PATH, year: 2025, visualTable: 'PLEX', players: 3045, dftpFromBase: false, strippedPlay: ['TRCT', 'TRFP', 'TRIC', 'TRPB', 'TRSC', 'TRSP', 'TRTR', 'TSPM'] },
];

for (const c of CASES) {
  describe(`end-to-end: ${c.name} ROSTER-Official + M26 ROSTER-Official -> M26`, { skip: legacySkipReason(c.path) }, () => {
    let buffer: Buffer;
    let report: ConversionReport;
    let doc: TdbDocument;
    let play: Rec[];
    let src: TdbDocument;
    let srcPlay: Map<number, Rec>;
    let base: TdbDocument;
    let catalog: VisualCatalog;
    let baseSchema: ReturnType<typeof extractRosterSchema>;

    before(() => {
      const res = convertRoster(readRoster(c.path), readM26(), { timestamp: new Date(2026, 11, 3, 12, 0, 0) });
      buffer = res.outputBuffer;
      report = res.report;
      doc = parseTdb2(readFbchunks(Buffer.from(buffer)).data);
      play = (getTableRows(doc, 'PLAY') ?? []).map(structToRec);
      src = parseTdb2(readFbchunks(readRoster(c.path)).data);
      srcPlay = new Map((getTableRows(src, 'PLAY') ?? []).map((r) => structToRec(r)).map((r) => [getInt(r, 'PGID'), r]));
      base = parseTdb2(readFbchunks(readM26()).data);
      catalog = extractVisualCatalog(base);
      baseSchema = extractRosterSchema(base);
    });

    it('the source parses cleanly and is recognised', () => {
      const f = readFbchunks(readRoster(c.path));
      assert.equal(f.header.year, c.year);
      assert.ok(f.checksumValid && f.sizeValid);
      const info = inspectRoster(readRoster(c.path));
      assert.equal(info.game, c.name);
      assert.equal(info.detectedRole, c.year === 2024 ? 'm24-source' : 'm25-source');
      assert.equal(info.blobEntries, c.players);
      const vis = getSourceVisuals(src)!;
      assert.equal(vis.kind, c.visualTable);
      assert.ok(vis.legacy);
      const first = vis.get(getInt([...srcPlay.values()][0], 'PGID'))!;
      assert.deepEqual(first.map((f) => f.tag), ['CHAN', 'CHVI']);
    });

    it('produces a valid 6,291,530-byte Madden 26 FBCHUNKS container', () => {
      assert.equal(buffer.length, 6_291_530);
      const f = readFbchunks(buffer);
      assert.equal(f.header.year, 2026);
      assert.equal(buffer.readUInt16LE(0x16), 2026);
      assert.equal(buffer.readUInt32LE(0x1a), crc32Bzip2(f.data));
      assert.ok(f.checksumValid);
      assert.ok(f.sizeValid);
      assert.equal(inspectRoster(buffer).game, 'Madden 26');
      assert.equal(report.output.fileSize, 6_291_530);
      assert.equal(report.source.year, c.year);
      assert.equal(report.source.visualTable, c.visualTable);
      assert.equal(report.source.contractSource, 'PLAY');
      assert.ok(!report.warnings.some((w) => /header year/.test(w)), 'no source-year warning');
    });

    it('output TDB2 round-trips byte-identically', () => {
      assert.ok(writeTdb2(doc).equals(readFbchunks(buffer).data));
    });

    it('emits only M26 tables (no CVPM / PLEX / PLCT / PRSN / INJY)', () => {
      const tags = doc.fields.map((f) => f.tag);
      assert.deepEqual(tags, ['BLOB', 'DCHT', 'DFTP', 'PLAY', 'PLGS', 'TEAM']);
      for (const t of ['CVPM', 'PLEX', 'PLCT', 'PRSN', 'INJY']) assert.ok(!tags.includes(t), `${t} must not be present`);
      assert.ok(report.tables.droppedFromSource.includes(c.visualTable));
    });

    it('contains only M26 fields with M26 types; every always-present M26 PLAY field is present', () => {
      for (const table of ['PLAY', 'TEAM', 'DCHT', 'DFTP', 'PLGS']) {
        const schema = baseSchema.tables.get(table)!;
        for (const row of getTableRows(doc, table) ?? []) {
          for (const f of row.fields) {
            assert.ok(schema.has(f.tag), `${table}.${f.tag} is not an M26 field`);
            assert.equal(f.value.type, schema.get(f.tag)!.type, `${table}.${f.tag} type`);
          }
        }
      }
      for (const f of c.strippedPlay) assert.ok(report.tables.fieldsStripped.PLAY.includes(f), `${f} stripped`);
      const schema = baseSchema.tables.get('PLAY')!;
      const baseCount = baseSchema.rowCounts.get('PLAY')!;
      const alwaysPresent = [...schema].filter(([, s]) => s.count === baseCount).map(([k]) => k);
      for (const r of play) {
        for (const f of alwaysPresent) assert.ok(r.has(f), `#${getInt(r, 'PGID')} lacks ${f}`);
        // TR* (and other single-valued M26 fields) carry the M26 value, not the legacy encoding.
        for (const t of ['TRBH', 'TRCB', 'TRFK', 'TRWU']) assert.equal(getInt(r, t), 1, `${t}`);
        assert.ok(getInt(r, 'PGHE') > 0);
      }
      // M26-only TEAM fields (TMAN) come from the base team.
      const baseTeams = new Map((getTableRows(base, 'TEAM') ?? []).map((r) => structToRec(r)).map((r) => [getInt(r, 'TGID'), r]));
      for (const r of (getTableRows(doc, 'TEAM') ?? []).map(structToRec)) {
        assert.equal(getStr(r, 'TMAN'), getStr(baseTeams.get(getInt(r, 'TGID'))!, 'TMAN'));
      }
    });

    it('keeps every inline contract from the source PLAY rows (not zeroed) and M26 invariants hold', () => {
      const srcWithContract = [...srcPlay.values()].filter((r) => getInt(r, 'PCON') > 0).length;
      assert.ok(srcWithContract > 2000);
      assert.equal(report.contracts.inlineKept, srcWithContract);
      assert.equal(report.contracts.fromPlct, 0);
      assert.equal(report.contracts.inlineKept + report.contracts.noContract, c.players);
      let withContract = 0;
      for (const r of play) {
        const s = srcPlay.get(getInt(r, 'PGID'))!;
        const who = `${getStr(r, 'PFNA')} ${getStr(r, 'PLNA')} #${getInt(r, 'PGID')}`;
        const pcon = getInt(r, 'PCON');
        const pcyl = getInt(r, 'PCYL');
        assert.equal(pcon, Math.min(getInt(s, 'PCON'), 7), `${who} PCON`);
        assert.ok(pcon <= 7);
        let sa = 0;
        let sb = 0;
        for (let i = 0; i < 7; i++) {
          sa += getInt(r, `PSA${i}`);
          sb += getInt(r, `PSB${i}`);
          if (i < pcon) {
            assert.equal(getInt(r, `PSA${i}`), getInt(s, `PSA${i}`), `${who} PSA${i} kept`);
            assert.equal(getInt(r, `PSB${i}`), getInt(s, `PSB${i}`), `${who} PSB${i} kept`);
          } else {
            assert.equal(getInt(r, `PSA${i}`), 0);
            assert.equal(getInt(r, `PSB${i}`), 0);
          }
        }
        assert.equal(getInt(r, 'PTSA'), sa);
        assert.equal(getInt(r, 'PVTS'), sa);
        assert.equal(getInt(r, 'PSBO'), sb);
        assert.equal(getInt(r, 'PVSB'), sb);
        if (pcon === 0) {
          for (const f of CONTRACT_FIELDS.filter((x) => x !== 'PCSA')) assert.equal(getInt(r, f), 0, `${who} ${f}`);
          continue;
        }
        withContract++;
        assert.ok(pcyl >= 1 && pcyl <= pcon, `${who} PCYL ${pcyl}/${pcon}`);
        assert.equal(getInt(r, 'PVCO'), pcon);
        assert.equal(pcyl, getInt(s, 'PCYL'), `${who} PCYL kept`);
        const cur = pcon - pcyl;
        const capHit = getInt(r, `PSA${cur}`) + getInt(r, `PSB${cur}`);
        if (capHit > 0) assert.equal(getInt(r, 'PCSA'), capHit, `${who} PCSA`);
        assert.equal(getInt(r, 'PCSA'), getInt(s, 'PCSA'), `${who} PCSA kept`);
      }
      assert.equal(withContract, srcWithContract);
    });

    it('every player has a BLOB entry and zero duplicate PGIDs', () => {
      const pgids = play.map((r) => getInt(r, 'PGID'));
      assert.equal(pgids.length, c.players);
      assert.equal(new Set(pgids).size, pgids.length);
      const blob = getBlobTable(doc)!;
      assert.deepEqual([...blob.entries.keys()].sort((a, b) => a - b), [...pgids].sort((a, b) => a - b));
      assert.equal(report.players.matched + report.players.newPlayers, c.players);
      assert.equal(report.visuals.blobsFromM26, report.players.matched);
      assert.equal(report.visuals.blobsFromM27, report.players.newPlayers);
      assert.equal(report.visuals.blobsSynthesized, 0);
    });

    it('every BLOB entry parses and uses only M26 slots, assets, keys, loadouts and heads', () => {
      const blob = getBlobTable(doc)!;
      const playBy = new Map(play.map((r) => [getInt(r, 'PGID'), r]));
      const baseNoGnhd = new Set<string>();
      for (const gz of getBlobTable(base)!.entries.values()) {
        const ch = getChvi(decodeBlobEntry(gz))!;
        if (!ch.fields.some((f) => f.tag === 'GNHD')) baseNoGnhd.add(getStr(structToRec(ch), 'ASNM'));
      }
      const requiredSigs = [...catalog.loadoutCounts].filter(([, n]) => n === catalog.entryCount).map(([s]) => s);
      assert.ok(requiredSigs.length >= 2);
      for (const [pgid, gz] of blob.entries) {
        const fields = decodeBlobEntry(gz);
        assert.deepEqual(fields.map((f) => f.tag), ['CHAN', 'CHVI']);
        const ch = structToRec(getChvi(fields)!);
        for (const k of ch.keys()) assert.ok(catalog.chviKeys.has(k), `CHVI.${k}`);
        const p = playBy.get(pgid)!;
        assert.equal(getInt(ch, 'CNID'), pgid);
        assert.equal(getStr(ch, 'CFNM'), getStr(p, 'PFNA'));
        assert.equal(getStr(ch, 'CLNM'), getStr(p, 'PLNA'));
        assert.equal(getInt(ch, 'CJNO'), getInt(p, 'PJEN'));
        assert.equal(getStr(ch, 'ASNM'), getStr(p, 'PEPS'));
        assert.ok(ch.has('GNHD') || baseNoGnhd.has(getStr(ch, 'ASNM')), `GNHD for ${pgid}`);
        assert.ok(catalog.genr.has(getStr(ch, 'GENR')), `GENR ${getStr(ch, 'GENR')}`);
        for (const k of ['USKT', 'BTYP', 'SKNT']) if (ch.has(k)) assert.ok(catalog.chviIntValues.get(k)!.has(getInt(ch, k)), `CHVI.${k}=${getInt(ch, k)}`);
        const louts = structs(ch.get('LOUT'));
        const sigs = louts.map(loadoutSignature);
        for (const s of requiredSigs) assert.ok(sigs.includes(s), `${pgid} lacks loadout ${s}`);
        assert.equal(new Set(sigs).size, sigs.length);
        for (const lo of louts) {
          assert.ok(catalog.loadoutCounts.has(loadoutSignature(lo)));
          for (const f of lo.fields) assert.ok(catalog.loutKeys.has(f.tag), `LOUT.${f.tag}`);
          for (const pin of structs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
            const pr = structToRec(pin);
            for (const k of pr.keys()) assert.ok(catalog.pinsKeys.has(k), `PINS.${k}`);
            const slot = getInt(pr, 'SLOT');
            assert.ok(catalog.slots.has(slot), `slot ${slot} for ${pgid}`);
            const itan = getStr(pr, 'ITAN');
            if (itan) assert.ok(catalog.slots.get(slot)!.has(itan), `ITAN ${itan} invalid for slot ${slot} (${pgid})`);
          }
        }
      }
    });

    it('every player has a valid portrait: unique real M26 photo or generic 3D head (zero silhouettes)', () => {
      const valid = new Set((getTableRows(base, 'PLAY') ?? []).map((r) => getInt(structToRec(r), 'PSXP')));
      const seenReal = new Set<number>();
      let generic = 0;
      for (const r of play) {
        const p = getInt(r, 'PSXP');
        assert.notEqual(p, 0, `#${getInt(r, 'PGID')} has no portrait`);
        if (GENERIC_PORTRAIT_IDS.has(p)) {
          generic++;
          continue;
        }
        assert.ok(valid.has(p), `PSXP ${p}`);
        assert.ok(!seenReal.has(p), `PSXP ${p} reused`);
        seenReal.add(p);
      }
      assert.equal(generic, report.portraits.genericAssigned);
      assert.equal(report.portraits.keptFromM26 + report.portraits.keptFromM27 + report.portraits.genericAssigned, c.players);
    });

    it(`DFTP has 672 rows${c.dftpFromBase ? ' preserved from the M26 base' : ' from the source'}; DCHT has zero orphans`, () => {
      const dftp = getTableRows(doc, 'DFTP')!;
      assert.equal(dftp.length, 672);
      assert.equal(report.draftPicks.fromBase, c.dftpFromBase);
      if (c.dftpFromBase) {
        const baseDftp = getTableRows(base, 'DFTP')!;
        assert.ok(writeTdb2({ fields: [{ tag: 'DFTP', value: { type: 4, elemType: 3, items: dftp } }] }).equals(writeTdb2({ fields: [{ tag: 'DFTP', value: { type: 4, elemType: 3, items: baseDftp } }] })));
      }
      const pgids = new Set(play.map((r) => getInt(r, 'PGID')));
      const dcht = getTableRows(doc, 'DCHT')!;
      assert.ok(dcht.length > 2800);
      for (const r of dcht) assert.ok(pgids.has(getInt(structToRec(r), 'PGID')));
      for (const r of getTableRows(doc, 'PLGS') ?? []) assert.ok(pgids.has(getInt(structToRec(r), 'PGID')));
      assert.equal(report.depthChart.droppedOrphans, 0);
    });

    it("'m27-equipment-m26-face' mode: every player keeps the source gear, moved to M26 slot numbers, all valid", () => {
      const res = convertRoster(readRoster(c.path), readM26(), { matchedVisualMode: 'm27-equipment-m26-face', timestamp: false });
      const d = parseTdb2(readFbchunks(res.outputBuffer).data);
      assert.equal(res.report.visuals.blobsFromM27, c.players);
      assert.ok(res.report.visuals.legacySlotsRemapped > 10 * c.players);
      const vis = getSourceVisuals(src)!;
      const gearSig = [...catalog.loadoutCounts.keys()].find((s) => s.startsWith('LDTY'))!;
      let compared = 0;
      let same = 0;
      for (const [pgid, gz] of getBlobTable(d)!.entries) {
        const ch = structToRec(getChvi(decodeBlobEntry(gz))!);
        assert.ok(catalog.genr.has(getStr(ch, 'GENR')));
        for (const lo of structs(ch.get('LOUT')))
          for (const pin of structs(lo.fields.find((f) => f.tag === 'PINS')?.value)) {
            const pr = structToRec(pin);
            assert.ok(catalog.slots.has(getInt(pr, 'SLOT')));
            const itan = getStr(pr, 'ITAN');
            if (itan) assert.ok(catalog.slots.get(getInt(pr, 'SLOT'))?.has(itan), itan);
          }
        const outPins = pinsBySlot(ch, gearSig);
        const srcPins = pinsBySlot(structToRec(getChvi(vis.get(pgid)!)!), gearSig);
        for (const [legacy, targets] of Object.entries(LEGACY_SLOT_REMAP)) {
          const itan = srcPins.get(Number(legacy));
          if (!itan) continue;
          for (const t of targets) {
            if (!catalog.slots.get(t)?.has(itan)) continue;
            compared++;
            if (outPins.get(t) === itan) same++;
          }
        }
        assert.ok(!outPins.has(61) && !outPins.has(1) && !outPins.has(8), 'no legacy slot numbers left');
      }
      assert.ok(compared > 10 * c.players, `compared ${compared}`);
      assert.equal(same, compared, `legacy gear kept in the M26 slot for ${same}/${compared}`);
    });
  });
}

describe('legacy source helpers', () => {
  it('wrapChvi wraps a bare CHVI struct / field list into the M26 [CHAN, CHVI] layout', () => {
    const chvi: TdfStruct = { type: 3, fields: [{ tag: 'ASNM', value: { type: 1, value: 'DoeJohn_1' } }] };
    const a = wrapChvi(chvi);
    assert.deepEqual(a.map((f) => f.tag), ['CHAN', 'CHVI']);
    assert.deepEqual(a[0].value, { type: 3, fields: [{ tag: 'CHAN', value: { type: 3, fields: [] } }] });
    assert.deepEqual(wrapChvi([{ tag: 'CHVI', value: chvi }]).map((f) => f.tag), ['CHAN', 'CHVI']);
    const bare = wrapChvi(chvi.fields);
    assert.deepEqual(bare.map((f) => f.tag), ['CHAN', 'CHVI']);
    assert.equal(getChvi(bare), bare[1].value);
  });

  it('outputFilename works for M24 / M25 / M27 sources', () => {
    assert.equal(outputFilename('ROSTER-Official'), 'ROSTER-Official_M26');
    assert.equal(outputFilename('ROSTER-Official', 'Madden 24 Classic'), 'ROSTER-Madden_24_Classic');
  });

  it('warns for an unexpected source year (e.g. a Madden 26 roster as source)', { skip: legacySkipReason(M25_PATH) }, () => {
    const { report } = convertRoster(readM26(), readM26(), { timestamp: false });
    assert.ok(report.warnings.some((w) => /header year is 2026/.test(w) && /Madden 24, 25 or 27/.test(w)));
  });
});
