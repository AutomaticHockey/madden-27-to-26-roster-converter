import { AssetMatcher } from '../converter/assetMatcher.ts';
import { findGenericPortrait, GENERIC_HEAD_PORTRAITS } from '../converter/genericPortraits.ts';
import {
  M26_BLEND_KEYS,
  M26_BODY_TYPES,
  M26_DRAFT_HEADER_TEMPLATE,
  M26_DRAFT_HEADS,
  M26_DRAFT_ROSTER_NAME,
  M26_ELEMENT_KEYS,
  M26_LOADOUT_KEYS,
  M26_LOADOUT_SLOTS,
  M26_SLOT_ASSETS,
  M26_TOP_LEVEL_KEYS,
} from './m26Catalog.ts';
import { LEGACY_PORTRAIT_HEADS } from './legacyPortraits.ts';
import { DraftClassError, encodeProspectStruct, readDraftClass, timestampFromDate, writeDraftClass } from './parser.ts';
import {
  DURABILITY_RATINGS,
  isLegacyLayout,
  M26_LAYOUT,
  NON_RATING_FIELDS,
  PHYSICAL_RATINGS,
  RATING_NAMES,
  type DraftClassFile,
  type DraftConversionReport,
  type DraftConvertOptions,
  type DraftInspection,
  type ProspectFields,
  type RatingName,
} from './types.ts';

export { DraftClassError } from './parser.ts';

export const RATING_ADJUSTMENT_MIN = -15;
export const RATING_ADJUSTMENT_MAX = 10;
/** Adjusted ratings never cross these bounds (values already outside them are never pushed further out). */
export const RATING_FLOOR = 12;
export const RATING_CEIL = 99;
/** Largest JSON text that fits the Madden 26 4,096-byte buffer with its NUL terminator. */
export const M26_JSON_MAX_BYTES = M26_LAYOUT.jsonSize - 1;

export const POSITION_NAMES = ['QB', 'HB', 'FB', 'WR', 'TE', 'LT', 'LG', 'C', 'RG', 'RT', 'LE', 'RE', 'DT', 'LOLB', 'MLB', 'ROLB', 'CB', 'FS', 'SS', 'K', 'P', 'LS'];
export const DEV_TRAIT_NAMES = ['Normal', 'Star', 'Superstar', 'X-Factor'];
/** Struct bodyType byte <-> JSON / asset name. 0 (Standard) omits the JSON key. */
export const BODY_TYPE_NAMES = ['Standard', 'Thin', 'Muscular', 'Heavy'];

const M26_HEAD_SET = new Set(Object.keys(M26_DRAFT_HEADS));
const TOP_KEYS = new Set(M26_TOP_LEVEL_KEYS);
const LOADOUT_KEYS = new Set(M26_LOADOUT_KEYS);
const ELEMENT_KEYS = new Set(M26_ELEMENT_KEYS);
const BLEND_KEYS = new Set(M26_BLEND_KEYS);
const LOADOUT_SLOTS = new Map(Object.entries(M26_LOADOUT_SLOTS).map(([k, v]) => [k, new Set(v)]));
const SLOT_ASSETS = new Map(Object.entries(M26_SLOT_ASSETS).map(([k, v]) => [k, new Set(Object.keys(v))]));
/** Exact generic 3D portrait ID -> the Madden 26 draft head it depicts. */
const PORTRAIT_HEADS = new Map(Object.entries(GENERIC_HEAD_PORTRAITS).filter(([h]) => M26_HEAD_SET.has(h)).map(([h, id]) => [id, h]));

/** Madden 24 / 25 commentary IDs that mean "no audio name" (Madden 26 / 27 use 0). */
export const LEGACY_COMMENTARY_NONE: ReadonlySet<number> = new Set([0x1fff, 0x7fff]);

/**
 * Madden 24 / 25 visuals slotType -> Madden 26 slotType(s) ('' = the M26 facemask element, which
 * has no slotType). Slots not listed keep their name (LeftShoe, Visor, Towel, ...); legacy-only
 * slots (tattoos, calves, helmet flag / bumper, ...) and the M25 body-morph Base loadout slots
 * (ArmSize, Chest, Gut, ...) have no M26 equivalent and are removed by the regular validation.
 */
