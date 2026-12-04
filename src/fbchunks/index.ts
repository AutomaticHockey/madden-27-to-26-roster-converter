import zlib from 'node:zlib';
import { crc32Bzip2 } from './crc.ts';

export { crc32Bzip2 } from './crc.ts';

/**
 * FBCHUNKS roster container (Madden 21+ PC rosters).
 *
 * Layout (all little endian), 74-byte header followed by a zlib stream and zero padding:
 *   0x00  char[8]  "FBCHUNKS"
 *   0x08  u16      container version (1)
 *   0x0A  u32      0x38 (56)
 *   0x0E  u32      data region size (0x600000) -> total file size = 74 + region
 *   0x12  u32      decompressed TDB2 size
 *   0x16  u16      game year (2026 = Madden 26, 2027 = Madden 27)
 *   0x18  u16      2
 *   0x1A  u32      CRC-32/BZIP2 of the decompressed TDB2 stream
 *   0x1E  u16      56
 *   0x20  u16      96
 *   0x22  u16[6]   save timestamp: year, month, day, hour, minute, second
 *   0x2E  char[28] roster name, NUL padded (e.g. "Madden-26-RL12-9029966")
 *   0x4A  ...      zlib (RFC1950) stream, then zero padding up to 74 + region size
 */

export const FBCHUNKS_MAGIC = 'FBCHUNKS';
export const HEADER_SIZE = 0x4a;
export const OFFSETS = {
  version: 0x08,
  unk0A: 0x0a,
  regionSize: 0x0e,
  decompressedSize: 0x12,
  year: 0x16,
  unk18: 0x18,
  checksum: 0x1a,
  unk1E: 0x1e,
  unk20: 0x20,
  timestamp: 0x22,
  name: 0x2e,
  nameLength: HEADER_SIZE - 0x2e,
} as const;

export interface FbchunksTimestamp {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

export interface FbchunksHeader {
  version: number;
  regionSize: number;
  decompressedSize: number;
  year: number;
  checksum: number;
  timestamp: FbchunksTimestamp;
  name: string;
  raw: Buffer;
}

export interface FbchunksFile {
  header: FbchunksHeader;
  /** Decompressed TDB2 stream. */
  data: Buffer;
  compressedLength: number;
  /** Bytes after the zlib stream that are not zero (should be 0). */
  nonZeroPadding: number;
  checksumValid: boolean;
  sizeValid: boolean;
}

export class FbchunksError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FbchunksError';
  }
}

export function readHeader(buf: Buffer): FbchunksHeader {
  if (buf.length < HEADER_SIZE) throw new FbchunksError(`File too small (${buf.length} bytes) to be an FBCHUNKS roster`);
  if (buf.toString('latin1', 0, 8) !== FBCHUNKS_MAGIC) throw new FbchunksError('Missing FBCHUNKS signature — not a Madden roster file');
  const ts = OFFSETS.timestamp;
  const nameRaw = buf.subarray(OFFSETS.name, HEADER_SIZE);
  const nul = nameRaw.indexOf(0);
  return {
    version: buf.readUInt16LE(OFFSETS.version),
    regionSize: buf.readUInt32LE(OFFSETS.regionSize),
    decompressedSize: buf.readUInt32LE(OFFSETS.decompressedSize),
    year: buf.readUInt16LE(OFFSETS.year),
    checksum: buf.readUInt32LE(OFFSETS.checksum),
    timestamp: {
      year: buf.readUInt16LE(ts),
      month: buf.readUInt16LE(ts + 2),
      day: buf.readUInt16LE(ts + 4),
      hour: buf.readUInt16LE(ts + 6),
      minute: buf.readUInt16LE(ts + 8),
      second: buf.readUInt16LE(ts + 10),
    },
    name: (nul >= 0 ? nameRaw.subarray(0, nul) : nameRaw).toString('latin1'),
    raw: Buffer.from(buf.subarray(0, HEADER_SIZE)),
  };
}

