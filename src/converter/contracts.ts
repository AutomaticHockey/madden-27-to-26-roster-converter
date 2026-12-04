import { getInt, setInt, type Rec } from '../tdb2/record.ts';

/**
 * Rebuild Madden 26 contract fields from the Madden 27 PLCT table.
 *
 * M27 stores contracts in PLCT keyed by PGID: PCON = remaining years, PSA0..PSA7 = salary per
 * remaining year (index 0 = current season), PSB0..PSB4 = signing-bonus proration per year.
 * M26 stores the same data inline on PLAY: PCON (length), PCYL (years left), PVCO, PSA0..PSA6,
 * PSB0..PSB6 plus the totals PTSA/PVTS (sum of salary) and PSBO/PVSB (sum of bonus) and the
 * current cap hit PCSA = PSA[cur] + PSB[cur] where cur = PCON - PCYL.
 *
 * The converted contract starts in the current season (PCON = PCYL = PVCO = remaining years),
 * which keeps every invariant observed in the M26 base roster.
 */

export interface ContractLayout {
  salaryYears: number; // number of PSA slots in M26 (7)
  bonusYears: number; // number of PSB slots in M26 (7)
}

export interface ContractStats {
  /** Contracts rebuilt from the Madden 27 PLCT table. */
  fromPlct: number;
  /** Contracts kept from the source PLAY row (Madden 24 / 25 store contracts inline, like M26). */
  inlineKept: number;
  noContract: number;
  yearsClamped: number;
  droppedSalaryYears: number;
  droppedBonusYears: number;
  pcsaRecomputed: number;
  totalsRecomputed: number;
  clampExamples: string[];
}

export function newContractStats(): ContractStats {
  return {
    fromPlct: 0,
    inlineKept: 0,
    noContract: 0,
    yearsClamped: 0,
    droppedSalaryYears: 0,
    droppedBonusYears: 0,
    pcsaRecomputed: 0,
    totalsRecomputed: 0,
    clampExamples: [],
  };
}

export function contractLayoutFromSchema(fields: Iterable<string>): ContractLayout {
  let salaryYears = 0;
  let bonusYears = 0;
  for (const f of fields) {
    const m = /^PS([AB])(\d)$/.exec(f);
    if (!m) continue;
    const n = Number(m[2]) + 1;
    if (m[1] === 'A') salaryYears = Math.max(salaryYears, n);
    else bonusYears = Math.max(bonusYears, n);
  }
  return { salaryYears: salaryYears || 7, bonusYears: bonusYears || 7 };
}

export function migrateContract(out: Rec, plct: Rec | undefined, layout: ContractLayout, stats: ContractStats, label: string): void {
  const maxYears = Math.min(layout.salaryYears, layout.bonusYears);
  const zeroAll = () => {
    for (let i = 0; i < layout.salaryYears; i++) setInt(out, `PSA${i}`, 0);
    for (let i = 0; i < layout.bonusYears; i++) setInt(out, `PSB${i}`, 0);
  };

  if (!plct || getInt(plct, 'PCON') <= 0) {
    stats.noContract++;
    zeroAll();
    for (const f of ['PCON', 'PCYL', 'PVCO', 'PTSA', 'PVTS', 'PSBO', 'PVSB']) setInt(out, f, 0);
    // PCSA (asking/cap figure) and PCMT are kept for free agents, as in M26.
    return;
  }

  stats.fromPlct++;
  let years = getInt(plct, 'PCON');
  if (years > maxYears) {
    stats.yearsClamped++;
    if (stats.clampExamples.length < 10) stats.clampExamples.push(`${label}: ${years} -> ${maxYears} years`);
    years = maxYears;
  }

  zeroAll();
  let salary = 0;
  let bonus = 0;
  for (const [tag, v] of plct) {
    const m = /^PS([AB])(\d+)$/.exec(tag);
    if (!m || v.type !== 0 || v.value === 0) continue;
    const i = Number(m[2]);
    if (m[1] === 'A') {
      if (i < years && i < layout.salaryYears) {
        setInt(out, tag, v.value);
        salary += v.value;
      } else stats.droppedSalaryYears++;
    } else if (i < years && i < layout.bonusYears) {
      setInt(out, tag, v.value);
      bonus += v.value;
    } else stats.droppedBonusYears++;
  }

  setInt(out, 'PCON', years);
  setInt(out, 'PCYL', years);
  setInt(out, 'PVCO', years);
  if (getInt(out, 'PTSA') !== salary || getInt(out, 'PVTS') !== salary || getInt(out, 'PSBO') !== bonus || getInt(out, 'PVSB') !== bonus) {
    stats.totalsRecomputed++;
  }
  setInt(out, 'PTSA', salary);
  setInt(out, 'PVTS', salary);
  setInt(out, 'PSBO', bonus);
  setInt(out, 'PVSB', bonus);
  const capHit = getInt(out, 'PSA0') + getInt(out, 'PSB0');
  if (getInt(out, 'PCSA') !== capHit) stats.pcsaRecomputed++;
  setInt(out, 'PCSA', capHit);
}