export const LEGACY_SLOT_RENAMES: Readonly<Record<string, readonly string[]>> = {
  Facemask: [''],
  GearHelmet: ['HeadWear'],
  LeftArm: ['LeftArmWear'],
  RightArm: ['RightArmWear'],
  LeftElbowGear: ['LeftElbowWear'],
  RightElbowGear: ['RightElbowWear'],
  LeftHandgear: ['LeftHandWear'],
  RightHandgear: ['RightHandWear'],
  LeftWristGear: ['LeftWristWear'],
  RightWristGear: ['RightWristWear'],
  HandWarmer: ['WaistWear'],
  HandWarmerMod: ['WaistWearOverride'],
  JerseyStyle: ['OuterShirt'],
  Mouthpiece: ['MouthWear'],
  GearSocks: ['InnerSocks'],
  ThighGear: ['LeftThighWear', 'RightThighWear'],
  KneeItem: ['KneeWear'],
  Backplate: ['BackPlate'],
  Undershirt: ['InnerShirt'],
};

type PosGroup = 'QB' | 'SKILL' | 'TE' | 'OL' | 'DL' | 'LB' | 'DB' | 'KP';
const POS_GROUPS: readonly PosGroup[] = ['QB', 'SKILL', 'SKILL', 'SKILL', 'TE', 'OL', 'OL', 'OL', 'OL', 'OL', 'DL', 'DL', 'DL', 'LB', 'LB', 'LB', 'DB', 'DB', 'DB', 'KP', 'KP', 'OL'];
/** Most common Madden 26 facemask / shoe per position group in the M26 auto-generated class. */
const DEFAULT_FACEMASK: Record<PosGroup, string> = {
  QB: 'GearFaceMask_VicisZero2BAR',
  SKILL: 'GearFaceMask_Speedflex_2_Bar_WR',
  TE: 'GearFaceMask_SpeedflexRobot',
  OL: 'GearFaceMask_SpeedflexFullcage',
  DL: 'GearFaceMask_SpeedflexRobot',
  LB: 'GearFaceMask_SpeedflexRobotRB',
  DB: 'GearFaceMask_SpeedflexRobot',
  KP: 'GearFaceMask_SpeedFlexKicker',
};
const DEFAULT_SHOE: Record<PosGroup, string> = {
  QB: 'GearFootwear_shoe_mid_NikeAlphaMenacePro2',
  SKILL: 'GearFootwear_shoe_low_NikeVaporEdge',
  TE: 'GearFootwear_shoe_high_NikeAlphaMenaceElite2',
  OL: 'GearFootwear_shoe_Mid_NikeCodeEliteProShark',
  DL: 'GearFootwear_shoe_mid_AirJordanRetro1',
  LB: 'GearFootwear_shoe_low_NikeVaporUntouchablePro3',
  DB: 'GearFootwear_shoe_low_NikeVaporEdge',
  KP: 'GearFootwear_shoe_low_NikeVaporEdge',
};

/**
 * Default on-field gear for a prospect whose visuals JSON is empty (every Madden 24 prospect is
 * stored as "{}"). Covers the slots every prospect in the Madden 26 class carries (facemask,
 * helmet, jersey style, socks, shoes, shoulder pads; flak jacket for QBs), using the most common
 * Madden 26 asset for the position group.
 */
export function defaultPlayerOnField(position: number): Json {
  const g = POS_GROUPS[position] ?? 'SKILL';
  const shoe = DEFAULT_SHOE[g];
  const els: Json[] = [
    { itemAssetName: DEFAULT_FACEMASK[g] },
    { itemAssetName: 'Gear_JerseyStyle_SleeveTight', slotType: 'OuterShirt' },
    { itemAssetName: g === 'OL' ? 'Gear_Socks_Mid' : 'Gear_Socks_Low', slotType: 'InnerSocks' },
    { itemAssetName: shoe, slotType: 'LeftShoe' },
    { itemAssetName: shoe, slotType: 'RightShoe' },
    { itemAssetName: g === 'OL' || g === 'TE' ? 'Medium_Pads' : 'Small_Pads', slotType: 'Shoulderpads' },
  ];
  if (g === 'QB') els.push({ itemAssetName: 'Flakjacket_On', slotType: 'FlakJacket' });
  els.push({ itemAssetName: 'GearHelmet_Speed_Flex', slotType: 'HeadWear' });
  return { loadoutType: 'PlayerOnField', loadoutElements: els };
}

/** Typical prospect height (inches) per position, used only to repair impossible source heights. */
const POSITION_HEIGHT = [75, 70, 72, 73, 77, 77, 77, 76, 77, 77, 76, 76, 75, 75, 74, 75, 71, 72, 72, 72, 74, 74];
/** Plausible prospect height range in inches (5'4" .. 7'0"). */
export const HEIGHT_MIN = 64;
export const HEIGHT_MAX = 84;

