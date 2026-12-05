/**
 * Madden `CAREERDRAFT-*` draft class files (PC), uncompressed FBCHUNKS container.
 *
 * File layout (little endian):
 *   0x00  char[8]   "FBCHUNKS"
 *   0x08  u16       container version (1)
 *   0x0A  u32       header size after offset 0x12 (52 = 0x34)
 *   0x0E  u32       data size (= file size - 70)
 *   0x12  u32       header size + data size (= file size - 18)
 *   0x16  u16[6]    save timestamp: year, month, day, hour, minute, second
 *   0x22  char[28]  roster / build string, NUL padded ("Madden-26-RL12-9029966")
 *   0x3E  u32       draft class format version (4 = Madden 24 AND Madden 25, 5 = Madden 26, 7 = Madden 27)
 *   0x42  u32       prospect count
 *   0x46  ...       455 fixed-size prospect slots, zero padded:
 *                   [ visuals JSON (NUL terminated, NUL padded) | binary prospect struct ]
 *
 * There is no checksum anywhere in the file; the tail after the last prospect is all zeros.
 *
 * Madden 24 and Madden 25 both write dcVer 4, so those two are told apart by their fixed file size
 * (each game always writes all 455 slots): M24 = 4,600 + 336 byte records, M25 = 4,096 + 226.
 */

export type DraftGame = 'Madden 24' | 'Madden 25' | 'Madden 26' | 'Madden 27';

export interface DraftLayout {
  game: DraftGame;
  /** Draft class format version stored at 0x3E. */
  dcVer: number;
  /** Size of the visuals JSON buffer (including NUL terminator / padding). */
  jsonSize: number;
  /** Size of the binary prospect struct. */
  structSize: number;
  /** jsonSize + structSize */
  recordSize: number;
  /** Total file size (header + capacity * recordSize). */
  fileSize: number;
}

export const DRAFT_HEADER_SIZE = 0x46;
export const DRAFT_CAPACITY = 455;
export const DRAFT_MAGIC = 'FBCHUNKS';

const layout = (game: DraftGame, dcVer: number, jsonSize: number, structSize: number): DraftLayout => ({
  game,
  dcVer,
  jsonSize,
  structSize,
  recordSize: jsonSize + structSize,
  fileSize: DRAFT_HEADER_SIZE + DRAFT_CAPACITY * (jsonSize + structSize),
});

export const M24_LAYOUT = layout('Madden 24', 4, 4600, 336); // 2,245,950 bytes
export const M25_LAYOUT = layout('Madden 25', 4, 4096, 226); // 1,966,580 bytes
export const M26_LAYOUT = layout('Madden 26', 5, 4096, 200); // 1,954,750 bytes
export const M27_LAYOUT = layout('Madden 27', 7, 5632, 244); // 2,673,650 bytes
export const DRAFT_LAYOUTS: readonly DraftLayout[] = [M24_LAYOUT, M25_LAYOUT, M26_LAYOUT, M27_LAYOUT];
/** Layouts that predate Madden 26 (58 rating bytes, 26 trait bytes, no struct body type). */
export const isLegacyLayout = (l: DraftLayout): boolean => l.dcVer === 4;

export const DRAFT_HEADER_OFFSETS = {
  magic: 0x00,
  version: 0x08,
  headerSize: 0x0a,
  dataSize: 0x0e,
  payloadSize: 0x12,
  timestamp: 0x16,
  rosterName: 0x22,
  rosterNameLength: 28,
  dcVer: 0x3e,
  count: 0x42,
} as const;

export interface DraftTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface DraftHeader {
  version: number;
  headerSize: number;
  dataSize: number;
  payloadSize: number;
  timestamp: DraftTimestamp;
  rosterName: string;
  dcVer: number;
  count: number;
}

/**
 * The 59 rating bytes, in file order (identical order in Madden 26 and Madden 27). Madden 24 / 25
 * store 58: the same order without `unkRating1` (index 22), which is 127 in every M26 / M27 file.
 * Verified by inserting the missing byte at every possible index and correlating per-position
 * rating averages with the Madden 26 class: index 22 wins clearly (r = 0.993 M24, 0.932 M25).
 * Names follow the Madden 26 draft class template (WiiExpertise/MaddenFileFormats) and were
 * verified against per-position averages of the Madden 26 roster PLAY table.
 */
