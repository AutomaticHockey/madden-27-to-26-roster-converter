/**
 * Roster checksum: CRC-32/BZIP2 (poly 0x04C11DB7, MSB-first / non-reflected,
 * init 0xFFFFFFFF, final XOR 0xFFFFFFFF) over the *decompressed* TDB2 stream,
 * stored as uint32 little-endian at FBCHUNKS header offset 0x1A.
 *
 * This is exactly what madden-file-tools' `MaddenRosterHelper.save()` computes:
 *   ~crc32_be(0, data) ^ 0xFFFFFFFF  ===  crc32_be(0, data)
 * Verified against both ROSTER-Official (M26, 0xBF8E1F42) and ROSTER-JAEGER (M27, 0xA354046C).
 */

const TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i << 24;
    for (let k = 0; k < 8; k++) c = c & 0x80000000 ? (c << 1) ^ 0x04c11db7 : c << 1;
    t[i] = c >>> 0;
  }
  return t;
})();

export function crc32Bzip2(data: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    c = ((c << 8) ^ TABLE[((c >>> 24) ^ data[i]) & 0xff]) >>> 0;
  }
  return (c ^ 0xffffffff) >>> 0;
}