/**
 * Madden 26 body type (struct byte) for a Madden 24 / 25 prospect, which has no body type byte.
 * Mirrors the Madden 26 auto-generated class: OL interior / DT Heavy, tackles Heavy from 318 lb,
 * edge / LB / FB Muscular, big backs and ROLBs Muscular, K / P / LS Thin, everyone else Standard.
 */
export function deriveBodyType(position: number, weightLbs: number): number {
  switch (POSITION_NAMES[position]) {
    case 'LG':
    case 'C':
    case 'RG':
    case 'DT':
      return 3;
    case 'LT':
    case 'RT':
      return weightLbs >= 318 ? 3 : 2;
    case 'FB':
    case 'LE':
    case 'RE':
    case 'LOLB':
    case 'MLB':
      return 2;
    case 'HB':
      return weightLbs >= 215 ? 2 : 0;
    case 'ROLB':
      return weightLbs >= 230 ? 2 : 0;
    case 'K':
    case 'P':
    case 'LS':
      return 1;
    default:
      return 0;
  }
}

/** Rename Madden 24 / 25 slotTypes to their Madden 26 names (one legacy slot may feed two M26 slots). */
export function upgradeLegacyVisuals(src: Json, renamed?: Record<string, number>): Json {
  if (!Array.isArray(src.loadouts)) return src;
  const loadouts = src.loadouts.map((lo) => {
    if (!isObj(lo) || !Array.isArray(lo.loadoutElements)) return lo;
    const els: unknown[] = [];
    for (const el of lo.loadoutElements) {
      const slot = isObj(el) && typeof el.slotType === 'string' ? el.slotType : undefined;
      const targets = slot !== undefined ? LEGACY_SLOT_RENAMES[slot] : undefined;
      if (!isObj(el) || !targets) {
        els.push(el);
        continue;
      }
      if (renamed) bump(renamed, `${slot} -> ${targets.map((t) => t || '(facemask)').join(' + ')}`);
      for (const t of targets) {
        const { slotType: _drop, ...rest } = el;
        els.push(t ? { ...rest, slotType: t } : rest);
      }
    }
    return { ...lo, loadoutElements: els };
  });
  return { ...src, loadouts };
}

/** Least important slots first: dropped only if a JSON would not fit in 4,095 bytes. */
const TRIM_ORDER = [
  'Towel',
  'FacePaint',
  'WaistWearOverride',
  'WaistWear',
  'MouthWear',
  'LeftSpat',
  'RightSpat',
  'LeftElbowWear',
  'RightElbowWear',
  'LeftWristWear',
  'RightWristWear',
  'Neckpad',
  'InnerShirt',
  'Visor',
  'LeftArmWear',
  'RightArmWear',
  'BackPlate',
  'KneeWear',
  'LeftThighWear',
  'RightThighWear',
];

type Json = Record<string, unknown>;
const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);
const bump = (o: Record<string, number>, k: string, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
};

function stableHash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}

const matchers = new Map<string, AssetMatcher>();
function matcherFor(slot: string): AssetMatcher {
  let m = matchers.get(slot);
  if (!m) {
    m = new AssetMatcher(new Map(Object.entries(M26_SLOT_ASSETS[slot] ?? {})));
    matchers.set(slot, m);
  }
  return m;
}

function newReport(file: DraftClassFile, sourceSize: number, opts: Required<Pick<DraftConvertOptions, 'ratingAdjustment' | 'adjustPhysicals'>>): DraftConversionReport {
  return {
    source: { game: file.layout.game, dcVer: file.header.dcVer, prospects: file.prospects.length, rosterName: file.header.rosterName, fileSize: sourceSize },
    output: {
      game: M26_LAYOUT.game,
      dcVer: M26_LAYOUT.dcVer,
      prospects: 0,
      rosterName: M26_DRAFT_ROSTER_NAME,
      fileSize: M26_LAYOUT.fileSize,
      timestamp: { year: 0, month: 0, day: 0, hour: 0, minute: 0, second: 0 },
    },
    prospects: {
      converted: 0,
      cyberfacesStripped: 0,
      headsKept: 0,
      headsRemapped: 0,
      headRemaps: {},
      portraitsAssigned: 0,
      portraitsChanged: 0,
      namesTruncated: 0,
      bodyTypesRemapped: 0,
      m27ExtraBytesDropped: 0,
      bodyTypesDerived: 0,
      headsFromPortrait: 0,
      headsGuessed: 0,
      legacyDataDropped: 0,
      commentaryIdsCleared: 0,
      heightsFixed: 0,
    },
    visuals: {
      keysStripped: {},
      slotsStripped: {},
      loadoutsDropped: {},
      assetsRemapped: 0,
      assetsDropped: 0,
      assetRemaps: {},
      slotsRenamed: {},
      emptyVisualsBuilt: 0,
      elementsTrimmedForSize: 0,
      maxJsonBytes: 0,
      avgJsonBytes: 0,
    },
    ratings: {
      adjustment: opts.ratingAdjustment,
      adjustPhysicals: opts.adjustPhysicals,
      valuesChanged: 0,
      clampedLow: 0,
      clampedHigh: 0,
      avgOverallBefore: 0,
      avgOverallAfter: 0,
    },
    durationMs: 0,
    warnings: [],
  };
}

