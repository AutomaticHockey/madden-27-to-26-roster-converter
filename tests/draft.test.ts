import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  adjustRatings,
  convertDraftClass,
  draftOutputFilename,
  fitJson,
  inspectDraftClass,
  isAdjustable,
  RATING_CEIL,
  RATING_FLOOR,
} from '../src/draft/convert.ts';
import { DraftClassError, decodeProspectStruct, encodeProspectStruct, readDraftClass, rewriteDraftClass } from '../src/draft/parser.ts';
import {
  M26_BLEND_KEYS,
  M26_DRAFT_HEADER_TEMPLATE,
  M26_DRAFT_HEADS,
  M26_ELEMENT_KEYS,
  M26_LOADOUT_KEYS,
  M26_LOADOUT_SLOTS,
  M26_SLOT_ASSETS,
  M26_TOP_LEVEL_KEYS,
} from '../src/draft/m26Catalog.ts';
import { DRAFT_HEADER_SIZE, M26_LAYOUT, M27_LAYOUT, RATING_NAMES, type DraftClassFile, type DraftConversionReport, type ProspectFields } from '../src/draft/types.ts';
import { GENERIC_HEAD_PORTRAITS, GENERIC_PORTRAIT_IDS } from '../src/converter/genericPortraits.ts';
import { createServer } from '../src/server.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const M26_DRAFT_PATH =
  process.env.M26_DRAFT ?? path.join(process.env.USERPROFILE ?? '', '.t3', 'userdata', 'attachments', '30d76f48-abb9-4cdf-a40b-cffd5139f961-4eecb67b-4ba5-49e0-973e-2956a08c44b2-bin.bin');
const M27_DIR = process.env.M27_DRAFT_DIR ?? path.join(root, 'Madden 27 draft classes');
const M27_NAMES = ['CAREERDRAFT-2027DC', 'CAREERDRAFT-2028DC', 'CAREERDRAFT-2029DC'];
const m27Path = (n: string) => path.join(M27_DIR, n);

const m26Available = fs.existsSync(M26_DRAFT_PATH);
const m27Available = M27_NAMES.every((n) => fs.existsSync(m27Path(n)));
const skipM26 = m26Available ? false : `M26 draft class not found (${M26_DRAFT_PATH}; set M26_DRAFT)`;
const skipM27 = m27Available ? false : `M27 draft classes not found in ${M27_DIR} (set M27_DRAFT_DIR)`;

const cache = new Map<string, Buffer>();
const read = (p: string) => cache.get(p) ?? (cache.set(p, fs.readFileSync(p)), cache.get(p)!);
const FIXED_TS = new Date(2026, 11, 3, 12, 0, 0);

const r = (name: string) => RATING_NAMES.indexOf(name as (typeof RATING_NAMES)[number]);
const M26_RATINGS_START = 81;
const M26_RATINGS_END = M26_RATINGS_START + RATING_NAMES.length; // 140

type Json = Record<string, unknown>;

/** Independent validator of a Madden 26 visuals JSON against the built-in catalog. */
function validateM26Json(text: string): string[] {
  const errs: string[] = [];
  if (Buffer.byteLength(text, 'utf8') >= M26_LAYOUT.jsonSize) errs.push(`too long (${Buffer.byteLength(text)})`);
  let j: Json;
  try {
    j = JSON.parse(text);
  } catch (e) {
    return [`invalid JSON: ${(e as Error).message}`];
  }
  for (const k of Object.keys(j)) if (!M26_TOP_LEVEL_KEYS.includes(k)) errs.push(`top-level key ${k}`);
  if (typeof j.genericHeadName !== 'string' || !(j.genericHeadName in M26_DRAFT_HEADS)) errs.push(`head ${String(j.genericHeadName)}`);
  if (j.bodyType !== undefined && !['Thin', 'Muscular', 'Heavy'].includes(j.bodyType as string)) errs.push(`bodyType ${String(j.bodyType)}`);
  const loadouts = j.loadouts as Json[];
  if (!Array.isArray(loadouts)) return [...errs, 'no loadouts'];
  const sigs = new Set<string>();
  for (const lo of loadouts) {
    for (const k of Object.keys(lo)) if (!M26_LOADOUT_KEYS.includes(k)) errs.push(`loadout key ${k}`);
    const sig = `${(lo.loadoutType as string) ?? ''}|${(lo.loadoutCategory as string) ?? ''}`;
    const slots = M26_LOADOUT_SLOTS[sig];
    if (!slots) errs.push(`loadout ${sig}`);
    if (sigs.has(sig)) errs.push(`duplicate loadout ${sig}`);
    sigs.add(sig);
    for (const el of (lo.loadoutElements as Json[]) ?? []) {
      for (const k of Object.keys(el)) if (!M26_ELEMENT_KEYS.includes(k)) errs.push(`element key ${k}`);
      for (const b of (el.blends as Json[]) ?? []) for (const k of Object.keys(b)) if (!M26_BLEND_KEYS.includes(k)) errs.push(`blend key ${k}`);
      const slot = (el.slotType as string) ?? '';
      if (slots && !slots.includes(slot)) errs.push(`slot ${slot} in ${sig}`);
      if (!M26_SLOT_ASSETS[slot] || !(String(el.itemAssetName) in M26_SLOT_ASSETS[slot])) errs.push(`asset ${slot}:${String(el.itemAssetName)}`);
    }
  }
  return errs;
}

