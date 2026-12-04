import { readFbchunks, gameFromYear } from '../fbchunks/index.ts';
import { parseTdb2 } from '../tdb2/reader.ts';
import { getInt, getTableRows, structToRec } from '../tdb2/record.ts';
import { getBlobTable, getSourceVisuals } from './blob.ts';

export interface RosterInspection {
  game: string;
  year: number;
  rosterName: string;
  savedAt: string;
  fileSize: number;
  decompressedSize: number;
  compressedSize: number;
  checksum: string;
  checksumValid: boolean;
  players: number;
  freeAgents: number;
  teams: number;
  blobEntries: number;
  tables: { name: string; rows: number }[];
  detectedRole: 'm27-source' | 'm25-source' | 'm24-source' | 'm26-base' | 'unknown';
  notes: string[];
}

const FREE_AGENT_TGID = 1009;

export function inspectRoster(buf: Buffer): RosterInspection {
  const f = readFbchunks(buf);
  const doc = parseTdb2(f.data);
  const tables = doc.fields.map((x) => ({
    name: x.tag,
    rows: x.value.type === 4 ? x.value.items.length : x.tag === 'BLOB' ? (getBlobTable(doc)?.entries.size ?? 0) : x.value.type === 5 ? x.value.entries.length : 1,
  }));
  const play = getTableRows(doc, 'PLAY') ?? [];
  const freeAgents = play.filter((r) => getInt(structToRec(r), 'TGID') === FREE_AGENT_TGID).length;
  const names = new Set(tables.map((t) => t.name));
  const notes: string[] = [];
  let detectedRole: RosterInspection['detectedRole'] = 'unknown';
  if (f.header.year === 2027) detectedRole = 'm27-source';
  else if (f.header.year === 2025) detectedRole = 'm25-source';
  else if (f.header.year === 2024) detectedRole = 'm24-source';
  else if (f.header.year === 2026) detectedRole = 'm26-base';
  if (names.has('PLCT') || names.has('PRSN')) notes.push('Contains Madden 27-only tables (PLCT/PRSN).');
  if (names.has('PLEX')) notes.push('Visuals stored in the Madden 25 PLEX table (converted to M26 BLOB).');
  if (names.has('CVPM')) notes.push('Visuals stored in the Madden 24 CVPM table (converted to M26 BLOB).');
  if (!f.checksumValid) notes.push('Checksum does not match the data.');
  if (!f.sizeValid) notes.push('Unexpected file size for an FBCHUNKS roster.');
  const ts = f.header.timestamp;
  const pad = (n: number) => String(n).padStart(2, '0');
  return {
    game: gameFromYear(f.header.year),
    year: f.header.year,
    rosterName: f.header.name,
    savedAt: `${ts.year}-${pad(ts.month)}-${pad(ts.day)} ${pad(ts.hour)}:${pad(ts.minute)}:${pad(ts.second)}`,
    fileSize: buf.length,
    decompressedSize: f.data.length,
    compressedSize: f.compressedLength,
    checksum: `0x${f.header.checksum.toString(16).toUpperCase().padStart(8, '0')}`,
    checksumValid: f.checksumValid,
    players: play.length,
    freeAgents,
    teams: getTableRows(doc, 'TEAM')?.length ?? 0,
    blobEntries: getSourceVisuals(doc)?.size ?? 0,
    tables,
    detectedRole,
    notes,
  };
}