/** Map any generic head to one of the Madden 26 draft heads (each has an exact generic 3D portrait). */
export function pickM26Head(head: unknown, skinTone: unknown, seed: number): string {
  const h = typeof head === 'string' ? head : '';
  if (M26_HEAD_SET.has(h)) return h;
  let query = h;
  if (!/^gen_\d+_/.test(query)) {
    const tone = Number(skinTone);
    query = Number.isInteger(tone) && tone >= 1 && tone <= 7 ? `gen_${tone}_${h.replace(/^gen_/, '')}` : h;
  }
  const res = findGenericPortrait(query || 'gen_', seed);
  return res && M26_HEAD_SET.has(res.matchedHead) ? res.matchedHead : Object.keys(M26_DRAFT_HEADS)[seed % M26_HEAD_SET.size];
}

/** Replace a head's skin tone prefix (Madden 25 stores the real tone separately, in `skinTone`). */
function withSkinTone(head: string, skinTone: unknown): string {
  const tone = Number(skinTone);
  if (!Number.isInteger(tone) || tone < 1) return head;
  const t = Math.min(7, tone); // M25 tone 8 (darkest) -> M26 7
  return /^gen_\d+_/.test(head) ? head.replace(/^gen_\d+_/, `gen_${t}_`) : `gen_${t}_${head.replace(/^gen_/, '')}`;
}

export type HeadSource = 'json' | 'portrait' | 'guess';

/**
 * Choose the Madden 26 draft head for a prospect. A head in the visuals JSON wins (for Madden 25 with
 * its `skinTone` applied). Without one (Madden 24 "{}"), the prospect's generic portrait ID decides:
 * an exact M26 generic portrait gives its head; a known legacy portrait gives a same-tone head;
 * otherwise a deterministic pick.
 */
export function chooseM26Head(src: Json | undefined, portraitId: number, seed: number, legacy: boolean): { head: string; source: HeadSource } {
  const srcHead = typeof src?.genericHeadName === 'string' ? src.genericHeadName : '';
  if (srcHead) {
    if (legacy && src?.skinTone !== undefined) {
      const toned = withSkinTone(srcHead, src.skinTone);
      return { head: M26_HEAD_SET.has(toned) ? toned : pickM26Head(toned, undefined, seed), source: 'json' };
    }
    return { head: pickM26Head(srcHead, src?.skinTone, seed), source: 'json' };
  }
  const exact = PORTRAIT_HEADS.get(portraitId);
  if (exact) return { head: exact, source: 'portrait' };
  const hint = LEGACY_PORTRAIT_HEADS[portraitId];
  if (hint) return { head: pickM26Head(withSkinTone(hint, src?.skinTone), undefined, seed), source: 'portrait' };
  return { head: pickM26Head('', src?.skinTone, seed), source: 'guess' };
}

/** Whether a slot / asset pair is valid in the built-in Madden 26 draft class catalog. */
export function isValidM26Asset(slotType: string, asset: string): boolean {
  return SLOT_ASSETS.get(slotType)?.has(asset) ?? false;
}

interface SanitizeContext {
  report: DraftConversionReport;
  bodyType: number;
  head: string;
  /** Prospect position: gives default gear when the source has no on-field loadout at all. */
  position?: number;
}

