import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import {
  chooseM26Head,
  convertDraftClass,
  defaultPlayerOnField,
  deriveBodyType,
  HEIGHT_MAX,
  HEIGHT_MIN,
  inspectDraftClass,
  isAdjustable,
  LEGACY_COMMENTARY_NONE,
  LEGACY_SLOT_RENAMES,
  RATING_FLOOR,
  upgradeLegacyVisuals,
} from '../src/draft/convert.ts';
import { decodeProspectStruct, detectLayout, encodeProspectStruct, layoutForDcVer, M24_STRUCT, M25_STRUCT, readDraftClass, readDraftHeader, rewriteDraftClass } from '../src/draft/parser.ts';
import { M26_BLEND_KEYS, M26_DRAFT_HEADS, M26_ELEMENT_KEYS, M26_LOADOUT_KEYS, M26_LOADOUT_SLOTS, M26_SLOT_ASSETS, M26_TOP_LEVEL_KEYS } from '../src/draft/m26Catalog.ts';
import { LEGACY_PORTRAIT_HEADS } from '../src/draft/legacyPortraits.ts';
import {
  M24_LAYOUT,
  M25_LAYOUT,
  M26_LAYOUT,
  RATING_NAMES,
  type DraftClassFile,
  type DraftConversionReport,
  type DraftLayout,
  type ProspectFields,
} from '../src/draft/types.ts';
import { GENERIC_HEAD_PORTRAITS, GENERIC_PORTRAIT_IDS } from '../src/converter/genericPortraits.ts';
import { createServer } from '../src/server.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const M24_DIR = process.env.M24_DRAFT_DIR ?? path.join(root, 'Madden 24 draft class');
const M25_DIR = process.env.M25_DRAFT_DIR ?? path.join(root, 'Madden 25 draft class');
const M24_NAMES = ['CAREERDRAFT-2024DRAFT', 'CAREERDRAFT-24FULL7RNDDRAFT', 'CAREERDRAFT-25FULL7RNDS'];
const M25_NAMES = ['CAREERDRAFT-2025DCV2', 'CAREERDRAFT-2025DCV5'];
const skipM24 = M24_NAMES.every((n) => fs.existsSync(path.join(M24_DIR, n))) ? false : `M24 draft classes not found in ${M24_DIR} (set M24_DRAFT_DIR)`;
const skipM25 = M25_NAMES.every((n) => fs.existsSync(path.join(M25_DIR, n))) ? false : `M25 draft classes not found in ${M25_DIR} (set M25_DRAFT_DIR)`;

const cache = new Map<string, Buffer>();
const read = (p: string) => cache.get(p) ?? (cache.set(p, fs.readFileSync(p)), cache.get(p)!);
const FIXED_TS = new Date(2026, 11, 5, 12, 0, 0);
const r = (name: string) => RATING_NAMES.indexOf(name as (typeof RATING_NAMES)[number]);
const M26_RATINGS_START = 81;
const M26_RATINGS_END = M26_RATINGS_START + RATING_NAMES.length;
const HEAD_BY_PORTRAIT = new Map(Object.entries(GENERIC_HEAD_PORTRAITS).filter(([h]) => h in M26_DRAFT_HEADS).map(([h, id]) => [id, h]));
const toneOf = (head: string) => Number(/^gen_(\d+)_/.exec(head)?.[1]);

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
    const used = new Set<string>();
    for (const el of (lo.loadoutElements as Json[]) ?? []) {
      for (const k of Object.keys(el)) if (!M26_ELEMENT_KEYS.includes(k)) errs.push(`element key ${k}`);
      for (const b of (el.blends as Json[]) ?? []) for (const k of Object.keys(b)) if (!M26_BLEND_KEYS.includes(k)) errs.push(`blend key ${k}`);
      const slot = (el.slotType as string) ?? '';
      if (used.has(slot)) errs.push(`duplicate slot ${slot}`);
      used.add(slot);
      if (slots && !slots.includes(slot)) errs.push(`slot ${slot} in ${sig}`);
      if (!M26_SLOT_ASSETS[slot] || !(String(el.itemAssetName) in M26_SLOT_ASSETS[slot])) errs.push(`asset ${slot}:${String(el.itemAssetName)}`);
    }
  }
  if (!sigs.has('PlayerOnField|') || !sigs.has('|Base')) errs.push('missing PlayerOnField or Base loadout');
  return errs;
}