describe('draft class format constants', () => {
  it('has the verified fixed file sizes', () => {
    assert.equal(M26_LAYOUT.fileSize, 1_954_750);
    assert.equal(M27_LAYOUT.fileSize, 2_673_650);
    assert.equal(M26_LAYOUT.recordSize, 4296);
    assert.equal(M27_LAYOUT.recordSize, 5876);
    assert.equal(RATING_NAMES.length, 59);
    assert.equal(M26_DRAFT_HEADER_TEMPLATE.length, DRAFT_HEADER_SIZE);
  });

  it('every built-in head has an exact generic portrait', () => {
    for (const h of Object.keys(M26_DRAFT_HEADS)) assert.ok(GENERIC_HEAD_PORTRAITS[h] !== undefined, h);
  });

  it('names output files CAREERDRAFT-<name> without extra hyphens', () => {
    assert.equal(draftOutputFilename('CAREERDRAFT-2027DC'), 'CAREERDRAFT-2027DC_M26');
    assert.equal(draftOutputFilename('CAREERDRAFT-2027DC', 'E2M2027'), 'CAREERDRAFT-E2M2027');
    assert.equal(draftOutputFilename('x', 'CAREERDRAFT-My-Draft 2027'), 'CAREERDRAFT-My_Draft_2027');
    assert.equal(draftOutputFilename('../../evil name'), 'CAREERDRAFT-evil_name_M26');
    assert.equal(draftOutputFilename(''), 'CAREERDRAFT-Converted_M26');
  });

  it('rejects junk, rosters and bad options', () => {
    assert.throws(() => readDraftClass(Buffer.alloc(10)), DraftClassError);
    assert.throws(() => readDraftClass(Buffer.from('not a draft class at all, nope nope nope nope nope nope nope nope nope')), DraftClassError);
    const fake = Buffer.alloc(100);
    fake.write('FBCHUNKS');
    fake.writeUInt32LE(0x38, 0x0a);
    fake.writeUInt32LE(99, 0x3e);
    assert.throws(() => readDraftClass(fake), /ROSTER/);
    assert.throws(() => convertDraftClass(Buffer.alloc(M27_LAYOUT.fileSize), { ratingAdjustment: 11 }), /ratingAdjustment/);
    assert.throws(() => convertDraftClass(Buffer.alloc(M27_LAYOUT.fileSize), { ratingAdjustment: -16 }), /ratingAdjustment/);
    assert.throws(() => convertDraftClass(Buffer.alloc(M27_LAYOUT.fileSize), { ratingAdjustment: 1.5 }), /ratingAdjustment/);
  });
});