/** Rebuild a prospect's visuals JSON using only Madden 26 keys, loadouts, slotTypes and assets. */
export function sanitizeDraftVisuals(src: Json, ctx: SanitizeContext): Json {
  const v = ctx.report.visuals;
  for (const k of Object.keys(src)) if (!TOP_KEYS.has(k)) bump(v.keysStripped, k);

  const loadouts: Json[] = [];
  const seen = new Set<string>();
  for (const lo of Array.isArray(src.loadouts) ? src.loadouts : []) {
    if (!isObj(lo)) continue;
    const sig = `${typeof lo.loadoutType === 'string' ? lo.loadoutType : ''}|${typeof lo.loadoutCategory === 'string' ? lo.loadoutCategory : ''}`;
    const allowed = LOADOUT_SLOTS.get(sig);
    if (!allowed || seen.has(sig)) {
      bump(v.loadoutsDropped, seen.has(sig) ? `${sig} (duplicate)` : sig);
      continue;
    }
    seen.add(sig);
    const out: Json = {};
    for (const [k, val] of Object.entries(lo)) {
      if (!LOADOUT_KEYS.has(k)) {
        bump(v.keysStripped, `loadout.${k}`);
        continue;
      }
      if (k !== 'loadoutElements') out[k] = val;
    }
    const elements: Json[] = [];
    const usedSlots = new Set<string>();
    for (const el of Array.isArray(lo.loadoutElements) ? lo.loadoutElements : []) {
      if (!isObj(el) || typeof el.itemAssetName !== 'string') continue;
      const slot = typeof el.slotType === 'string' ? el.slotType : '';
      if (!allowed.has(slot)) {
        bump(v.slotsStripped, slot || '(none)');
        continue;
      }
      if (usedSlots.has(slot)) {
        bump(v.slotsStripped, `${slot || '(none)'} (duplicate)`);
        continue;
      }
      const e: Json = {};
      for (const [k, val] of Object.entries(el)) {
        if (!ELEMENT_KEYS.has(k)) {
          bump(v.keysStripped, `element.${k}`);
          continue;
        }
        if (k === 'blends') {
          const blends = (Array.isArray(val) ? val : []).filter(isObj).map((b) => {
            const nb: Json = {};
            for (const [bk, bv] of Object.entries(b)) {
              if (BLEND_KEYS.has(bk) && typeof bv === 'number' && Number.isFinite(bv)) nb[bk] = bv;
              else bump(v.keysStripped, `blends.${bk}`);
            }
            return nb;
          });
          if (blends.some((b) => Object.keys(b).length)) e.blends = blends.filter((b) => Object.keys(b).length);
          continue;
        }
        e[k] = val;
      }
      const asset = el.itemAssetName;
      if (!isValidM26Asset(slot, asset)) {
        const res = matcherFor(slot).match(asset);
        const key = `${slot || '(none)'}:${asset}`;
        const entry = (v.assetRemaps[key] ??= { to: res.value, count: 0, reason: res.reason });
        entry.count++;
        if (res.value === null) {
          v.assetsDropped++;
          continue;
        }
        v.assetsRemapped++;
        e.itemAssetName = res.value;
      }
      usedSlots.add(slot);
      elements.push(e);
    }
    out.loadoutElements = elements;
    loadouts.push(out);
  }

  // Base loadout always carries the body type matching the struct byte.
  const bodyAsset = `${BODY_TYPE_NAMES[ctx.bodyType] ?? 'Standard'}_BodyType`;
  let base = loadouts.find((l) => l.loadoutCategory === 'Base');
  if (!base) {
    base = { loadoutCategory: 'Base', loadoutElements: [] };
    loadouts.push(base);
  }
  const baseEls = base.loadoutElements as Json[];
  const bt = baseEls.find((e) => e.slotType === 'CharacterBodyType');
  if (bt) bt.itemAssetName = bodyAsset;
  else baseEls.push({ itemAssetName: bodyAsset, slotType: 'CharacterBodyType' });
  const pofIdx = loadouts.findIndex((l) => l.loadoutType === 'PlayerOnField');
  if (ctx.position !== undefined && (pofIdx < 0 || (loadouts[pofIdx].loadoutElements as Json[]).length === 0)) {
    // Empty visuals (Madden 24 "{}"): give the prospect complete, valid Madden 26 gear.
    if (pofIdx >= 0) loadouts.splice(pofIdx, 1);
    loadouts.unshift(defaultPlayerOnField(ctx.position));
    v.emptyVisualsBuilt++;
  } else if (pofIdx < 0) loadouts.unshift({ loadoutType: 'PlayerOnField', loadoutElements: [] });
  loadouts.sort((a, b) => (a.loadoutType === 'PlayerOnField' ? -1 : 0) - (b.loadoutType === 'PlayerOnField' ? -1 : 0));

  const out: Json = {};
  if (ctx.bodyType > 0) out.bodyType = BODY_TYPE_NAMES[ctx.bodyType];
  out.genericHeadName = ctx.head;
  out.loadouts = loadouts;
  return out;
}