describe('legacy (Madden 24 / 25) draft class format', () => {
  it('has the verified layouts: both dcVer 4, told apart by size', () => {
    assert.equal(M24_LAYOUT.dcVer, 4);
    assert.equal(M25_LAYOUT.dcVer, 4);
    assert.equal(M24_LAYOUT.fileSize, 2_245_950);
    assert.equal(M25_LAYOUT.fileSize, 1_966_580);
    assert.deepEqual([M24_LAYOUT.jsonSize, M24_LAYOUT.structSize, M24_LAYOUT.recordSize], [4600, 336, 4936]);
    assert.deepEqual([M25_LAYOUT.jsonSize, M25_LAYOUT.structSize, M25_LAYOUT.recordSize], [4096, 226, 4322]);
    assert.equal(layoutForDcVer(4, 2_245_950)?.game, 'Madden 24');
    assert.equal(layoutForDcVer(4, 1_966_580)?.game, 'Madden 25');
    assert.equal(layoutForDcVer(4, 12345, 'Madden-25-RL9-7876135')?.game, 'Madden 25');
    assert.equal(layoutForDcVer(4, 12345, 'Madden-24-RL1-4358565')?.game, 'Madden 24');
    assert.equal(layoutForDcVer(4, 12345, ''), undefined);
    assert.equal(layoutForDcVer(5)?.game, 'Madden 26');
    assert.equal(layoutForDcVer(7)?.game, 'Madden 27');
  });

  it('struct specs tile the record exactly (no gaps, no overlaps)', () => {
    for (const [spec, size] of [[M24_STRUCT, 336], [M25_STRUCT, 226]] as const) {
      const sorted = [...spec].sort((a, b) => a.offset - b.offset);
      let at = 0;
      for (const s of sorted) {
        assert.equal(s.offset, at, `${s.name} at ${s.offset}, expected ${at}`);
        at += s.size;
      }
      assert.equal(at, size);
    }
  });

  it('decodes 58 legacy ratings into the 59-rating order (unkRating1 = 127) and re-encodes them', () => {
    for (const layout of [M24_LAYOUT, M25_LAYOUT]) {
      const s = Buffer.alloc(layout.structSize);
      for (let i = 0; i < 58; i++) s[81 + i] = 20 + i;
      const f = decodeProspectStruct(layout, s);
      assert.equal(f.ratings.length, 59);
      assert.equal(f.ratings[r('unkRating1')], 127);
      assert.equal(f.ratings[r('leadBlock')], 20 + 21);
      assert.equal(f.ratings[r('manCoverage')], 20 + 22);
      assert.equal(f.ratings[r('morale')], 20 + 57);
      assert.ok(encodeProspectStruct(layout, f).buffer.equals(s));
    }
  });

  it('rejects dcVer 4 files of unknown size without a game build string', () => {
    const fake = Buffer.alloc(5000);
    fake.write('FBCHUNKS');
    fake.writeUInt32LE(0x34, 0x0a);
    fake.writeUInt32LE(4, 0x3e);
    assert.throws(() => detectLayout(fake, readDraftHeader(fake)), /Madden 24 \/ 25 \(v4\)/);
  });

  it('derives Madden 26 body types like the M26 auto-generated class', () => {
    const pos = (n: string) => ['QB', 'HB', 'FB', 'WR', 'TE', 'LT', 'LG', 'C', 'RG', 'RT', 'LE', 'RE', 'DT', 'LOLB', 'MLB', 'ROLB', 'CB', 'FS', 'SS', 'K', 'P', 'LS'].indexOf(n);
    assert.equal(deriveBodyType(pos('QB'), 220), 0);
    assert.equal(deriveBodyType(pos('WR'), 190), 0);
    assert.equal(deriveBodyType(pos('DT'), 300), 3);
    assert.equal(deriveBodyType(pos('C'), 300), 3);
    assert.equal(deriveBodyType(pos('LT'), 310), 2);
    assert.equal(deriveBodyType(pos('LT'), 325), 3);
    assert.equal(deriveBodyType(pos('HB'), 205), 0);
    assert.equal(deriveBodyType(pos('HB'), 225), 2);
    assert.equal(deriveBodyType(pos('MLB'), 235), 2);
    assert.equal(deriveBodyType(pos('K'), 190), 1);
    assert.equal(deriveBodyType(pos('LS'), 240), 1);
  });

  it('default gear for empty visuals is valid Madden 26 gear for every position', () => {
    for (let p = 0; p < 22; p++) {
      const json = { genericHeadName: 'gen_1_B_N_03', loadouts: [defaultPlayerOnField(p), { loadoutCategory: 'Base', loadoutElements: [{ itemAssetName: 'Standard_BodyType', slotType: 'CharacterBodyType' }] }] };
      assert.deepEqual(validateM26Json(JSON.stringify(json)), [], `position ${p}`);
    }
  });

  it('renames Madden 25 slot types to Madden 26 (facemask loses its slotType, thigh pads feed both sides)', () => {
    for (const targets of Object.values(LEGACY_SLOT_RENAMES)) for (const t of targets) assert.ok(M26_LOADOUT_SLOTS['PlayerOnField|'].includes(t), t);
    const renamed: Record<string, number> = {};
    const out = upgradeLegacyVisuals(
      {
        loadouts: [
          {
            loadoutType: 'PlayerOnField',
            loadoutElements: [
              { itemAssetName: 'GearFaceMask_SpeedflexRobot', slotType: 'Facemask' },
              { itemAssetName: 'ThighPad_Regular', slotType: 'ThighGear' },
              { itemAssetName: 'GearHelmet_Speed_Flex', slotType: 'GearHelmet' },
              { itemAssetName: 'Towel_None', slotType: 'Towel' },
            ],
          },
        ],
      },
      renamed,
    );
    assert.deepEqual((out.loadouts as Json[])[0].loadoutElements, [
      { itemAssetName: 'GearFaceMask_SpeedflexRobot' },
      { itemAssetName: 'ThighPad_Regular', slotType: 'LeftThighWear' },
      { itemAssetName: 'ThighPad_Regular', slotType: 'RightThighWear' },
      { itemAssetName: 'GearHelmet_Speed_Flex', slotType: 'HeadWear' },
      { itemAssetName: 'Towel_None', slotType: 'Towel' },
    ]);
    assert.equal(Object.values(renamed).reduce((a, b) => a + b, 0), 3);
  });

  it('chooses heads: JSON head + skinTone, else exact portrait, else legacy portrait hint, else guess', () => {
    const [exactHead, exactId] = Object.entries(GENERIC_HEAD_PORTRAITS).find(([h]) => h in M26_DRAFT_HEADS)!;
    assert.deepEqual(chooseM26Head({}, exactId, 1, true), { head: exactHead, source: 'portrait' });
    const [hintId, hint] = Object.entries(LEGACY_PORTRAIT_HEADS)[0];
    const viaHint = chooseM26Head({}, Number(hintId), 1, true);
    assert.equal(viaHint.source, 'portrait');
    assert.equal(toneOf(viaHint.head), toneOf(hint));
    assert.equal(chooseM26Head({}, 1, 1, true).source, 'guess');
    // M25: skinTone overrides the head's own tone prefix; tone 8 -> 7.
    const m25 = chooseM26Head({ genericHeadName: 'gen_5_B_N_01', skinTone: 7 }, exactId, 3, true);
    assert.equal(m25.source, 'json');
    assert.equal(toneOf(m25.head), 7);
    assert.equal(toneOf(chooseM26Head({ genericHeadName: 'gen_7_B_G_004', skinTone: 8 }, 0, 3, true).head), 7);
    for (let t = 1; t <= 7; t++) assert.equal(toneOf(chooseM26Head({ genericHeadName: 'gen_1_B_N_03', skinTone: t }, 0, 9, true).head), t);
    for (const h of Object.values(LEGACY_PORTRAIT_HEADS)) assert.match(h, /^gen_[1-7]_/);
    for (const id of Object.keys(LEGACY_PORTRAIT_HEADS)) assert.ok(!GENERIC_PORTRAIT_IDS.has(Number(id)), `hint ${id} duplicates an exact portrait`);
  });
});