describe('rating adjustment', () => {
  const base = RATING_NAMES.map(() => 50);
  it('shifts skill ratings only, by default', () => {
    const out = adjustRatings(base, -5, false);
    RATING_NAMES.forEach((n, i) => assert.equal(out[i], isAdjustable(n, false) ? 45 : 50, n));
    assert.equal(out[r('speed')], 50);
    assert.equal(out[r('throwPower')], 45);
    assert.equal(out[r('overall')], 45);
    assert.equal(out[r('runningStyle')], 50);
    assert.equal(adjustRatings(base, -5, true)[r('speed')], 45);
    assert.equal(adjustRatings(base, -5, true)[r('morale')], 50);
  });
  it('clamps to [12, 99] without pushing out-of-range values further', () => {
    const v = RATING_NAMES.map(() => 0);
    v[r('throwPower')] = 14;
    v[r('catching')] = 5;
    v[r('tackle')] = 97;
    v[r('carrying')] = 99;
    const down = adjustRatings(v, -5, false);
    assert.equal(down[r('throwPower')], RATING_FLOOR);
    assert.equal(down[r('catching')], 5);
    const up = adjustRatings(v, 10, false);
    assert.equal(up[r('tackle')], RATING_CEIL);
    assert.equal(up[r('carrying')], 99);
    assert.equal(up[r('catching')], 15);
  });
});

describe('fitJson', () => {
  it('trims cosmetic elements when a JSON would overflow 4,095 bytes', () => {
    const els = Array.from({ length: 200 }, (_, i) => ({ itemAssetName: `Towel_${'x'.repeat(20)}${i}`, slotType: i % 2 ? 'Towel' : 'FacePaint' }));
    els.push({ itemAssetName: 'GearHelmet_Speed_Flex', slotType: 'HeadWear' });
    const report = { visuals: { elementsTrimmedForSize: 0 } } as DraftConversionReport;
    const json = { genericHeadName: 'gen_1_B_N_03', loadouts: [{ loadoutType: 'PlayerOnField', loadoutElements: els }] };
    const text = fitJson(json, report);
    assert.ok(Buffer.byteLength(text) <= 4095);
    assert.ok(report.visuals.elementsTrimmedForSize > 0);
    assert.match(text, /GearHelmet_Speed_Flex/);
  });
});

describe('Madden 26 draft class: CAREERDRAFT-GEMINIDRAFT', { skip: skipM26 }, () => {
  let buf: Buffer;
  let file: DraftClassFile;
  before(() => {
    buf = read(M26_DRAFT_PATH);
    file = readDraftClass(buf);
  });

  it('parses the header', () => {
    assert.equal(buf.length, 1_954_750);
    assert.equal(file.layout.game, 'Madden 26');
    assert.equal(file.header.version, 1);
    assert.equal(file.header.headerSize, 52);
    assert.equal(file.header.dataSize, buf.length - 70);
    assert.equal(file.header.payloadSize, buf.length - 18);
    assert.deepEqual(file.header.timestamp, { year: 2026, month: 12, day: 3, hour: 17, minute: 10, second: 38 });
    assert.equal(file.header.rosterName, 'Madden-26-RL12-9029966');
    assert.equal(file.header.dcVer, 5);
    assert.equal(file.header.count, 402);
    assert.equal(file.prospects.length, 402);
    assert.equal(file.nonZeroPadding, 0, 'no checksum / data after the last prospect');
    assert.equal(file.nonZeroJsonPadding, 0);
  });

  it('round-trips byte-identically (struct re-encoded from decoded fields)', () => {
    const out = rewriteDraftClass(file, buf);
    assert.equal(out.length, buf.length);
    assert.ok(out.equals(buf));
    for (const p of file.prospects) assert.ok(encodeProspectStruct(M26_LAYOUT, p.fields).buffer.equals(p.struct));
  });

  it('decodes prospect fields at the verified offsets', () => {
    const p = file.prospects[0].fields;
    assert.equal(p.firstName, 'Hugh');
    assert.equal(p.lastName, 'Lilley');
    assert.equal(p.homeTown, 'PLACEHOLDER');
    assert.equal(p.portraitId, 3360);
    for (const { fields: f } of file.prospects) {
      assert.ok(f.age >= 20 && f.age <= 25);
      assert.ok(f.heightInches >= 66 && f.heightInches <= 82);
      assert.ok(f.position <= 21);
      assert.ok(f.draftRound <= 7 || f.draftRound === 63);
      assert.equal(f.ratings[r('unkRating1')], 127);
      assert.equal(f.ratings[r('morale')], 50);
      assert.ok(f.devTrait <= 3);
      assert.ok(f.handedness <= 1);
    }
  });

  it('JSON is canonical and fully valid against the built-in catalog; portraits match heads', () => {
    for (const p of file.prospects) {
      assert.equal(JSON.stringify(JSON.parse(p.jsonText)), p.jsonText);
      assert.deepEqual(validateM26Json(p.jsonText), [], `prospect ${p.index}`);
      const head = JSON.parse(p.jsonText).genericHeadName;
      assert.equal(p.fields.portraitId, GENERIC_HEAD_PORTRAITS[head]);
    }
  });

  it('inspects and refuses to "convert" an M26 file', () => {
    const info = inspectDraftClass(buf);
    assert.equal(info.game, 'Madden 26');
    assert.equal(info.prospects, 402);
    assert.equal(info.cyberfaces, 0);
    assert.ok(info.sizeValid);
    assert.throws(() => convertDraftClass(buf), /already a Madden 26/);
  });
});

