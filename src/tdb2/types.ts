/**
 * In-memory model for EA "TDB2" roster data, which is a stream of Blaze TDF (Heat2) encoded values.
 *
 * Wire types observed in Madden 26 / 27 rosters:
 *   0  integer  (signed variable-length integer)
 *   1  string   (varint length incl. NUL terminator, then bytes)
 *   2  binary   (varint length, then bytes) — used for gzipped nested TDB2 (BLOB.BLBM)
 *   3  struct   (tagged fields, terminated by 0x00)
 *   4  list     (element type byte, varint count, untagged elements)
 *   5  map      (key type byte, value type byte, varint count, key/value pairs)
 *   6  union    (active member byte, 0x7F = unset, else one tagged value)
 *   10 float    (IEEE-754 float32, big endian)
 * Types 8 (object type), 9 (object id) and 11 (time value) are also supported for completeness.
 */

export const TdfType = {
  Integer: 0,
  String: 1,
  Binary: 2,
  Struct: 3,
  List: 4,
  Map: 5,
  Union: 6,
  ObjectType: 8,
  ObjectId: 9,
  Float: 10,
  TimeValue: 11,
} as const;
export type TdfTypeId = (typeof TdfType)[keyof typeof TdfType];

export interface TdfInt {
  type: 0;
  value: number;
}
export interface TdfString {
  type: 1;
  value: string;
  /** 'utf8' (default) or 'latin1' when the raw bytes are not lossless UTF-8. */
  encoding?: 'utf8' | 'latin1';
  /** false when the raw string on the wire had no trailing NUL (never seen in practice). */
  terminated?: boolean;
}
export interface TdfBinary {
  type: 2;
  value: Buffer;
}
export interface TdfStruct {
  type: 3;
  fields: TdfField[];
}
export interface TdfList {
  type: 4;
  elemType: number;
  items: TdfValue[];
}
export interface TdfMap {
  type: 5;
  keyType: number;
  valueType: number;
  entries: [TdfValue, TdfValue][];
}
export interface TdfUnion {
  type: 6;
  active: number;
  member?: TdfField;
}
export interface TdfObjectType {
  type: 8;
  value: [number, number];
}
export interface TdfObjectId {
  type: 9;
  value: [number, number, number];
}
export interface TdfFloat {
  type: 10;
  value: number;
  /** Raw IEEE bits, kept only for NaN payloads so round-trips stay byte exact. */
  bits?: number;
}
export interface TdfTime {
  type: 11;
  value: number;
}

export type TdfValue =
  | TdfInt
  | TdfString
  | TdfBinary
  | TdfStruct
  | TdfList
  | TdfMap
  | TdfUnion
  | TdfObjectType
  | TdfObjectId
  | TdfFloat
  | TdfTime;

export interface TdfField {
  tag: string;
  value: TdfValue;
}

/** A whole TDB2 stream: a flat sequence of tagged top-level values (no terminator). */
export interface TdbDocument {
  fields: TdfField[];
}
