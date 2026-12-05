import {
  DRAFT_CAPACITY,
  DRAFT_HEADER_OFFSETS as H,
  DRAFT_HEADER_SIZE,
  DRAFT_LAYOUTS,
  DRAFT_MAGIC,
  LEGACY_MISSING_RATING,
  M24_LAYOUT,
  M25_LAYOUT,
  M26_LAYOUT,
  M27_LAYOUT,
  RATING_COUNT,
  UNK_RATING1_DEFAULT,
  type DraftClassFile,
  type DraftHeader,
  type DraftLayout,
  type DraftProspect,
  type DraftTimestamp,
  type ProspectFields,
} from './types.ts';

export class DraftClassError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DraftClassError';
  }
}

type FieldKind = 'str' | 'u8' | 'u16' | 'bytes' | 'ratings' | 'ratings58';
type FieldName = Exclude<keyof ProspectFields, never>;
interface FieldSpec {
  name: FieldName;
  kind: FieldKind;
  offset: number;
  size: number;
}

const f = (name: FieldName, kind: FieldKind, offset: number, size = kind === 'u16' ? 2 : 1): FieldSpec => ({ name, kind, offset, size });

/**
 * Madden 26 prospect struct (200 bytes). Every offset verified against CAREERDRAFT-GEMINIDRAFT
 * (402 prospects) and the Madden 26 draft class template.
 */
export const M26_STRUCT: readonly FieldSpec[] = [
  f('firstName', 'str', 0, 17),
  f('lastName', 'str', 17, 21),
  f('homeState', 'u8', 38),
  f('homeTown', 'str', 39, 27),
  f('college', 'u16', 66),
  f('birthDate', 'u16', 68),
  f('age', 'u8', 70),
  f('heightInches', 'u8', 71),
  f('rawWeight', 'u16', 72),
  f('position', 'u8', 74),
  f('archetype', 'u8', 75),
  f('jerseyNum', 'u8', 76),
  f('draftable', 'u8', 77),
  f('draftPick', 'u16', 78),
  f('draftRound', 'u8', 80),
  f('ratings', 'ratings', 81, RATING_COUNT), // 81..139
  f('devTrait', 'u8', 140),
  f('bodyType', 'u8', 141),
  f('traitPredictability', 'u8', 142),
  f('unkByte143', 'u8', 143),
  f('handedness', 'u16', 144),
  f('portraitId', 'u16', 146),
  f('qbStyle', 'u8', 148),
  f('qbStance', 'u8', 149),
  f('unkBytes', 'bytes', 150, 4),
  f('visMoveType', 'u8', 154),
  f('unkByte2', 'u8', 155),
  f('commentaryId', 'u16', 156),
  f('assetName', 'str', 158, 42), // 158..199
];

/**
 * Madden 27 prospect struct (244 bytes). Verified against CAREERDRAFT-2027DC/2028DC/2029DC
 * (3 x 389 prospects): firstName grew 17 -> 21 bytes (everything up to devTrait shifts by +4),
 * traitPredictability + unkByte143 were removed (shift back to +2 from handedness on), and
 * 42 trailing bytes (persona / face DNA) were appended.
 */
export const M27_STRUCT: readonly FieldSpec[] = [
  f('firstName', 'str', 0, 21),
  f('lastName', 'str', 21, 21),
  f('homeState', 'u8', 42),
  f('homeTown', 'str', 43, 27),
  f('college', 'u16', 70),
  f('birthDate', 'u16', 72),
  f('age', 'u8', 74),
  f('heightInches', 'u8', 75),
  f('rawWeight', 'u16', 76),
  f('position', 'u8', 78),
  f('archetype', 'u8', 79),
  f('jerseyNum', 'u8', 80),
  f('draftable', 'u8', 81),
  f('draftPick', 'u16', 82),
  f('draftRound', 'u8', 84),
  f('ratings', 'ratings', 85, RATING_COUNT), // 85..143
  f('devTrait', 'u8', 144),
  f('bodyType', 'u8', 145),
  f('handedness', 'u16', 146),
  f('portraitId', 'u16', 148),
  f('qbStyle', 'u8', 150),
  f('qbStance', 'u8', 151),
  f('unkBytes', 'bytes', 152, 4),
  f('visMoveType', 'u8', 156),
  f('unkByte2', 'u8', 157),
  f('commentaryId', 'u16', 158),
  f('assetName', 'str', 160, 42), // 160..201
  f('m27Extra', 'bytes', 202, 42), // 202..243
];