/** Fields the converter may change; everything else must be copied 1:1 from the legacy struct. */
const CHANGED_FIELDS = new Set<keyof ProspectFields>(['portraitId', 'assetName', 'bodyType', 'traitPredictability', 'unkByte143', 'qbStyle', 'commentaryId', 'heightInches']);

interface Sample {
  game: 'Madden 24' | 'Madden 25';
  name: string;
  file: string;
  layout: DraftLayout;
  rosterPrefix: string;
  skip: string | false;
}
const SAMPLES: Sample[] = [
  ...M24_NAMES.map((name) => ({ game: 'Madden 24' as const, name, file: path.join(M24_DIR, name), layout: M24_LAYOUT, rosterPrefix: 'Madden-24-', skip: skipM24 })),
  ...M25_NAMES.map((name) => ({ game: 'Madden 25' as const, name, file: path.join(M25_DIR, name), layout: M25_LAYOUT, rosterPrefix: 'Madden-25-', skip: skipM25 })),
];

describe('known prospect values', () => {
  it('Madden 24 CAREERDRAFT-2024DRAFT #0 is Caleb Williams', { skip: skipM24 }, () => {
    const f = readDraftClass(read(path.join(M24_DIR, 'CAREERDRAFT-2024DRAFT'))).prospects[0].fields;
    assert.equal(f.firstName, 'Caleb');
    assert.equal(f.lastName, 'Williams');
    assert.equal(f.homeTown, 'PLACEHOLDER');
    assert.equal(f.position, 0);
    assert.equal(f.heightInches, 73);
    assert.equal(f.rawWeight + 160, 220);
    assert.equal(f.jerseyNum, 13);
    assert.equal(f.draftPick, 1);
    assert.equal(f.draftRound, 1);
    assert.equal(f.devTrait, 2);
    assert.equal(f.portraitId, 3367);
    assert.equal(f.qbStyle, 2);
    assert.equal(f.commentaryId, 0x7fff);
    assert.equal(f.assetName, '');
    assert.equal(f.ratings[r('morale')], 50);
    assert.equal(f.m24Block?.readFloatLE(64), 0.5);
    assert.equal(f.m24Block?.readFloatLE(68), 0.5);
  });

  it('Madden 25 CAREERDRAFT-2025DCV5 #0 is Cam Ward (cyber face)', { skip: skipM25 }, () => {
    const p = readDraftClass(read(path.join(M25_DIR, 'CAREERDRAFT-2025DCV5'))).prospects[0];
    const f = p.fields;
    assert.equal(`${f.firstName} ${f.lastName}`, 'Cam Ward');
    assert.equal(f.position, 0);
    assert.equal(f.heightInches, 74);
    assert.equal(f.rawWeight + 160, 219);
    assert.equal(f.devTrait, 1);
    assert.equal(f.portraitId, 3401);
    assert.equal(f.qbStyle, 12);
    assert.equal(f.commentaryId, 5226);
    assert.equal(f.assetName, 'CephusQuintez_20946');
    const j = JSON.parse(p.jsonText);
    assert.equal(j.skinTone, 7);
    assert.equal(j.genericHeadName, 'gen_7_M_N_005');
  });
});

