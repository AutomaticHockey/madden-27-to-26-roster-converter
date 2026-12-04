import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFbchunks } from '../src/fbchunks/index.ts';
import { parseTdb2, TdfReader, TdfParseError } from '../src/tdb2/reader.ts';
import { TdfWriter, writeTdb2 } from '../src/tdb2/writer.ts';
import { decodeTag, encodeTag } from '../src/tdb2/tag.ts';
import { decodeBlobEntry, encodeBlobEntry, getBlobTable } from '../src/converter/blob.ts';
import type { TdbDocument } from '../src/tdb2/types.ts';
import { readM26, readM27, skipReason } from './helpers.ts';

describe('TDF tag codec', () => {
  it('round-trips tags', () => {
    for (const t of ['PLAY', 'BLOB', 'PSA0', 'CHVI', 'TRV1', 'A']) {
      const v = encodeTag(t);
      assert.equal(decodeTag((v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff), t);
    }
  });
});

describe('TDF varint', () => {
  it('round-trips signed integers of many sizes', () => {
    const values = [0, 1, -1, 63, 64, -64, 127, 128, 8191, 8192, 1_000_000, -8_355_712, 3_552_822, 2 ** 31, -(2 ** 40), Number.MAX_SAFE_INTEGER];
    for (const v of values) {
      const w = new TdfWriter();
      w.varint(v);
      const r = new TdfReader(w.result());
      assert.equal(r.varint(), v);
      assert.ok(r.eof);
    }
  });

  it('round-trips every value type', () => {
    const doc: TdbDocument = {
      fields: [
        {
          tag: 'TEST',
          value: {
            type: 3,
            fields: [
              { tag: 'INT', value: { type: 0, value: -42 } },
              { tag: 'STR', value: { type: 1, value: 'Jalen Hurts é' } },
              { tag: 'BIN', value: { type: 2, value: Buffer.from([1, 2, 3]) } },
              { tag: 'LST', value: { type: 4, elemType: 0, items: [{ type: 0, value: 5 }, { type: 0, value: -5 }] } },
              { tag: 'MAP', value: { type: 5, keyType: 1, valueType: 0, entries: [[{ type: 1, value: 'a' }, { type: 0, value: 1 }]] } },
              { tag: 'UNI', value: { type: 6, active: 0x7f } },
              { tag: 'UN2', value: { type: 6, active: 0, member: { tag: 'VAL', value: { type: 0, value: 9 } } } },
              { tag: 'FLT', value: { type: 10, value: 0.5 } },
            ],
          },
        },
      ],
    };
    const bytes = writeTdb2(doc);
    const back = parseTdb2(bytes);
    assert.deepEqual(back, doc);
    assert.ok(writeTdb2(back).equals(bytes));
  });

  it('reports truncated input', () => {
    assert.throws(() => parseTdb2(Buffer.from([0xc2, 0x3c, 0x70, 0x03, 0xa6])), TdfParseError);
  });
});

describe('TDB2 round-trip on real rosters', () => {
  for (const [name, read] of [
    ['ROSTER-Official (M26)', readM26],
    ['ROSTER-JAEGER (M27)', readM27],
  ] as const) {
    it(`${name}: parse -> write is byte-identical and re-parses identically`, { skip: skipReason }, () => {
      const { data } = readFbchunks(read());
      const doc = parseTdb2(data);
      const written = writeTdb2(doc);
      assert.equal(written.length, data.length);
      assert.ok(written.equals(data), 'decompressed TDB2 stream is byte-identical');
      assert.deepEqual(parseTdb2(written), doc);
    });
  }

  it('ROSTER-Official: top-level tables', { skip: skipReason }, () => {
    const doc = parseTdb2(readFbchunks(readM26()).data);
    assert.deepEqual(doc.fields.map((f) => f.tag), ['BLOB', 'DCHT', 'DFTP', 'PLAY', 'PLGS', 'TEAM']);
  });

  it('ROSTER-Official: every nested BLOB entry decodes and re-encodes losslessly', { skip: skipReason }, () => {
    const doc = parseTdb2(readFbchunks(readM26()).data);
    const blob = getBlobTable(doc)!;
    assert.equal(blob.entries.size, 3162);
    for (const gz of blob.entries.values()) {
      const fields = decodeBlobEntry(gz);
      assert.deepEqual(fields.map((f) => f.tag), ['CHAN', 'CHVI']);
      const re = encodeBlobEntry(fields);
      assert.equal(re[9], 0x0a);
      assert.deepEqual(decodeBlobEntry(re), fields);
    }
  });
});