/** Serialise visuals JSON, dropping cosmetic elements if it would not fit in the M26 buffer. */
export function fitJson(json: Json, report: DraftConversionReport): string {
  let text = JSON.stringify(json);
  if (Buffer.byteLength(text, 'utf8') <= M26_JSON_MAX_BYTES) return text;
  const pof = (json.loadouts as Json[]).find((l) => l.loadoutType === 'PlayerOnField');
  const els = (pof?.loadoutElements ?? []) as Json[];
  const order = [...TRIM_ORDER];
  while (Buffer.byteLength(text, 'utf8') > M26_JSON_MAX_BYTES) {
    let idx = -1;
    while (idx < 0 && order.length) {
      const slot = order.shift()!;
      idx = els.findIndex((e) => e.slotType === slot);
      if (idx >= 0) order.unshift(slot); // the slot may appear again; retry it next round
    }
    if (idx < 0) idx = els.findIndex((e) => e.slotType !== undefined && e.slotType !== 'HeadWear');
    if (idx < 0) throw new DraftClassError('Visuals JSON does not fit the Madden 26 4,096-byte buffer');
    els.splice(idx, 1);
    report.visuals.elementsTrimmedForSize++;
    text = JSON.stringify(json);
  }
  return text;
}

export interface RatingAdjustStats {
  valuesChanged: number;
  clampedLow: number;
  clampedHigh: number;
}

/** Whether `adjustRatings` touches the given rating. */
export function isAdjustable(name: RatingName, adjustPhysicals: boolean): boolean {
  if (NON_RATING_FIELDS.has(name)) return false;
  if (PHYSICAL_RATINGS.has(name) || DURABILITY_RATINGS.has(name)) return adjustPhysicals;
  return true;
}

/**
 * Shift ratings by `delta`. Adjusted values stay within [12, 99]; a rating already below 12
 * (e.g. a QB-only rating on a lineman) is never raised by a negative adjustment, and vice versa.
 */
export function adjustRatings(ratings: number[], delta: number, adjustPhysicals: boolean, stats?: RatingAdjustStats): number[] {
  if (!delta) return ratings.slice();
  return ratings.map((v, i) => {
    const name = RATING_NAMES[i];
    if (!name || !isAdjustable(name, adjustPhysicals) || v > RATING_CEIL) return v;
    let n = v + delta;
    if (delta < 0 && n < RATING_FLOOR) {
      n = Math.min(v, RATING_FLOOR);
      if (stats) stats.clampedLow++;
    } else if (delta > 0 && n > RATING_CEIL) {
      n = RATING_CEIL;
      if (stats) stats.clampedHigh++;
    }
    if (n !== v && stats) stats.valuesChanged++;
    return n;
  });
}

function parseJson(text: string): Json | undefined {
  try {
    const j = JSON.parse(text);
    return isObj(j) ? j : undefined;
  } catch {
    return undefined;
  }
}

/** Normalise and validate convert options. */
export function normalizeDraftOptions(opts: DraftConvertOptions = {}): Required<Pick<DraftConvertOptions, 'ratingAdjustment' | 'adjustPhysicals'>> {
  const adj = opts.ratingAdjustment ?? 0;
  if (!Number.isInteger(adj) || adj < RATING_ADJUSTMENT_MIN || adj > RATING_ADJUSTMENT_MAX) {
    throw new DraftClassError(`ratingAdjustment must be an integer from ${RATING_ADJUSTMENT_MIN} to +${RATING_ADJUSTMENT_MAX} (got ${String(opts.ratingAdjustment)})`);
  }
  return { ratingAdjustment: adj, adjustPhysicals: opts.adjustPhysicals === true };
}

export interface DraftConversionResult {
  outputBuffer: Buffer;
  report: DraftConversionReport;
}

/**
 * Convert a Madden 24, Madden 25 or Madden 27 `CAREERDRAFT-*` file to a Madden 26 draft class.
 * No Madden 26 base file is needed.
 */