/**
 * Madden 25 prospect struct (226 bytes). Verified against CAREERDRAFT-2025DCV2/DCV5 (2 x 450
 * prospects) and WiiExpertise/madden-draft-class-tools (M25 reader). Same as Madden 26 up to
 * draftRound; then 58 ratings (no unkRating1), 26 trait bytes, no body type byte, and a u16
 * generic head index before handedness. Cyber face asset names (e.g. "CephusQuintez_20946")
 * sit at the very end, exactly like Madden 26.
 */
export const M25_STRUCT: readonly FieldSpec[] = [
  f('firstName', 'str', 0, 17),
  f('lastName', 'str', 17, 21),
  f('homeState', 'u8', 38),
  f('homeTown', 'str', 39, 27),
  f('college', 'u16', 66),
  f('birthDate', 'u16', 68),
  f('age', 'u8', 70),
  f('heightInches', 'u8', 71),
  f('rawWeight', 'u16', 72),
  f('position', 'u8', 74),
  f('archetype', 'u8', 75),
  f('jerseyNum', 'u8', 76),
  f('draftable', 'u8', 77),
  f('draftPick', 'u16', 78),
  f('draftRound', 'u8', 80),
  f('ratings', 'ratings58', 81, RATING_COUNT - 1), // 81..138
  f('legacyTraits', 'bytes', 139, 26), // 139..164
  f('devTrait', 'u8', 165),
  f('traitPredictability', 'u8', 166),
  f('unkByte143', 'u8', 167),
  f('genericHeadId', 'u16', 168),
  f('handedness', 'u16', 170),
  f('portraitId', 'u16', 172),
  f('qbStyle', 'u8', 174),
  f('qbStance', 'u8', 175),
  f('unkBytes', 'bytes', 176, 4),
  f('visMoveType', 'u8', 180),
  f('unkByte2', 'u8', 181),
  f('commentaryId', 'u16', 182),
  f('assetName', 'str', 184, 42), // 184..225
];

/**
 * Madden 24 prospect struct (336 bytes). Verified against CAREERDRAFT-2024DRAFT /
 * 24FULL7RNDDRAFT / 25FULL7RNDS (3 x 450 prospects): identical to Madden 25 through
 * traitPredictability / unkByte143, then a 98-byte block (two 0.5 floats, otherwise empty),
 * genericHeadId / handedness / portraitId / qbStyle / qbStance / unkBytes at M25 + 98, 12 more
 * unknown bytes, and visMoveType (0..98, same range as M26) / commentaryId / assetName at M25 + 110.
 * qbStyle is non-zero only for QBs, devTrait (0..3) tracks overall, portrait IDs use the same
 * generic portrait ID space as M25 / M26.
 */
export const M24_STRUCT: readonly FieldSpec[] = [
  ...M25_STRUCT.slice(0, M25_STRUCT.findIndex((s) => s.name === 'genericHeadId')),
  f('m24Block', 'bytes', 168, 98), // 168..265
  f('genericHeadId', 'u16', 266),
  f('handedness', 'u16', 268),
  f('portraitId', 'u16', 270),
  f('qbStyle', 'u8', 272),
  f('qbStance', 'u8', 273),
  f('unkBytes', 'bytes', 274, 4),
  f('m24Tail', 'bytes', 278, 12), // 278..289
  f('unkByte2', 'u8', 290),
  f('visMoveType', 'u8', 291),
  f('commentaryId', 'u16', 292),
  f('assetName', 'str', 294, 42), // 294..335
];