/** Fields that the converter is allowed to change. Everything else must be copied 1:1. */
const CHANGED_FIELDS = new Set<keyof ProspectFields>(['portraitId', 'assetName', 'bodyType', 'traitPredictability', 'unkByte143', 'm27Extra', 'qbStyle']);

for (const name of M27_NAMES) {
  describe(`Madden 27 -> Madden 26: ${name}`, { skip: skipM27 }, () => {
    let src: Buffer;
    let srcFile: DraftClassFile;
    let out: Buffer;
    let report: DraftConversionReport;
    let outFile: DraftClassFile;

    before(() => {
      src = read(m27Path(name));
      srcFile = readDraftClass(src);
      ({ outputBuffer: out, report } = convertDraftClass(src, { timestamp: FIXED_TS }));
      outFile = readDraftClass(Buffer.from(out)); // re-parse from scratch
    });

    it('source parses as Madden 27 and round-trips byte-identically', () => {
      assert.equal(src.length, 2_673_650);
      assert.equal(srcFile.layout.game, 'Madden 27');
      assert.equal(srcFile.header.dcVer, 7);
      assert.equal(srcFile.header.count, 389);
      assert.equal(srcFile.header.rosterName, 'Madden-27-RL5-9280390');
      assert.equal(srcFile.nonZeroPadding, 0);
      assert.ok(rewriteDraftClass(srcFile, src).equals(src));
      for (const { fields: f } of srcFile.prospects) {
        assert.equal(f.ratings[r('unkRating1')], 127);
        assert.equal(f.ratings[r('morale')], 50);
        assert.ok(f.ratings[r('runningStyle')] <= 15);
      }
    });

    it('writes a valid Madden 26 container', () => {
      assert.equal(out.length, 1_954_750);
      assert.equal(out.toString('latin1', 0, 8), 'FBCHUNKS');
      assert.equal(outFile.layout.game, 'Madden 26');
      assert.equal(outFile.header.dcVer, 5);
      assert.equal(out.readUInt32LE(0x3e), 5);
      assert.equal(outFile.header.version, 1);
      assert.equal(outFile.header.headerSize, 52);
      assert.equal(outFile.header.dataSize, 1_954_750 - 70);
      assert.equal(outFile.header.payloadSize, 1_954_750 - 18);
      assert.equal(outFile.header.count, 389);
      assert.equal(outFile.header.rosterName, 'Madden-26-RL12-9029966');
      assert.deepEqual(outFile.header.timestamp, { year: 2026, month: 12, day: 3, hour: 12, minute: 0, second: 0 });
      assert.equal(outFile.nonZeroPadding, 0);
      assert.equal(outFile.nonZeroJsonPadding, 0);
      // Header bytes not covered by sizes / timestamp / count equal the M26 template.
      for (const [s, e] of [[0, 0x0e], [0x22, 0x42]]) assert.ok(out.subarray(s, e).equals(M26_DRAFT_HEADER_TEMPLATE.subarray(s, e)), `header ${s}..${e}`);
      assert.equal(report.output.fileSize, out.length);
      assert.equal(report.prospects.converted, 389);
    });

    it('every visuals JSON parses, fits in 4,096 bytes and uses only M26 keys / slots / assets / heads', () => {
      for (const p of outFile.prospects) {
        assert.ok(Buffer.byteLength(p.jsonText, 'utf8') < 4096);
        assert.deepEqual(validateM26Json(p.jsonText), [], `prospect ${p.index} ${p.fields.firstName} ${p.fields.lastName}`);
        assert.doesNotMatch(p.jsonText, /skinTone|paletteMods|itemInstanceTag|transforms|"Head"/);
      }
      assert.ok(report.visuals.maxJsonBytes < 4096);
    });

    it('assigns exact generic portraits, strips every cyber face', () => {
      let cyber = 0;
      outFile.prospects.forEach((p, i) => {
        const head = JSON.parse(p.jsonText).genericHeadName;
        assert.ok(GENERIC_PORTRAIT_IDS.has(p.fields.portraitId), `portrait ${p.fields.portraitId}`);
        assert.equal(p.fields.portraitId, GENERIC_HEAD_PORTRAITS[head]);
        assert.equal(p.fields.assetName, '');
        if (srcFile.prospects[i].fields.assetName) cyber++;
      });
      assert.ok(cyber > 0);
      assert.equal(report.prospects.cyberfacesStripped, cyber);
      assert.equal(report.prospects.portraitsAssigned, 389);
    });

    it('copies every other binary field 1:1 (struct mapping is exact)', () => {
      outFile.prospects.forEach((p, i) => {
        const a = srcFile.prospects[i].fields;
        const b = p.fields;
        for (const k of Object.keys(a) as (keyof ProspectFields)[]) {
          if (CHANGED_FIELDS.has(k)) continue;
          assert.deepEqual(b[k], a[k], `prospect ${i} field ${k}`);
        }
        assert.equal(b.bodyType, a.bodyType === 4 ? 1 : a.bodyType);
        if (a.position === 0 && a.qbStyle === 0) assert.ok(b.qbStyle >= 1 && b.qbStyle <= 13, `QB ${i} qbStyle=${b.qbStyle}`);
        else assert.equal(b.qbStyle, a.qbStyle, `prospect ${i} qbStyle`);
        const json = JSON.parse(p.jsonText);
        assert.equal(json.bodyType, b.bodyType ? ['Standard', 'Thin', 'Muscular', 'Heavy'][b.bodyType] : undefined);
      });
    });

    it('M27 struct -> M26 struct decode/encode agrees byte-for-byte', () => {
      // Re-encode the source fields straight into the M26 layout and decode again.
      for (const p of srcFile.prospects) {
        const enc = encodeProspectStruct(M26_LAYOUT, p.fields).buffer;
        const dec = decodeProspectStruct(M26_LAYOUT, enc);
        assert.deepEqual(dec.ratings, p.fields.ratings);
        assert.ok(enc.subarray(M26_RATINGS_START, M26_RATINGS_END).equals(p.struct.subarray(85, 144)));
        assert.equal(enc.readUInt16LE(144), p.struct.readUInt16LE(146)); // handedness
        assert.equal(enc.readUInt16LE(156), p.struct.readUInt16LE(158)); // commentaryId
        assert.ok(enc.subarray(66, 81).equals(p.struct.subarray(70, 85))); // college..draftRound
      }
    });

    it('is deterministic', () => {
      assert.ok(convertDraftClass(src, { timestamp: FIXED_TS }).outputBuffer.equals(out));
    });

    it('rating adjustment -5 shifts skill ratings only, without corrupting anything else', () => {
      const adj = readDraftClass(convertDraftClass(src, { timestamp: FIXED_TS, ratingAdjustment: -5 }).outputBuffer);
      let changed = 0;
      outFile.prospects.forEach((p, i) => {
        const q = adj.prospects[i];
        assert.equal(q.jsonText, p.jsonText);
        // All struct bytes outside the rating block are identical.
        assert.ok(q.struct.subarray(0, M26_RATINGS_START).equals(p.struct.subarray(0, M26_RATINGS_START)));
        assert.ok(q.struct.subarray(M26_RATINGS_END).equals(p.struct.subarray(M26_RATINGS_END)));
        RATING_NAMES.forEach((n, k) => {
          const before = p.fields.ratings[k];
          const after = q.fields.ratings[k];
          if (!isAdjustable(n, false)) return assert.equal(after, before, `${n} untouched`);
          const expected = before - 5 >= RATING_FLOOR ? before - 5 : Math.min(before, RATING_FLOOR);
          assert.equal(after, expected, `${n}: ${before} -> ${after}`);
          assert.ok(after >= 0 && after <= 99);
          if (after !== before) changed++;
        });
      });
      assert.ok(changed > 389 * 30);
    });

    it('adjustPhysicals also shifts athletic ratings', () => {
      const adj = readDraftClass(convertDraftClass(src, { timestamp: FIXED_TS, ratingAdjustment: 3, adjustPhysicals: true }).outputBuffer);
      outFile.prospects.forEach((p, i) => {
        const s = p.fields.ratings[r('speed')];
        assert.equal(adj.prospects[i].fields.ratings[r('speed')], Math.min(99, s + 3));
        assert.equal(adj.prospects[i].fields.ratings[r('morale')], 50);
      });
    });
  });
}