export function convertDraftClass(sourceBuffer: Buffer, options: DraftConvertOptions = {}): DraftConversionResult {
  const started = Date.now();
  const opts = normalizeDraftOptions(options);
  const file = readDraftClass(sourceBuffer);
  if (file.layout.dcVer === M26_LAYOUT.dcVer) throw new DraftClassError('This is already a Madden 26 draft class (dcVer 5) - nothing to convert');
  const legacy = isLegacyLayout(file.layout);
  const report = newReport(file, sourceBuffer.length, opts);
  const pr = report.prospects;
  const ratingStats: RatingAdjustStats = { valuesChanged: 0, clampedLow: 0, clampedHigh: 0 };
  let ovrBefore = 0;
  let ovrAfter = 0;
  let jsonTotal = 0;

  const out = file.prospects.map((p) => {
    const fields: ProspectFields = { ...p.fields, ratings: p.fields.ratings.slice(), unkBytes: p.fields.unkBytes.slice() };
    delete fields.m27Extra;
    if (p.fields.m27Extra?.some((b) => b !== 0)) pr.m27ExtraBytesDropped++;
    // Madden 24 / 25-only struct data (26 trait bytes, head index, M24 blocks) has no M26 home.
    for (const k of ['legacyTraits', 'genericHeadId', 'm24Block', 'm24Tail'] as const) delete fields[k];
    const f0 = p.fields;
    if (f0.legacyTraits?.some((b) => b !== 0) || f0.genericHeadId || f0.m24Block?.some((b) => b !== 0) || f0.m24Tail?.some((b) => b !== 0)) pr.legacyDataDropped++;
    fields.traitPredictability = 0;
    fields.unkByte143 = 0;
    // Madden 24 / 25 mark "no commentary name" with 0x7FFF / 0x1FFF; Madden 26 uses 0.
    if (legacy && LEGACY_COMMENTARY_NONE.has(fields.commentaryId)) {
      fields.commentaryId = 0;
      pr.commentaryIdsCleared++;
    }

    // Cyber faces / face scans do not exist in Madden 26.
    if (fields.assetName) {
      pr.cyberfacesStripped++;
      fields.assetName = '';
    }

    // Madden 27 "Freshman" (Lean) body type has no Madden 26 draft-class equivalent; use Thin.
    if (fields.bodyType >= BODY_TYPE_NAMES.length) {
      pr.bodyTypesRemapped++;
      fields.bodyType = fields.bodyType === 4 ? 1 : 0;
    }

    const parsed = parseJson(p.jsonText);
    if (!parsed) report.warnings.push(`Prospect ${p.index} (${fields.firstName} ${fields.lastName}): unreadable visuals JSON replaced with defaults`);
    const src = parsed && legacy ? upgradeLegacyVisuals(parsed, report.visuals.slotsRenamed) : parsed;

    // Some edited classes carry impossible heights (0 in-game = invisible / broken player models).
    if (fields.heightInches < HEIGHT_MIN || fields.heightInches > HEIGHT_MAX) {
      const fixed = POSITION_HEIGHT[fields.position] ?? 74;
      report.warnings.push(`Prospect ${p.index} (${fields.firstName} ${fields.lastName}): height ${fields.heightInches} in. is impossible; set to ${fixed} in.`);
      fields.heightInches = fixed;
      pr.heightsFixed++;
    }

    // Madden 24 / 25 have no body type byte: use the JSON's bodyType if any, else derive it.
    if (legacy) {
      const named = typeof src?.bodyType === 'string' ? M26_BODY_TYPES[src.bodyType] : undefined;
      fields.bodyType = named ?? deriveBodyType(fields.position, fields.rawWeight + 160);
      if (named === undefined) pr.bodyTypesDerived++;
    }

    const seed = stableHash(`${fields.firstName} ${fields.lastName} ${p.index}`);
    const srcHead = typeof src?.genericHeadName === 'string' ? src.genericHeadName : '';
    const { head, source: headSource } = chooseM26Head(src, fields.portraitId, seed, legacy);
    if (headSource === 'portrait') pr.headsFromPortrait++;
    else if (headSource === 'guess') pr.headsGuessed++;
    if (head === srcHead) pr.headsKept++;
    else {
      pr.headsRemapped++;
      const e = (pr.headRemaps[srcHead || '(empty)'] ??= { to: head, count: 0 });
      e.count++;
    }
    const jsonText = fitJson(sanitizeDraftVisuals(src ?? {}, { report, bodyType: fields.bodyType, head, position: fields.position }), report);
    const jsonBytes = Buffer.byteLength(jsonText, 'utf8');
    report.visuals.maxJsonBytes = Math.max(report.visuals.maxJsonBytes, jsonBytes);
    jsonTotal += jsonBytes;

    // Exact generic 3D portrait for the head => no black silhouettes.
    const portrait = GENERIC_HEAD_PORTRAITS[head];
    if (portrait !== fields.portraitId) pr.portraitsChanged++;
    fields.portraitId = portrait;
    pr.portraitsAssigned++;

    // Avoid Madden's slow default qbStyle=0 on QBs (e.g. custom M27 classes that left throwing motion unset).
    if (fields.position === 0 && fields.qbStyle === 0) {
      fields.qbStyle = (seed % 13) + 1;
    }

    ovrBefore += fields.ratings[0];
    fields.ratings = adjustRatings(fields.ratings, opts.ratingAdjustment, opts.adjustPhysicals, ratingStats);
    ovrAfter += fields.ratings[0];

    const enc = encodeProspectStruct(M26_LAYOUT, fields);
    if (enc.truncated.length) {
      pr.namesTruncated++;
      report.warnings.push(`Prospect ${p.index} (${fields.firstName} ${fields.lastName}): truncated ${enc.truncated.join(', ')} to fit Madden 26`);
    }
    pr.converted++;
    return { jsonText, struct: enc.buffer };
  });

  const timestamp = timestampFromDate(options.timestamp ?? new Date());
  const outputBuffer = writeDraftClass(M26_LAYOUT, {
    headerTemplate: M26_DRAFT_HEADER_TEMPLATE,
    rosterName: M26_DRAFT_ROSTER_NAME,
    timestamp,
    prospects: out,
  });

  const n = Math.max(1, out.length);
  report.output.prospects = out.length;
  report.output.timestamp = timestamp;
  report.output.fileSize = outputBuffer.length;
  report.visuals.avgJsonBytes = Math.round(jsonTotal / n);
  Object.assign(report.ratings, ratingStats, {
    avgOverallBefore: Math.round((ovrBefore / n) * 10) / 10,
    avgOverallAfter: Math.round((ovrAfter / n) * 10) / 10,
  });
  if (file.nonZeroPadding) report.warnings.push(`Source has ${file.nonZeroPadding} non-zero bytes after the last prospect (ignored)`);
  if (pr.headsGuessed) {
    report.warnings.push(`${pr.headsGuessed} prospect(s) had no generic head and an unknown portrait ID; each was given a deterministic Madden 26 generic head`);
  }
  report.durationMs = Date.now() - started;
  return { outputBuffer, report };
}