export function structSpec(layout: DraftLayout): readonly FieldSpec[] {
  switch (layout.game) {
    case 'Madden 24':
      return M24_STRUCT;
    case 'Madden 25':
      return M25_STRUCT;
    case 'Madden 27':
      return M27_STRUCT;
    default:
      return M26_STRUCT;
  }
}

/** Fields decoded as Buffers (opaque blobs); other 'bytes' fields decode as number[]. */
const BUFFER_FIELDS = new Set<string>(['m27Extra', 'm24Block', 'm24Tail']);

const readStr = (b: Buffer, off: number, size: number): string => {
  const s = b.subarray(off, off + size);
  const end = s.indexOf(0);
  return s.toString('latin1', 0, end < 0 ? size : end);
};

export function decodeProspectStruct(layout: DraftLayout, s: Buffer): ProspectFields {
  const out: Record<string, unknown> = { traitPredictability: 0, unkByte143: 0, bodyType: 0, unkByte2: 0 };
  for (const spec of structSpec(layout)) {
    switch (spec.kind) {
      case 'str':
        out[spec.name] = readStr(s, spec.offset, spec.size);
        break;
      case 'u8':
        out[spec.name] = s[spec.offset];
        break;
      case 'u16':
        out[spec.name] = s.readUInt16LE(spec.offset);
        break;
      case 'ratings':
        out[spec.name] = [...s.subarray(spec.offset, spec.offset + spec.size)];
        break;
      case 'ratings58': {
        // Madden 24 / 25: re-insert the missing unkRating1 so ratings always follow RATING_NAMES.
        const r = [...s.subarray(spec.offset, spec.offset + spec.size)];
        r.splice(LEGACY_MISSING_RATING, 0, UNK_RATING1_DEFAULT);
        out[spec.name] = r;
        break;
      }
      case 'bytes':
        out[spec.name] = BUFFER_FIELDS.has(spec.name) ? Buffer.from(s.subarray(spec.offset, spec.offset + spec.size)) : [...s.subarray(spec.offset, spec.offset + spec.size)];
        break;
    }
  }
  return out as unknown as ProspectFields;
}

export interface EncodeResult {
  buffer: Buffer;
  /** Names of string fields that had to be truncated to fit. */
  truncated: string[];
}

/** Encode a prospect struct for the given layout. Strings are truncated (on a byte boundary) to leave a NUL terminator. */
export function encodeProspectStruct(layout: DraftLayout, fields: ProspectFields): EncodeResult {
  const buf = Buffer.alloc(layout.structSize);
  const truncated: string[] = [];
  for (const spec of structSpec(layout)) {
    const v = (fields as unknown as Record<string, unknown>)[spec.name];
    switch (spec.kind) {
      case 'str': {
        const bytes = Buffer.from(String(v ?? ''), 'latin1');
        const max = spec.size - 1;
        if (bytes.length > max) truncated.push(spec.name);
        bytes.copy(buf, spec.offset, 0, Math.min(max, bytes.length));
        break;
      }
      case 'u8':
        buf[spec.offset] = clampInt(v, 0xff);
        break;
      case 'u16':
        buf.writeUInt16LE(clampInt(v, 0xffff), spec.offset);
        break;
      case 'ratings':
      case 'bytes': {
        const arr = (v ?? []) as ArrayLike<number>;
        for (let i = 0; i < spec.size && i < arr.length; i++) buf[spec.offset + i] = clampInt(arr[i], 0xff);
        break;
      }
      case 'ratings58': {
        const arr = Array.from((v ?? []) as ArrayLike<number>);
        arr.splice(LEGACY_MISSING_RATING, 1);
        for (let i = 0; i < spec.size && i < arr.length; i++) buf[spec.offset + i] = clampInt(arr[i], 0xff);
        break;
      }
    }
  }
  return { buffer: buf, truncated };
}