describe('HTTP API: draft classes', { skip: skipM27 }, () => {
  let server: http.Server;
  let base = '';
  before(async () => {
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const post = (route: string, form: FormData) => fetch(`${base}${route}`, { method: 'POST', body: form });

  it('POST /api/draft/inspect', async () => {
    const form = new FormData();
    form.set('draft', new Blob([read(m27Path('CAREERDRAFT-2027DC'))]), 'CAREERDRAFT-2027DC');
    const res = await post('/api/draft/inspect', form);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.filename, 'CAREERDRAFT-2027DC');
    assert.equal(body.game, 'Madden 27');
    assert.equal(body.dcVer, 7);
    assert.equal(body.prospects, 389);
    assert.equal(body.rosterName, 'Madden-27-RL5-9280390');
    assert.ok(body.cyberfaces > 0);
    assert.ok(body.avgOverall > 40 && body.avgOverall < 99);
    assert.ok(body.avgRatings.speed > 0);
  });

  it('POST /api/draft/convert + GET /api/download/:id', async () => {
    const form = new FormData();
    form.set('draft', new Blob([read(m27Path('CAREERDRAFT-2029DC'))]), 'CAREERDRAFT-2029DC');
    form.set('options', JSON.stringify({ ratingAdjustment: -5 }));
    form.set('draftName', 'E2M2029');
    const res = await post('/api/draft/convert', form);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.filename, 'CAREERDRAFT-E2M2029');
    assert.equal(body.size, 1_954_750);
    assert.equal(body.report.ratings.adjustment, -5);
    assert.equal(body.report.output.dcVer, 5);
    const dl = await fetch(`${base}${body.downloadUrl}`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition') ?? '', /CAREERDRAFT-E2M2029/);
    const file = Buffer.from(await dl.arrayBuffer());
    assert.equal(file.length, 1_954_750);
    const parsed = readDraftClass(file);
    assert.equal(parsed.header.dcVer, 5);
    assert.equal(parsed.prospects.length, 389);
    for (const p of parsed.prospects) assert.ok(GENERIC_PORTRAIT_IDS.has(p.fields.portraitId));

    const form2 = new FormData();
    form2.set('draft', new Blob([read(m27Path('CAREERDRAFT-2027DC'))]), 'CAREERDRAFT-2027DC');
    const body2 = await (await post('/api/draft/convert', form2)).json();
    assert.equal(body2.filename, 'CAREERDRAFT-2027DC_M26');
  });

  it('validates input', async () => {
    assert.equal((await post('/api/draft/convert', new FormData())).status, 400);
    const junk = new FormData();
    junk.set('draft', new Blob([Buffer.from('definitely not a draft class file, sorry about that....................')]), 'x');
    assert.equal((await post('/api/draft/convert', junk)).status, 422);
    assert.equal((await post('/api/draft/inspect', junk)).status, 422);
    const bad = new FormData();
    bad.set('draft', new Blob([read(m27Path('CAREERDRAFT-2027DC'))]), 'CAREERDRAFT-2027DC');
    bad.set('ratingAdjustment', '25');
    assert.equal((await post('/api/draft/convert', bad)).status, 400);
    assert.equal((await fetch(`${base}/api/draft/convert`)).status, 405);
  });

  it('refuses a Madden 26 draft class with 422', { skip: skipM26 }, async () => {
    const form = new FormData();
    form.set('draft', new Blob([read(M26_DRAFT_PATH)]), 'CAREERDRAFT-GEMINIDRAFT');
    const res = await post('/api/draft/convert', form);
    assert.equal(res.status, 422);
    assert.match((await res.json()).error, /already a Madden 26/);
  });
});