/** Summarise a Madden 24, 25, 26 or 27 draft class. */
export function inspectDraftClass(buffer: Buffer): DraftInspection {
  const file = readDraftClass(buffer);
  const positions: Record<string, number> = {};
  const devTraits: Record<string, number> = {};
  const rounds: Record<string, number> = {};
  const sums = new Array<number>(RATING_NAMES.length).fill(0);
  let cyberfaces = 0;
  let maxJson = 0;
  for (const p of file.prospects) {
    const fl = p.fields;
    bump(positions, POSITION_NAMES[fl.position] ?? `#${fl.position}`);
    bump(devTraits, DEV_TRAIT_NAMES[fl.devTrait] ?? `#${fl.devTrait}`);
    bump(rounds, fl.draftRound >= 1 && fl.draftRound <= 7 ? String(fl.draftRound) : 'UDFA');
    fl.ratings.forEach((r, i) => (sums[i] += r));
    if (fl.assetName) cyberfaces++;
    maxJson = Math.max(maxJson, Buffer.byteLength(p.jsonText, 'utf8'));
  }
  const n = Math.max(1, file.prospects.length);
  const avgRatings: Partial<Record<RatingName, number>> = {};
  RATING_NAMES.forEach((name, i) => {
    if (!NON_RATING_FIELDS.has(name)) avgRatings[name] = Math.round((sums[i] / n) * 10) / 10;
  });
  const sample = [...file.prospects]
    .sort((a, b) => b.fields.ratings[0] - a.fields.ratings[0])
    .slice(0, 10)
    .map((p) => ({
      name: `${p.fields.firstName} ${p.fields.lastName}`.trim(),
      position: POSITION_NAMES[p.fields.position] ?? String(p.fields.position),
      overall: p.fields.ratings[0],
      round: p.fields.draftRound,
    }));
  return {
    game: file.layout.game,
    dcVer: file.header.dcVer,
    fileSize: buffer.length,
    expectedFileSize: file.layout.fileSize,
    sizeValid: buffer.length === file.layout.fileSize,
    capacity: (file.layout.fileSize - 70) / file.layout.recordSize,
    prospects: file.prospects.length,
    rosterName: file.header.rosterName,
    timestamp: file.header.timestamp,
    cyberfaces,
    jsonBufferSize: file.layout.jsonSize,
    maxJsonBytes: maxJson,
    avgOverall: avgRatings.overall ?? 0,
    avgRatings,
    positions,
    devTraits,
    rounds,
    sample,
  };
}

/** Output filename in Madden's CAREERDRAFT-<name> form (no extra hyphens / path characters). */
export function draftOutputFilename(sourceName: string, draftName?: string): string {
  const clean = (raw: string) =>
    raw
      .split(/[\\/]/)
      .pop()!
      .replace(/^CAREERDRAFT-/i, '')
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
  if (draftName && draftName.trim()) {
    const custom = clean(draftName.trim());
    if (custom) return `CAREERDRAFT-${custom}`;
  }
  return `CAREERDRAFT-${clean(sourceName || 'Converted') || 'Converted'}_M26`;
}