function clampInt(v: unknown, max: number): number {
  const n = Math.trunc(Number(v ?? 0));
  return Number.isFinite(n) ? Math.min(max, Math.max(0, n)) : 0;
}

/** Layout for a dcVer. dcVer 4 is shared by Madden 24 and Madden 25, so it needs the file size (or roster name) too. */
export function layoutForDcVer(dcVer: number, fileSize?: number, rosterName = ''): DraftLayout | undefined {
  const matches = DRAFT_LAYOUTS.filter((l) => l.dcVer === dcVer);
  if (matches.length <= 1) return matches[0];
  const bySize = matches.find((l) => l.fileSize === fileSize);
  if (bySize) return bySize;
  const year = /^Madden-(\d\d)-/.exec(rosterName)?.[1];
  return matches.find((l) => l.game === `Madden ${year}`);
}

export function readDraftHeader(buf: Buffer): DraftHeader {
  if (buf.length < DRAFT_HEADER_SIZE) throw new DraftClassError(`File too small to be a draft class (${buf.length} bytes)`);
  if (buf.toString('latin1', 0, 8) !== DRAFT_MAGIC) throw new DraftClassError('Not a Madden draft class: missing FBCHUNKS signature');
  const ts = H.timestamp;
  return {
    version: buf.readUInt16LE(H.version),
    headerSize: buf.readUInt32LE(H.headerSize),
    dataSize: buf.readUInt32LE(H.dataSize),
    payloadSize: buf.readUInt32LE(H.payloadSize),
    timestamp: {
      year: buf.readUInt16LE(ts),
      month: buf.readUInt16LE(ts + 2),
      day: buf.readUInt16LE(ts + 4),
      hour: buf.readUInt16LE(ts + 6),
      minute: buf.readUInt16LE(ts + 8),
      second: buf.readUInt16LE(ts + 10),
    },
    rosterName: readStr(buf, H.rosterName, H.rosterNameLength),
    dcVer: buf.readUInt32LE(H.dcVer),
    count: buf.readUInt32LE(H.count),
  };
}

/**
 * Detect the layout from (dcVer, file size): v5 = Madden 26, v7 = Madden 27, v4 = Madden 24
 * (2,245,950 bytes) or Madden 25 (1,966,580 bytes; roster name "Madden-2x-..." breaks a tie).
 * Falls back to the file size alone for an unknown dcVer.
 */
export function detectLayout(buf: Buffer, header = readDraftHeader(buf)): DraftLayout {
  const byVer = layoutForDcVer(header.dcVer, buf.length, header.rosterName);
  if (byVer) return byVer;
  const bySize = DRAFT_LAYOUTS.find((l) => l.fileSize === buf.length);
  if (bySize) return bySize;
  if (header.headerSize === 0x38) throw new DraftClassError('This looks like a ROSTER file, not a CAREERDRAFT draft class');
  throw new DraftClassError(
    `Unsupported draft class version ${header.dcVer} (${buf.length} bytes); expected Madden 24 / 25 (v4), Madden 26 (v5) or Madden 27 (v7)`,
  );
}

export function readDraftClass(buf: Buffer): DraftClassFile {
  const header = readDraftHeader(buf);
  const layout = detectLayout(buf, header);
  if (header.count > DRAFT_CAPACITY) throw new DraftClassError(`Prospect count ${header.count} exceeds the ${DRAFT_CAPACITY}-prospect capacity`);
  const needed = DRAFT_HEADER_SIZE + header.count * layout.recordSize;
  if (buf.length < needed) throw new DraftClassError(`Truncated ${layout.game} draft class: ${buf.length} bytes, need at least ${needed} for ${header.count} prospects`);

  const prospects: DraftProspect[] = [];
  let nonZeroJsonPadding = 0;
  for (let i = 0; i < header.count; i++) {
    const o = DRAFT_HEADER_SIZE + i * layout.recordSize;
    const js = buf.subarray(o, o + layout.jsonSize);
    let end = js.indexOf(0);
    if (end < 0) end = layout.jsonSize;
    for (let k = end; k < layout.jsonSize; k++) if (js[k] !== 0) nonZeroJsonPadding++;
    const struct = Buffer.from(buf.subarray(o + layout.jsonSize, o + layout.recordSize));
    prospects.push({ index: i, jsonText: js.toString('utf8', 0, end), struct, fields: decodeProspectStruct(layout, struct) });
  }
  let nonZeroPadding = 0;
  for (let k = needed; k < buf.length; k++) if (buf[k] !== 0) nonZeroPadding++;
  return { layout, header, prospects, nonZeroPadding, nonZeroJsonPadding };
}

