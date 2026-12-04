import { getInt, getStr, type Rec } from '../tdb2/record.ts';

/**
 * Player matching M27 PLAY -> M26 PLAY.
 *
 * PGIDs alone are unreliable (EA reuses some ids for different players between years), so a PGID
 * is only trusted when another identity attribute agrees:
 *   1. same PGID and same normalised (first, last) name                        'pgid+name'
 *   1b. same PGID + same birthdate (PLBD) + same college (PCOL) or PEPS id     'pgid+identity'
 *       (name changes such as "Cameron" -> "Cam" Heyward; a reused PGID never satisfies this)
 *   1c. same PEPS (face/asset id "LastFirst_PGID") + same birthdate            'peps+birthdate'
 *       (re-keyed records, e.g. M27 "Retired" placeholder rows)
 *   2. same normalised name + same birthdate, then + same college             'name+birthdate' / 'name+college'
 *   3. same normalised name, unique among the still-unmatched players of both  'name-unique'
 *      rosters, unless birthdate AND college both disagree
 */

const SUFFIXES = new Set(['jr', 'sr', 'ii', 'iii', 'iv', 'v', 'vi']);
const DIACRITICS = /\p{M}/gu;

export function normalizeNamePart(s: string): string {
  const tokens = s
    .normalize('NFKD')
    .replace(DIACRITICS, '')
    .toLowerCase()
    .replace(/[.'’`"]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  while (tokens.length > 1 && SUFFIXES.has(tokens[tokens.length - 1])) tokens.pop();
  return tokens.join('');
}

export function nameKey(first: string, last: string): string {
  return `${normalizeNamePart(first)}|${normalizeNamePart(last)}`;
}

export type MatchMethod = 'pgid+name' | 'pgid+identity' | 'peps+birthdate' | 'name+birthdate' | 'name+college' | 'name-unique';

export interface PlayerMatch {
  m27Index: number;
  m26Index: number;
  method: MatchMethod;
}

export interface PgidCollision {
  pgid: number;
  m27Name: string;
  m26Name: string;
}

export interface MatchResult {
  /** m27 row index -> match */
  matches: Map<number, PlayerMatch>;
  counts: Record<MatchMethod, number>;
  /** PGIDs present in both rosters that belong to different people (EA re-used the id). */
  collisions: PgidCollision[];
  unmatchedM27: number[];
  unmatchedM26: number[];
}

interface Info {
  idx: number;
  pgid: number;
  key: string;
  plbd: number;
  pcol: number;
  peps: string;
  name: string;
}

function info(rows: Rec[]): Info[] {
  return rows.map((r, idx) => ({
    idx,
    pgid: getInt(r, 'PGID'),
    key: nameKey(getStr(r, 'PFNA'), getStr(r, 'PLNA')),
    plbd: getInt(r, 'PLBD'),
    pcol: getInt(r, 'PCOL'),
    peps: getStr(r, 'PEPS').toLowerCase(),
    name: `${getStr(r, 'PFNA')} ${getStr(r, 'PLNA')}`.trim(),
  }));
}

export function matchPlayers(m27Rows: Rec[], m26Rows: Rec[]): MatchResult {
  const a = info(m27Rows);
  const b = info(m26Rows);
  const matches = new Map<number, PlayerMatch>();
  const usedB = new Set<number>();
  const counts: Record<MatchMethod, number> = {
    'pgid+name': 0,
    'pgid+identity': 0,
    'peps+birthdate': 0,
    'name+birthdate': 0,
    'name+college': 0,
    'name-unique': 0,
  };

  const link = (x: Info, y: Info, method: MatchMethod) => {
    matches.set(x.idx, { m27Index: x.idx, m26Index: y.idx, method });
    usedB.add(y.idx);
    counts[method]++;
  };
  const free = (x: Info, y: Info | undefined): y is Info => !!y && !matches.has(x.idx) && !usedB.has(y.idx);

  const bByPgid = new Map<number, Info>();
  for (const y of b) if (!bByPgid.has(y.pgid)) bByPgid.set(y.pgid, y);

  // 1. PGID + name
  for (const x of a) {
    const y = bByPgid.get(x.pgid);
    if (free(x, y) && y.key === x.key) link(x, y, 'pgid+name');
  }
  // 1b. PGID + birthdate + (college | PEPS)
  for (const x of a) {
    const y = bByPgid.get(x.pgid);
    if (free(x, y) && x.plbd !== 0 && y.plbd === x.plbd && ((x.pcol !== 0 && y.pcol === x.pcol) || (x.peps !== '' && y.peps === x.peps))) {
      link(x, y, 'pgid+identity');
    }
  }
  // 1c. PEPS + birthdate (unique)
  const bByPeps = new Map<string, Info[]>();
  for (const y of b) {
    if (!y.peps) continue;
    let arr = bByPeps.get(y.peps);
    if (!arr) bByPeps.set(y.peps, (arr = []));
    arr.push(y);
  }
  for (const x of a) {
    if (matches.has(x.idx) || !x.peps || x.plbd === 0) continue;
    const cands = (bByPeps.get(x.peps) ?? []).filter((y) => !usedB.has(y.idx) && y.plbd === x.plbd);
    if (cands.length === 1) link(x, cands[0], 'peps+birthdate');
  }

  const byKey = (list: Info[], skip: (i: Info) => boolean) => {
    const m = new Map<string, Info[]>();
    for (const i of list) {
      if (skip(i)) continue;
      let arr = m.get(i.key);
      if (!arr) m.set(i.key, (arr = []));
      arr.push(i);
    }
    return m;
  };

  // 2. name + birthdate, then name + college
  for (const [field, method] of [
    ['plbd', 'name+birthdate'],
    ['pcol', 'name+college'],
  ] as const) {
    const bKeys = byKey(b, (y) => usedB.has(y.idx));
    for (const x of a) {
      if (matches.has(x.idx)) continue;
      const cands = (bKeys.get(x.key) ?? []).filter((y) => !usedB.has(y.idx) && y[field] !== 0 && y[field] === x[field]);
      if (cands.length === 1) link(x, cands[0], method);
    }
  }

  // 3. unique name in both rosters
  const aKeys = byKey(a, (x) => matches.has(x.idx));
  const bKeys = byKey(b, (y) => usedB.has(y.idx));
  for (const [key, xs] of aKeys) {
    const ys = bKeys.get(key);
    if (xs.length !== 1 || !ys || ys.length !== 1) continue;
    const [x] = xs;
    const [y] = ys;
    const conflicting = x.plbd !== y.plbd && x.pcol !== y.pcol;
    if (!conflicting) link(x, y, 'name-unique');
  }

  // PGID collisions: the M26 owner of this PGID is not the M27 player carrying it.
  const collisions: PgidCollision[] = [];
  for (const x of a) {
    const y = bByPgid.get(x.pgid);
    if (!y) continue;
    const m = matches.get(x.idx);
    if (!m || m.m26Index !== y.idx) collisions.push({ pgid: x.pgid, m27Name: x.name, m26Name: y.name });
  }

  return {
    matches,
    counts,
    collisions,
    unmatchedM27: a.filter((x) => !matches.has(x.idx)).map((x) => x.idx),
    unmatchedM26: b.filter((y) => !usedB.has(y.idx)).map((y) => y.idx),
  };
}