/**
 * Validate a contract that is already stored inline on PLAY (Madden 24 / 25 sources).
 * The source values are kept; only M26 invariants are enforced:
 *   PCON <= 7 (PSA/PSB slots), 1 <= PCYL <= PCON, PVCO = PCON, no salary/bonus beyond PCON,
 *   PTSA = PVTS = sum(PSA), PSBO = PVSB = sum(PSB), PCSA = PSA[cur] + PSB[cur] (cur = PCON - PCYL).
 */
export function normalizeInlineContract(out: Rec, layout: ContractLayout, stats: ContractStats, label: string): void {
  const maxYears = Math.min(layout.salaryYears, layout.bonusYears);
  let years = getInt(out, 'PCON');
  if (years <= 0) {
    stats.noContract++;
    for (let i = 0; i < layout.salaryYears; i++) setInt(out, `PSA${i}`, 0);
    for (let i = 0; i < layout.bonusYears; i++) setInt(out, `PSB${i}`, 0);
    for (const f of ['PCON', 'PCYL', 'PVCO', 'PTSA', 'PVTS', 'PSBO', 'PVSB']) setInt(out, f, 0);
    return;
  }
  stats.inlineKept++;
  if (years > maxYears) {
    stats.yearsClamped++;
    if (stats.clampExamples.length < 10) stats.clampExamples.push(`${label}: ${years} -> ${maxYears} years`);
    years = maxYears;
  }
  const left = Math.max(1, Math.min(getInt(out, 'PCYL'), years));
  let salary = 0;
  let bonus = 0;
  for (let i = 0; i < layout.salaryYears; i++) {
    const v = getInt(out, `PSA${i}`);
    if (i >= years && v) {
      stats.droppedSalaryYears++;
      setInt(out, `PSA${i}`, 0);
    } else salary += v;
  }
  for (let i = 0; i < layout.bonusYears; i++) {
    const v = getInt(out, `PSB${i}`);
    if (i >= years && v) {
      stats.droppedBonusYears++;
      setInt(out, `PSB${i}`, 0);
    } else bonus += v;
  }
  setInt(out, 'PCON', years);
  setInt(out, 'PCYL', left);
  setInt(out, 'PVCO', years);
  if (getInt(out, 'PTSA') !== salary || getInt(out, 'PVTS') !== salary || getInt(out, 'PSBO') !== bonus || getInt(out, 'PVSB') !== bonus) {
    stats.totalsRecomputed++;
  }
  setInt(out, 'PTSA', salary);
  setInt(out, 'PVTS', salary);
  setInt(out, 'PSBO', bonus);
  setInt(out, 'PVSB', bonus);
  const cur = years - left;
  const capHit = getInt(out, `PSA${cur}`) + getInt(out, `PSB${cur}`);
  // A 0 cap hit means the source has no salary data for the current year; keep its PCSA (as M26 does).
  if (capHit > 0 && getInt(out, 'PCSA') !== capHit) {
    stats.pcsaRecomputed++;
    setInt(out, 'PCSA', capHit);
  }
}