for (const s of SAMPLES) {
  describe(`${s.game} -> Madden 26: ${s.name}`, { skip: s.skip }, () => {
    let src: Buffer;
    let srcFile: DraftClassFile;
    let out: Buffer;
    let report: DraftConversionReport;
    let outFile: DraftClassFile;

    before(() => {
      src = read(s.file);
      srcFile = readDraftClass(src);
      ({ outputBuffer: out, report } = convertDraftClass(src, { timestamp: FIXED_TS }));
      outFile = readDraftClass(Buffer.from(out));
    });

    it(`source parses as ${s.game} and round-trips byte-identically`, () => {
      assert.equal(src.length, s.layout.fileSize);
      assert.equal(srcFile.layout.game, s.game);
      assert.equal(srcFile.header.dcVer, 4);
      assert.equal(srcFile.header.count, 450);
      assert.ok(srcFile.header.rosterName.startsWith(s.rosterPrefix), srcFile.header.rosterName);
      assert.equal(srcFile.nonZeroPadding, 0);
      assert.equal(srcFile.nonZeroJsonPadding, 0);
      assert.ok(rewriteDraftClass(srcFile, src).equals(src));
      for (const p of srcFile.prospects) assert.ok(encodeProspectStruct(s.layout, p.fields).buffer.equals(p.struct), `prospect ${p.index}`);
      let qbs = 0;
      let badHeights = 0;
      for (const { fields: f, jsonText } of srcFile.prospects) {
        assert.equal(f.ratings.length, 59);
        assert.equal(f.ratings[r('unkRating1')], 127);
        assert.ok([0, 50].includes(f.ratings[r('morale')]), `morale ${f.ratings[r('morale')]}`);
        assert.ok(f.ratings[r('runningStyle')] <= 15);
        assert.ok(f.position <= 21 && f.devTrait <= 3 && f.handedness <= 1);
        if (f.heightInches < HEIGHT_MIN || f.heightInches > HEIGHT_MAX) badHeights++;
        assert.ok(f.age >= 19 && f.age <= 26, `age ${f.age}`);
        assert.equal(f.homeTown, 'PLACEHOLDER');
        assert.equal(f.legacyTraits?.length, 26);
        if (f.position === 0) qbs++;
        else if (s.game === 'Madden 24') assert.equal(f.qbStyle, 0, 'M24 qbStyle is QB-only');
        if (s.game === 'Madden 24') assert.equal(jsonText, '{}', 'every M24 prospect stores empty visuals');
        else assert.deepEqual(Object.keys(JSON.parse(jsonText)).sort(), ['combine', 'genericHeadName', 'loadouts', 'skinTone']);
      }
      assert.ok(qbs >= 15);
      // CAREERDRAFT-2024DRAFT ships 3 prospects with height 0 (edited class); all others are sane.
      assert.equal(badHeights, s.name === 'CAREERDRAFT-2024DRAFT' ? 3 : 0);
    });

    it('inspects as the right game', () => {
      const info = inspectDraftClass(src);
      assert.equal(info.game, s.game);
      assert.equal(info.dcVer, 4);
      assert.equal(info.prospects, 450);
      assert.equal(info.capacity, 455);
      assert.ok(info.sizeValid);
      assert.equal(info.jsonBufferSize, s.layout.jsonSize);
      assert.ok(info.avgOverall > 40 && info.avgOverall < 90);
    });

    it('writes a valid Madden 26 container', () => {
      assert.equal(out.length, 1_954_750);
      assert.equal(outFile.layout.game, 'Madden 26');
      assert.equal(outFile.header.dcVer, 5);
      assert.equal(out.readUInt32LE(0x3e), 5);
      assert.equal(outFile.header.count, 450);
      assert.equal(outFile.header.dataSize, 1_954_750 - 70);
      assert.equal(outFile.header.rosterName, 'Madden-26-RL12-9029966');
      assert.deepEqual(outFile.header.timestamp, { year: 2026, month: 12, day: 5, hour: 12, minute: 0, second: 0 });
      assert.equal(outFile.nonZeroPadding, 0);
      assert.equal(outFile.nonZeroJsonPadding, 0);
      assert.equal(report.source.game, s.game);
      assert.equal(report.prospects.converted, 450);
      assert.equal(report.output.fileSize, out.length);
    });

    it('every visuals JSON is valid against the M26 catalog and < 4,096 bytes', () => {
      for (const p of outFile.prospects) {
        assert.ok(Buffer.byteLength(p.jsonText, 'utf8') < 4096);
        assert.deepEqual(validateM26Json(p.jsonText), [], `prospect ${p.index} ${p.fields.firstName} ${p.fields.lastName}`);
        assert.doesNotMatch(p.jsonText, /skinTone|combine|GearHelmet"|"Facemask"|"Handgear|ArmSize|"Gut"/);
        const pof = (JSON.parse(p.jsonText).loadouts as Json[]).find((l) => l.loadoutType === 'PlayerOnField')!;
        const slots = (pof.loadoutElements as Json[]).map((e) => (e.slotType as string) ?? '');
        for (const req of ['', 'HeadWear', 'LeftShoe', 'RightShoe', 'Shoulderpads']) assert.ok(slots.includes(req), `prospect ${p.index} lacks ${req || 'facemask'}`);
      }
      assert.ok(report.visuals.maxJsonBytes < 4096);
      if (s.game === 'Madden 24') assert.equal(report.visuals.emptyVisualsBuilt, 450);
      else {
        assert.equal(report.visuals.emptyVisualsBuilt, 0);
        assert.equal(report.visuals.keysStripped.combine, 450);
        assert.equal(report.visuals.keysStripped.skinTone, 450);
        assert.ok(Object.keys(report.visuals.slotsRenamed).length >= 15);
      }
    });

    it('every prospect gets its exact generic 3D portrait (no silhouettes) and no cyber face', () => {
      let cyber = 0;
      outFile.prospects.forEach((p, i) => {
        const head = JSON.parse(p.jsonText).genericHeadName as string;
        assert.ok(GENERIC_PORTRAIT_IDS.has(p.fields.portraitId), `portrait ${p.fields.portraitId}`);
        assert.equal(p.fields.portraitId, GENERIC_HEAD_PORTRAITS[head]);
        assert.equal(p.fields.assetName, '');
        if (srcFile.prospects[i].fields.assetName) cyber++;
      });
      assert.equal(report.prospects.cyberfacesStripped, cyber);
      assert.equal(report.prospects.portraitsAssigned, 450);
      if (s.game === 'Madden 25') assert.ok(cyber > 100, `${cyber} M25 cyber faces`);
    });

    it('keeps skin tone: M25 from skinTone, M24 from the portrait ID', () => {
      outFile.prospects.forEach((p, i) => {
        const head = JSON.parse(p.jsonText).genericHeadName as string;
        const sf = srcFile.prospects[i].fields;
        if (s.game === 'Madden 25') {
          const tone = Math.min(7, JSON.parse(srcFile.prospects[i].jsonText).skinTone as number);
          assert.equal(toneOf(head), tone, `prospect ${i}: ${head} vs skinTone ${tone}`);
        } else {
          const exact = HEAD_BY_PORTRAIT.get(sf.portraitId);
          if (exact) {
            assert.equal(head, exact);
            assert.equal(p.fields.portraitId, sf.portraitId, 'exact generic portrait kept');
          } else if (LEGACY_PORTRAIT_HEADS[sf.portraitId]) assert.equal(toneOf(head), toneOf(LEGACY_PORTRAIT_HEADS[sf.portraitId]));
        }
      });
      if (s.game === 'Madden 24') {
        assert.ok(report.prospects.headsFromPortrait >= 430, `${report.prospects.headsFromPortrait} heads from portrait`);
        assert.equal(report.prospects.headsFromPortrait + report.prospects.headsGuessed, 450);
      } else assert.equal(report.prospects.headsFromPortrait, 0);
    });

    it('copies every other binary field 1:1 (ratings, bio, draft slot, dev trait, QB style ...)', () => {
      outFile.prospects.forEach((p, i) => {
        const a = srcFile.prospects[i].fields;
        const b = p.fields;
        for (const k of Object.keys(b) as (keyof ProspectFields)[]) {
          if (CHANGED_FIELDS.has(k)) continue;
          assert.deepEqual(b[k], a[k], `prospect ${i} field ${k}`);
        }
        for (const k of ['legacyTraits', 'genericHeadId', 'm24Block', 'm24Tail', 'm27Extra'] as const) assert.equal(b[k], undefined);
        assert.equal(b.traitPredictability, 0);
        assert.equal(b.unkByte143, 0);
        assert.equal(b.commentaryId, LEGACY_COMMENTARY_NONE.has(a.commentaryId) ? 0 : a.commentaryId);
        if (a.heightInches >= HEIGHT_MIN && a.heightInches <= HEIGHT_MAX) assert.equal(b.heightInches, a.heightInches);
        else assert.ok(b.heightInches >= 70 && b.heightInches <= 77, `fixed height ${b.heightInches}`);
        if (a.position === 0 && a.qbStyle === 0) assert.ok(b.qbStyle >= 1 && b.qbStyle <= 13, `QB ${i} qbStyle=${b.qbStyle}`);
        else assert.equal(b.qbStyle, a.qbStyle);
        if (b.position === 0) assert.notEqual(b.qbStyle, 0, 'no QB keeps the slow default throwing motion');
        assert.equal(b.bodyType, deriveBodyType(a.position, a.rawWeight + 160));
        const json = JSON.parse(p.jsonText);
        assert.equal(json.bodyType, b.bodyType ? ['Standard', 'Thin', 'Muscular', 'Heavy'][b.bodyType] : undefined);
        const base = (json.loadouts as Json[]).find((l) => l.loadoutCategory === 'Base')!;
        assert.deepEqual(base.loadoutElements, [{ itemAssetName: `${['Standard', 'Thin', 'Muscular', 'Heavy'][b.bodyType]}_BodyType`, slotType: 'CharacterBodyType' }]);
        // Rating bytes land in the M26 rating block in order, with unkRating1 = 127.
        const legacyRatings = srcFile.prospects[i].struct.subarray(81, 139);
        const m26Ratings = p.struct.subarray(M26_RATINGS_START, M26_RATINGS_END);
        assert.ok(m26Ratings.subarray(0, 22).equals(legacyRatings.subarray(0, 22)));
        assert.equal(m26Ratings[22], 127);
        assert.ok(m26Ratings.subarray(23).equals(legacyRatings.subarray(22)));
      });
      assert.equal(report.prospects.bodyTypesDerived, 450);
      assert.equal(report.prospects.heightsFixed, s.name === 'CAREERDRAFT-2024DRAFT' ? 3 : 0);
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
        assert.ok(q.struct.subarray(0, M26_RATINGS_START).equals(p.struct.subarray(0, M26_RATINGS_START)));
        assert.ok(q.struct.subarray(M26_RATINGS_END).equals(p.struct.subarray(M26_RATINGS_END)));
        RATING_NAMES.forEach((n, k) => {
          const before = p.fields.ratings[k];
          const after = q.fields.ratings[k];
          if (!isAdjustable(n, false)) return assert.equal(after, before, `${n} untouched`);
          const expected = before - 5 >= RATING_FLOOR ? before - 5 : Math.min(before, RATING_FLOOR);
          assert.equal(after, expected, `${n}: ${before} -> ${after}`);
          if (after !== before) changed++;
        });
      });
      assert.ok(changed > 450 * 30);
    });

    it('adjustPhysicals also shifts athletic ratings', () => {
      const adj = readDraftClass(convertDraftClass(src, { timestamp: FIXED_TS, ratingAdjustment: 3, adjustPhysicals: true }).outputBuffer);
      outFile.prospects.forEach((p, i) => {
        assert.equal(adj.prospects[i].fields.ratings[r('speed')], Math.min(99, p.fields.ratings[r('speed')] + 3));
        assert.equal(adj.prospects[i].fields.ratings[r('unkRating1')], 127);
        assert.equal(adj.prospects[i].fields.ratings[r('morale')], p.fields.ratings[r('morale')]);
      });
    });
  });
}

