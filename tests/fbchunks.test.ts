import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { crc32Bzip2, readFbchunks, readHeader, writeFbchunks, HEADER_SIZE, FbchunksError } from '../src/fbchunks/index.ts';
import { readM26, readM27, skipReason } from './helpers.ts';

describe('FBCHUNKS checksum', () => {
  it('CRC-32/BZIP2 matches the standard check value', () => {
    assert.equal(crc32Bzip2(Buffer.from('123456789')), 0xfc891918);
    assert.equal(crc32Bzip2(Buffer.alloc(0)), 0);
  });

  it('reproduces the stored checksum of ROSTER-Official (Madden 26)', { skip: skipReason }, () => {
    const buf = readM26();
    const f = readFbchunks(buf);
    assert.equal(buf.length, 6_291_530);
    assert.equal(f.header.year, 2026);
    assert.equal(f.header.decompressedSize, f.data.length);
    assert.equal(crc32Bzip2(f.data), buf.readUInt32LE(0x1a));
    assert.equal(buf.readUInt32LE(0x1a), 0xbf8e1f42);
    assert.ok(f.checksumValid);
    assert.ok(f.sizeValid);
    assert.equal(f.nonZeroPadding, 0);
  });

  it('reproduces the stored checksum of ROSTER-JAEGER (Madden 27)', { skip: skipReason }, () => {
    const buf = readM27();
    const f = readFbchunks(buf);
    assert.equal(buf.length, 6_291_530);
    assert.equal(f.header.year, 2027);
    assert.equal(crc32Bzip2(f.data), buf.readUInt32LE(0x1a));
    assert.equal(buf.readUInt32LE(0x1a), 0xa354046c);
    assert.ok(f.checksumValid);
  });

  it('parses header fields', { skip: skipReason }, () => {
    const h = readHeader(readM26());
    assert.equal(h.version, 1);
    assert.equal(h.regionSize, 0x600000);
    assert.equal(h.name, 'Madden-26-RL12-9029966');
    assert.deepEqual(h.timestamp, { year: 2026, month: 11, day: 17, hour: 18, minute: 11, second: 18 });
    assert.equal(readHeader(readM27()).name, 'Madden-27-RL3-9191088');
  });

  it('re-wraps the original data into a byte-identical header (except the timestamp)', { skip: skipReason }, () => {
    const buf = readM26();
    const f = readFbchunks(buf);
    const out = writeFbchunks(f.data, { templateHeader: f.header.raw });
    assert.equal(out.length, buf.length);
    assert.ok(out.subarray(0, HEADER_SIZE).equals(buf.subarray(0, HEADER_SIZE)), 'header identical');
    const again = readFbchunks(out);
    assert.ok(again.checksumValid);
    assert.ok(again.data.equals(f.data));
  });

  it('rejects non-roster input', () => {
    assert.throws(() => readFbchunks(Buffer.alloc(100)), FbchunksError);
    assert.throws(() => readFbchunks(Buffer.from('FBCH')), FbchunksError);
  });
});