export function timestampFromDate(d: Date): DraftTimestamp {
  return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds() };
}

export interface WriteDraftInput {
  /** Header template: bytes not described by DraftHeader (none known) are copied from here. */
  headerTemplate?: Buffer;
  rosterName: string;
  timestamp: DraftTimestamp;
  version?: number;
  prospects: { jsonText: string; struct: Buffer }[];
}

/** Serialise a complete draft class file of the given layout (fixed size, zero padded, no checksum). */
export function writeDraftClass(layout: DraftLayout, input: WriteDraftInput): Buffer {
  if (input.prospects.length > DRAFT_CAPACITY) throw new DraftClassError(`Too many prospects (${input.prospects.length} > ${DRAFT_CAPACITY})`);
  const out = Buffer.alloc(layout.fileSize);
  if (input.headerTemplate) input.headerTemplate.copy(out, 0, 0, DRAFT_HEADER_SIZE);
  out.write(DRAFT_MAGIC, 0, 'latin1');
  out.writeUInt16LE(input.version ?? 1, H.version);
  const headerSize = DRAFT_HEADER_SIZE - H.payloadSize; // 52
  const dataSize = layout.fileSize - DRAFT_HEADER_SIZE;
  out.writeUInt32LE(headerSize, H.headerSize);
  out.writeUInt32LE(dataSize, H.dataSize);
  out.writeUInt32LE(headerSize + dataSize, H.payloadSize);
  const t = input.timestamp;
  [t.year, t.month, t.day, t.hour, t.minute, t.second].forEach((v, i) => out.writeUInt16LE(v & 0xffff, H.timestamp + i * 2));
  out.fill(0, H.rosterName, H.rosterName + H.rosterNameLength);
  out.write(input.rosterName.slice(0, H.rosterNameLength - 1), H.rosterName, 'latin1');
  out.writeUInt32LE(layout.dcVer, H.dcVer);
  out.writeUInt32LE(input.prospects.length, H.count);

  input.prospects.forEach((p, i) => {
    const o = DRAFT_HEADER_SIZE + i * layout.recordSize;
    const json = Buffer.from(p.jsonText, 'utf8');
    if (json.length >= layout.jsonSize) throw new DraftClassError(`Prospect ${i}: visuals JSON is ${json.length} bytes, limit is ${layout.jsonSize - 1}`);
    if (p.struct.length !== layout.structSize) throw new DraftClassError(`Prospect ${i}: struct is ${p.struct.length} bytes, expected ${layout.structSize}`);
    json.copy(out, o);
    p.struct.copy(out, o + layout.jsonSize);
  });
  return out;
}

/** Re-serialise a parsed file (used for round-trip verification). Struct bytes are re-encoded from the decoded fields. */
export function rewriteDraftClass(file: DraftClassFile, original: Buffer): Buffer {
  return writeDraftClass(file.layout, {
    headerTemplate: original.subarray(0, DRAFT_HEADER_SIZE),
    rosterName: file.header.rosterName,
    timestamp: file.header.timestamp,
    version: file.header.version,
    prospects: file.prospects.map((p) => ({ jsonText: p.jsonText, struct: encodeProspectStruct(file.layout, p.fields).buffer })),
  });
}

export { M24_LAYOUT, M25_LAYOUT, M26_LAYOUT, M27_LAYOUT };
