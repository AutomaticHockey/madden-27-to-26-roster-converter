import { encodeTag } from './tag.ts';
import type { TdbDocument, TdfField, TdfValue } from './types.ts';

/** Growable byte sink. */
class ByteSink {
  private buf: Buffer;
  length = 0;

  constructor(initial = 1 << 16) {
    this.buf = Buffer.allocUnsafe(initial);
  }

  private ensure(n: number): void {
    if (this.length + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + n) size *= 2;
    const next = Buffer.allocUnsafe(size);
    this.buf.copy(next, 0, 0, this.length);
    this.buf = next;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.length++] = b & 0xff;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.length);
    this.length += b.length;
  }

  result(): Buffer {
    return Buffer.from(this.buf.subarray(0, this.length));
  }
}

export class TdfWriter {
  private readonly out = new ByteSink();

  varint(value: number): void {
    if (!Number.isSafeInteger(value)) throw new Error(`Cannot encode non-integer varint ${value}`);
    const negative = value < 0 || Object.is(value, -0);
    let mag = Math.abs(value);
    let first = (mag % 64) | (negative ? 0x40 : 0);
    mag = Math.floor(mag / 64);
    if (mag > 0) first |= 0x80;
    this.out.byte(first);
    while (mag > 0) {
      let b = mag % 128;
      mag = Math.floor(mag / 128);
      if (mag > 0) b |= 0x80;
      this.out.byte(b);
    }
  }

  tagHeader(tag: string, type: number): void {
    const t = encodeTag(tag);
    this.out.byte((t >> 16) & 0xff);
    this.out.byte((t >> 8) & 0xff);
    this.out.byte(t & 0xff);
    this.out.byte(type);
  }

  field(f: TdfField): void {
    this.tagHeader(f.tag, f.value.type);
    this.value(f.value);
  }

  value(v: TdfValue): void {
    switch (v.type) {
      case 0:
      case 11:
        this.varint(v.value);
        return;
      case 1: {
        const content = Buffer.from(v.value, v.encoding === 'latin1' ? 'latin1' : 'utf8');
        const terminated = v.terminated !== false;
        this.varint(content.length + (terminated ? 1 : 0));
        this.out.bytes(content);
        if (terminated) this.out.byte(0);
        return;
      }
      case 2:
        this.varint(v.value.length);
        this.out.bytes(v.value);
        return;
      case 3:
        for (const f of v.fields) this.field(f);
        this.out.byte(0);
        return;
      case 4:
        this.out.byte(v.elemType);
        this.varint(v.items.length);
        for (const item of v.items) {
          if (item.type !== v.elemType) throw new Error(`List element type ${item.type} != declared ${v.elemType}`);
          this.value(item);
        }
        return;
      case 5:
        this.out.byte(v.keyType);
        this.out.byte(v.valueType);
        this.varint(v.entries.length);
        for (const [k, val] of v.entries) {
          this.value(k);
          this.value(val);
        }
        return;
      case 6:
        this.out.byte(v.active);
        if (v.active !== 0x7f) {
          if (!v.member) throw new Error('Union with active member but no value');
          this.field(v.member);
        }
        return;
      case 8:
        this.varint(v.value[0]);
        this.varint(v.value[1]);
        return;
      case 9:
        this.varint(v.value[0]);
        this.varint(v.value[1]);
        this.varint(v.value[2]);
        return;
      case 10: {
        const b = Buffer.allocUnsafe(4);
        if (v.bits !== undefined && Number.isNaN(v.value)) b.writeUInt32BE(v.bits >>> 0, 0);
        else b.writeFloatBE(v.value, 0);
        this.out.bytes(b);
        return;
      }
      default: {
        const never: never = v;
        throw new Error(`Unsupported TDF value ${JSON.stringify(never)}`);
      }
    }
  }

  result(): Buffer {
    return this.out.result();
  }
}

export function writeTdb2(doc: TdbDocument): Buffer {
  const w = new TdfWriter();
  for (const f of doc.fields) w.field(f);
  return w.result();
}

/** Serialize a sequence of tagged values (used for nested BLOB payloads). */
export function writeFields(fields: TdfField[]): Buffer {
  const w = new TdfWriter();
  for (const f of fields) w.field(f);
  return w.result();
}
