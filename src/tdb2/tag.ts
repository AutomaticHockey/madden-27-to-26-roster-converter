/**
 * TDF tag codec.
 *
 * A tag is up to 4 characters packed as 6-bit values (char - 0x20) into 3 bytes (24 bits),
 * big-endian. A 4th byte that follows the tag on the wire is the field's TDF type.
 */

export function decodeTag(b0: number, b1: number, b2: number): string {
  const v = (b0 << 16) | (b1 << 8) | b2;
  let s = '';
  for (let i = 0; i < 4; i++) {
    const c = (v >> (18 - 6 * i)) & 0x3f;
    if (c !== 0) s += String.fromCharCode(c + 0x20);
  }
  return s;
}

export function encodeTag(tag: string): number {
  if (tag.length === 0 || tag.length > 4) throw new Error(`Invalid TDF tag "${tag}"`);
  let v = 0;
  for (let i = 0; i < 4; i++) {
    let c = 0;
    if (i < tag.length) {
      const code = tag.toUpperCase().charCodeAt(i) - 0x20;
      if (code <= 0 || code > 0x3f) throw new Error(`Invalid character in TDF tag "${tag}"`);
      c = code;
    }
    v |= c << (18 - 6 * i);
  }
  return v;
}

/** Numeric sort key for tags (TDF structs are written in ascending tag order). */
export function tagSortKey(tag: string): number {
  return encodeTag(tag);
}

export function compareTags(a: string, b: string): number {
  return encodeTag(a) - encodeTag(b);
}
