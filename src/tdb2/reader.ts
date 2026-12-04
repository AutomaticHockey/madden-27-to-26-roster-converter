import { decodeTag } from './tag.ts';
import type { TdbDocument, TdfField, TdfStruct, TdfValue } from './types.ts';

export class TdfParseError extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(`${message} (at offset 0x${offset.toString(16)})`);
    this.name = 'TdfParseError';
    this.offset = offset;
  }
}

const MAX_DEPTH = 64;

/** Lossless Blaze TDF / TDB2 reader. */
export class TdfReader {
  private readonly buf: Buffer;
  offset: number;

  constructor(buf: Buffer, offset = 0) {
    this.buf = buf;
    this.offset = offset;
  }

  get eof(): boolean {
    return this.offset >= this.buf.length;
  }

  private byte(): number {
    if (this.offset >= this.buf.length) throw new TdfParseError('Unexpected end of data', this.offset);
    return this.buf[this.offset++];
  }

  private bytes(n: number): Buffer {
    if (n < 0 || this.offset + n > this.buf.length) {
      throw new TdfParseError(`Length ${n} exceeds remaining data`, this.offset);
    }
    const out = this.buf.subarray(this.offset, this.offset + n);
    this.offset += n;
    return out;
  }

  /** Blaze signed varint: byte0 = [cont:1][sign:1][6 bits], following bytes = [cont:1][7 bits]. */
  varint(): number {
    const start = this.offset;
    let b = this.byte();
    const negative = (b & 0x40) !== 0;
    let value = b & 0x3f;
    let shift = 6;
    while (b & 0x80) {
      b = this.byte();
      if (shift > 63) throw new TdfParseError('Varint too long', start);
      value += (b & 0x7f) * 2 ** shift;
      shift += 7;
    }
    if (value > Number.MAX_SAFE_INTEGER) throw new TdfParseError('Varint exceeds safe integer range', start);
    return negative ? -value : value;
  }

  private length(): number {
    const at = this.offset;
    const n = this.varint();
    if (n < 0) throw new TdfParseError(`Negative length ${n}`, at);
    return n;
  }

  tagHeader(): { tag: string; type: number } {
    const b = this.bytes(4);
    return { tag: decodeTag(b[0], b[1], b[2]), type: b[3] };
  }

  value(type: number, depth = 0): TdfValue {
    if (depth > MAX_DEPTH) throw new TdfParseError('Maximum nesting depth exceeded', this.offset);
    switch (type) {
      case 0:
        return { type: 0, value: this.varint() };
      case 1: {
        const n = this.length();
        const raw = this.bytes(n);
        const terminated = n > 0 && raw[n - 1] === 0;
        const content = terminated ? raw.subarray(0, n - 1) : raw;
        const utf8 = content.toString('utf8');
        const lossless = Buffer.byteLength(utf8, 'utf8') === content.length && Buffer.from(utf8, 'utf8').equals(content);
        const v: TdfValue = lossless
          ? { type: 1, value: utf8 }
          : { type: 1, value: content.toString('latin1'), encoding: 'latin1' };
        if (!terminated) v.terminated = false;
        return v;
      }
      case 2: {
        const n = this.length();
        return { type: 2, value: Buffer.from(this.bytes(n)) };
      }
      case 3:
        return this.struct(depth);
      case 4: {
        const elemType = this.byte();
        const count = this.length();
        const items: TdfValue[] = [];
        for (let i = 0; i < count; i++) items.push(this.value(elemType, depth + 1));
        return { type: 4, elemType, items };
      }
      case 5: {
        const keyType = this.byte();
        const valueType = this.byte();
        const count = this.length();
        const entries: [TdfValue, TdfValue][] = [];
        for (let i = 0; i < count; i++) {
          const k = this.value(keyType, depth + 1);
          const v = this.value(valueType, depth + 1);
          entries.push([k, v]);
        }
        return { type: 5, keyType, valueType, entries };
      }
      case 6: {
        const active = this.byte();
        if (active === 0x7f) return { type: 6, active };
        const h = this.tagHeader();
        return { type: 6, active, member: { tag: h.tag, value: this.value(h.type, depth + 1) } };
      }
      case 8:
        return { type: 8, value: [this.varint(), this.varint()] };
      case 9:
        return { type: 9, value: [this.varint(), this.varint(), this.varint()] };
      case 10: {
        const b = this.bytes(4);
        const value = b.readFloatBE(0);
        return Number.isNaN(value) ? { type: 10, value, bits: b.readUInt32BE(0) } : { type: 10, value };
      }
      case 11:
        return { type: 11, value: this.varint() };
      default:
        throw new TdfParseError(`Unsupported TDF type ${type}`, this.offset);
    }
  }

  struct(depth = 0): TdfStruct {
    const fields: TdfField[] = [];
    for (;;) {
      if (this.offset >= this.buf.length) throw new TdfParseError('Unterminated struct', this.offset);
      if (this.buf[this.offset] === 0) {
        this.offset++;
        return { type: 3, fields };
      }
      const h = this.tagHeader();
      fields.push({ tag: h.tag, value: this.value(h.type, depth + 1) });
    }
  }
}

/** Parse a complete (decompressed) TDB2 stream: a sequence of tagged values until EOF. */
export function parseTdb2(buf: Buffer): TdbDocument {
  const r = new TdfReader(buf);
  const fields: TdfField[] = [];
  while (!r.eof) {
    const h = r.tagHeader();
    fields.push({ tag: h.tag, value: r.value(h.type) });
  }
  return { fields };
}