export const RATING_NAMES = [
  'overall',
  'acceleration',
  'agility',
  'awareness',
  'ballCarrierVision',
  'blockShedding',
  'breakSack',
  'breakTackle',
  'carrying',
  'catching',
  'catchInTraffic',
  'changeOfDirection',
  'finesseMoves',
  'hitPower',
  'impactBlocking',
  'injury',
  'jukeMove',
  'jumping',
  'kickAccuracy',
  'kickPower',
  'kickReturn',
  'leadBlock',
  'unkRating1',
  'manCoverage',
  'passBlockFinesse',
  'passBlockPower',
  'passBlock',
  'personality',
  'playAction',
  'playRecognition',
  'powerMoves',
  'pressCoverage',
  'pursuit',
  'release',
  'shortRouteRunning',
  'mediumRouteRunning',
  'deepRouteRunning',
  'runBlockFinesse',
  'runBlockPower',
  'runBlock',
  'runningStyle',
  'spectacularCatch',
  'speed',
  'spinMove',
  'stamina',
  'stiffArm',
  'strength',
  'tackle',
  'throwAccuracyDeep',
  'throwAccuracyMid',
  'throwAccuracy',
  'throwAccuracyShort',
  'throwOnTheRun',
  'throwPower',
  'throwUnderPressure',
  'toughness',
  'trucking',
  'zoneCoverage',
  'morale',
] as const;

export type RatingName = (typeof RATING_NAMES)[number];
export const RATING_COUNT = RATING_NAMES.length; // 59
/** Index of the rating byte that Madden 24 / 25 do not store. */
export const LEGACY_MISSING_RATING = 22; // unkRating1
/** Value Madden 26 / 27 store in unkRating1 for every prospect. */
export const UNK_RATING1_DEFAULT = 127;

/** Athletic ratings that are only shifted when `adjustPhysicals` is set. */
export const PHYSICAL_RATINGS: ReadonlySet<RatingName> = new Set<RatingName>([
  'speed',
  'acceleration',
  'agility',
  'changeOfDirection',
  'strength',
  'jumping',
]);
/** Durability ratings, grouped with physicals (only shifted when `adjustPhysicals` is set). */
export const DURABILITY_RATINGS: ReadonlySet<RatingName> = new Set<RatingName>(['injury', 'stamina', 'toughness']);
/** Bytes inside the rating block that are not 0-99 ratings and are never adjusted. */
export const NON_RATING_FIELDS: ReadonlySet<RatingName> = new Set<RatingName>(['unkRating1', 'personality', 'runningStyle', 'morale']);

/** Decoded binary prospect struct (game-independent view). */
export interface ProspectFields {
  firstName: string;
  lastName: string;
  homeState: number;
  homeTown: string;
  college: number;
  birthDate: number;
  age: number;
  heightInches: number;
  /** Stored weight (pounds - 160). */
  rawWeight: number;
  position: number;
  archetype: number;
  jerseyNum: number;
  draftable: number;
  draftPick: number;
  draftRound: number;
  /** 59 bytes in RATING_NAMES order. */
  ratings: number[];
  devTrait: number;
  bodyType: number;
  /** M26 only (M27 dropped it); 0 in every known file. */
  traitPredictability: number;
  /** M26 only (M27 dropped it); 0 in every known file. */
  unkByte143: number;
  handedness: number;
  portraitId: number;
  qbStyle: number;
  qbStance: number;
  unkBytes: number[];
  visMoveType: number;
  unkByte2: number;
  commentaryId: number;
  /** Cyber face / face scan asset name; empty for generic-head prospects. */
  assetName: string;
  /** M27 only: trailing 42 bytes (persona / face DNA data), not representable in M26. */
  m27Extra?: Buffer;
  /** M24 / M25 only: 26 per-prospect trait bytes (big hitter, clutch, ... run after catch); M26 dropped them. */
  legacyTraits?: number[];
  /** M24 / M25 only: generic head index (u16); 0 in every known file. */
  genericHeadId?: number;
  /** M24 only: 98 bytes between unkByte143 and genericHeadId (two 0.5 floats at +64 / +68, rest 0). */
  m24Block?: Buffer;
  /** M24 only: 12 bytes between unkBytes and unkByte2 (constant 6 at +0, small flags at +4 / +6). */
  m24Tail?: Buffer;
}