describe('HTTP API: Madden 24 / 25 draft classes', { skip: skipM24 || skipM25 }, () => {
  let server: http.Server;
  let base = '';
  before(async () => {
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const post = (route: string, form: FormData) => fetch(`${base}${route}`, { method: 'POST', body: form });

  for (const [game, dir, name] of [
    ['Madden 24', M24_DIR, 'CAREERDRAFT-2024DRAFT'],
    ['Madden 25', M25_DIR, 'CAREERDRAFT-2025DCV5'],
  ] as const) {
    it(`POST /api/draft/inspect accepts ${game}`, async () => {
      const form = new FormData();
      form.set('draft', new Blob([read(path.join(dir, name))]), name);
      const res = await post('/api/draft/inspect', form);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.game, game);
      assert.equal(body.dcVer, 4);
      assert.equal(body.prospects, 450);
      assert.ok(body.sizeValid);
    });

    it(`POST /api/draft/convert + download for ${game}`, async () => {
      const form = new FormData();
      form.set('draft', new Blob([read(path.join(dir, name))]), name);
      form.set('options', JSON.stringify({ ratingAdjustment: -5 }));
      const res = await post('/api/draft/convert', form);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.filename, `${name}_M26`);
      assert.equal(body.size, 1_954_750);
      assert.equal(body.report.source.game, game);
      assert.equal(body.report.output.dcVer, 5);
      assert.equal(body.report.ratings.adjustment, -5);
      const dl = await fetch(`${base}${body.downloadUrl}`);
      assert.equal(dl.status, 200);
      const parsed = readDraftClass(Buffer.from(await dl.arrayBuffer()));
      assert.equal(parsed.header.dcVer, 5);
      assert.equal(parsed.prospects.length, 450);
      for (const p of parsed.prospects) {
        assert.ok(GENERIC_PORTRAIT_IDS.has(p.fields.portraitId));
        assert.equal(p.fields.assetName, '');
        assert.deepEqual(validateM26Json(p.jsonText), []);
      }
    });
  }
});
