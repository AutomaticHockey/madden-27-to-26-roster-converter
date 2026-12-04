import type { ContractStats } from './contracts.ts';
import type { MatchMethod, PgidCollision } from './matcher.ts';
import type { VisualStats } from './visuals.ts';
import type { SourceVisualKind } from './blob.ts';

export type MatchedVisualMode = 'keep-m26' | 'm27-equipment-m26-face';

export interface ConvertOptions {
  /**
   * Visuals for players that exist in both rosters:
   *  - 'keep-m26' (default): full M26 BLOB (face + equipment), names/number synced from M27.
   *  - 'm27-equipment-m26-face': M26 face/head (ASNM, GENR, GNHD, skin) + sanitised M27 equipment.
   */
  matchedVisualMode?: MatchedVisualMode;
  /** Include the M27 INJY table (default false). */
  includeInjuries?: boolean;
  /** Assign matching M26 3D generic head portraits to players without an M26 photo instead of black silhouettes (default true). */
  genericPortraits?: boolean;
  /** Override the roster name stored in the FBCHUNKS header (max 27 chars). */
  rosterName?: string;
  /** Save timestamp written to the header. Default: now. `false` keeps the base roster's. */
  timestamp?: Date | false;
}

export interface ClampRecord {
  table: string;
  field: string;
  max: number;
  count: number;
  values: Record<string, number>;
  examples: string[];
}

export interface RosterSummary {
  game: string;
  year: number;
  rosterName: string;
  checksumValid: boolean;
  players: number;
  tables: Record<string, number>;
}

export interface SourceRosterSummary extends RosterSummary {
  /** Where the source keeps character visuals: BLOB (M26/M27), PLEX (M25), CVPM (M24). */
  visualTable: SourceVisualKind | null;
  /** Where the source keeps contracts: PLCT table (M27) or inline on PLAY (M24 / M25). */
  contractSource: 'PLCT' | 'PLAY';
}

export interface ConversionReport {
  generatedAt: string;
  durationMs: number;
  options: { matchedVisualMode: MatchedVisualMode; includeInjuries: boolean; genericPortraits: boolean };
  source: SourceRosterSummary;
  base: RosterSummary;
  output: {
    game: string;
    year: number;
    rosterName: string;
    fileSize: number;
    headerSize: number;
    decompressedSize: number;
    compressedSize: number;
    checksum: string;
    checksumValid: boolean;
    players: number;
    blobEntries: number;
    tables: Record<string, number>;
  };
  tables: {
    emitted: string[];
    droppedFromSource: string[];
    fieldsStripped: Record<string, string[]>;
    fieldsRestoredFromBase: string[];
    /** Fields that are never 0 in M26 but were 0 in the source; filled from the matched M26 player or the position mode. */
    fieldsZeroFilled: Record<string, number>;
  };
  players: {
    sourcePlayers: number;
    outputPlayers: number;
    matched: number;
    matchedBy: Record<MatchMethod, number>;
    newPlayers: number;
    newPlayerExamples: string[];
    basePlayersNotInSource: number;
    pgidCollisions: number;
    pgidCollisionExamples: PgidCollision[];
    duplicatePgidsSkipped: number;
  };
  contracts: ContractStats;
  portraits: { keptFromM26: number; keptFromM27: number; genericAssigned: number; reset: number };
  visuals: VisualStats & { asnmNotInBase: number; iscnCleared: number };
  depthChart: { kept: number; droppedOrphans: number };
  /** fromBase: the source had no DFTP table (Madden 24), so the base roster's draft picks were kept. */
  draftPicks: { kept: number; fromBase: boolean };
  /** fieldsFilledFromBase: M26-only TEAM fields copied from the base roster's team (by TGID). */
  teams: { kept: number; fieldsFilledFromBase: Record<string, number> };
  legends: { kept: number; dropped: number; remapped: number } | null;
  injuries: { requested: boolean; included: boolean; rows: number; dropped: number; sourceRows: number };
  clamped: ClampRecord[];
  warnings: string[];
}