export function readFbchunks(buf: Buffer): FbchunksFile {
  const header = readHeader(buf);
  let data: Buffer;
  let compressedLength: number;
  try {
    const res = zlib.inflateSync(buf.subarray(HEADER_SIZE), { info: true }) as unknown as {
      buffer: Buffer;
      engine: { bytesWritten: number };
    };
    data = res.buffer;
    compressedLength = res.engine.bytesWritten;
  } catch (e) {
    throw new FbchunksError(`Roster data failed to decompress: ${(e as Error).message}`);
  }
  let nonZeroPadding = 0;
  for (let i = HEADER_SIZE + compressedLength; i < buf.length; i++) if (buf[i] !== 0) nonZeroPadding++;
  return {
    header,
    data,
    compressedLength,
    nonZeroPadding,
    checksumValid: crc32Bzip2(data) === header.checksum && data.length === header.decompressedSize,
    sizeValid: buf.length === HEADER_SIZE + header.regionSize,
  };
}

export interface WriteFbchunksOptions {
  /** Header to base the output on (usually the M26 base roster's header). */
  templateHeader: Buffer;
  /** Override the game year (defaults to the template's). */
  year?: number;
  /** Save timestamp; defaults to keeping the template's. Pass a Date to stamp it. */
  timestamp?: Date | FbchunksTimestamp;
  /** Roster name override (max 27 chars). */
  name?: string;
  /** zlib level (M26 uses 9, header 78 DA). */
  level?: number;
}

export function writeFbchunks(data: Buffer, opts: WriteFbchunksOptions): Buffer {
  if (opts.templateHeader.length < HEADER_SIZE) throw new FbchunksError('Template header too small');
  const header = Buffer.from(opts.templateHeader.subarray(0, HEADER_SIZE));
  if (header.toString('latin1', 0, 8) !== FBCHUNKS_MAGIC) throw new FbchunksError('Template header lacks FBCHUNKS signature');
  const regionSize = header.readUInt32LE(OFFSETS.regionSize);
  const compressed = zlib.deflateSync(data, { level: opts.level ?? 9 });
  if (compressed.length > regionSize) {
    throw new FbchunksError(`Compressed roster (${compressed.length} bytes) exceeds container capacity (${regionSize} bytes)`);
  }
  header.writeUInt32LE(data.length, OFFSETS.decompressedSize);
  if (opts.year !== undefined) header.writeUInt16LE(opts.year, OFFSETS.year);
  header.writeUInt32LE(crc32Bzip2(data), OFFSETS.checksum);
  if (opts.timestamp) {
    const t =
      opts.timestamp instanceof Date
        ? {
            year: opts.timestamp.getFullYear(),
            month: opts.timestamp.getMonth() + 1,
            day: opts.timestamp.getDate(),
            hour: opts.timestamp.getHours(),
            minute: opts.timestamp.getMinutes(),
            second: opts.timestamp.getSeconds(),
          }
        : opts.timestamp;
    const o = OFFSETS.timestamp;
    header.writeUInt16LE(t.year, o);
    header.writeUInt16LE(t.month, o + 2);
    header.writeUInt16LE(t.day, o + 4);
    header.writeUInt16LE(t.hour, o + 6);
    header.writeUInt16LE(t.minute, o + 8);
    header.writeUInt16LE(t.second, o + 10);
  }
  if (opts.name !== undefined) {
    const nameBytes = Buffer.from(opts.name, 'latin1');
    if (nameBytes.length >= OFFSETS.nameLength) throw new FbchunksError(`Roster name too long (max ${OFFSETS.nameLength - 1} chars)`);
    header.fill(0, OFFSETS.name, HEADER_SIZE);
    nameBytes.copy(header, OFFSETS.name);
  }
  const out = Buffer.alloc(HEADER_SIZE + regionSize);
  header.copy(out, 0);
  compressed.copy(out, HEADER_SIZE);
  return out;
}

export function gameFromYear(year: number): string {
  if (year >= 2000 && year < 2100) return `Madden ${String(year - 2000).padStart(2, '0')}`;
  return `Unknown (${year})`;
}