export interface DraftProspect {
  index: number;
  /** Raw JSON text (without NUL padding). */
  jsonText: string;
  /** Raw binary struct bytes. */
  struct: Buffer;
  fields: ProspectFields;
}

export interface DraftClassFile {
  layout: DraftLayout;
  header: DraftHeader;
  prospects: DraftProspect[];
  /** Non-zero bytes found after the last prospect (should be 0). */
  nonZeroPadding: number;
  /** Non-zero bytes found after the NUL terminator inside JSON buffers (should be 0). */
  nonZeroJsonPadding: number;
}

export interface DraftConvertOptions {
  /** Shift ratings by this amount (-15..+10, default 0). */
  ratingAdjustment?: number;
  /** Also shift physical / durability ratings (speed, acceleration, agility, change of direction, strength, jumping, injury, stamina, toughness). Default false. */
  adjustPhysicals?: boolean;
  /** Output file display name (only used for the output filename by the CLI / server). */
  draftName?: string;
  /** Timestamp written to the header (default: now). */
  timestamp?: Date;
}

export interface DraftInspection {
  game: DraftGame;
  dcVer: number;
  fileSize: number;
  expectedFileSize: number;
  sizeValid: boolean;
  capacity: number;
  prospects: number;
  rosterName: string;
  timestamp: DraftTimestamp;
  cyberfaces: number;
  jsonBufferSize: number;
  maxJsonBytes: number;
  avgOverall: number;
  avgRatings: Partial<Record<RatingName, number>>;
  positions: Record<string, number>;
  devTraits: Record<string, number>;
  rounds: Record<string, number>;
  sample: { name: string; position: string; overall: number; round: number }[];
}

export interface DraftConversionReport {
  source: { game: DraftGame; dcVer: number; prospects: number; rosterName: string; fileSize: number };
  output: { game: DraftGame; dcVer: number; prospects: number; rosterName: string; fileSize: number; timestamp: DraftTimestamp };
  prospects: {
    converted: number;
    cyberfacesStripped: number;
    headsKept: number;
    headsRemapped: number;
    headRemaps: Record<string, { to: string; count: number }>;
    portraitsAssigned: number;
    portraitsChanged: number;
    namesTruncated: number;
    bodyTypesRemapped: number;
    m27ExtraBytesDropped: number;
    /** M24 / M25: body types derived (source struct has no body type byte). */
    bodyTypesDerived: number;
    /** Prospects with no head in their visuals JSON (e.g. M24 "{}") whose head came from their portrait ID. */
    headsFromPortrait: number;
    /** Prospects with no head and an unknown portrait ID: given a deterministic generic head. */
    headsGuessed: number;
    /** M24 / M25: prospects whose legacy-only struct data (traits etc.) was dropped. */
    legacyDataDropped: number;
    /** M24 / M25: "no commentary" sentinels (0x7FFF / 0x1FFF) rewritten to Madden 26's 0. */
    commentaryIdsCleared: number;
    /** Impossible heights (e.g. 0 in some edited M24 classes) replaced with a position-typical height. */
    heightsFixed: number;
  };
  visuals: {
    keysStripped: Record<string, number>;
    slotsStripped: Record<string, number>;
    loadoutsDropped: Record<string, number>;
    assetsRemapped: number;
    assetsDropped: number;
    assetRemaps: Record<string, { to: string | null; count: number; reason: string }>;
    /** M24 / M25 slot names renamed to their Madden 26 names (GearHelmet -> HeadWear ...). */
    slotsRenamed: Record<string, number>;
    /** Prospects whose visuals JSON was empty ("{}") and was built from scratch. */
    emptyVisualsBuilt: number;
    elementsTrimmedForSize: number;
    maxJsonBytes: number;
    avgJsonBytes: number;
  };
  ratings: {
    adjustment: number;
    adjustPhysicals: boolean;
    valuesChanged: number;
    clampedLow: number;
    clampedHigh: number;
    avgOverallBefore: number;
    avgOverallAfter: number;
  };
  durationMs: number;
  warnings: string[];
}
