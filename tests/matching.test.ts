import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { matchPlayers, normalizeNamePart } from '../src/converter/matcher.ts';
import { AssetMatcher, tokenize } from '../src/converter/assetMatcher.ts';
import { migrateContract, newContractStats } from '../src/converter/contracts.ts';
import { getInt, type Rec } from '../src/tdb2/record.ts';

const player = (pgid: number, first: string, last: string, extra: Record<string, number | string> = {}): Rec => {
  const r: Rec = new Map();
  r.set('PGID', { type: 0, value: pgid });
  r.set('PFNA', { type: 1, value: first });
  r.set('PLNA', { type: 1, value: last });
  for (const [k, v] of Object.entries(extra)) r.set(k, typeof v === 'number' ? { type: 0, value: v } : { type: 1, value: v });
  return r;
};

describe('player matcher', () => {
  it('normalises names (case, punctuation, suffixes, accents)', () => {
    assert.equal(normalizeNamePart(" Ja'Marr "), 'jamarr');
    assert.equal(normalizeNamePart('Stone Jr.'), 'stone');
    assert.equal(normalizeNamePart('Smith II'), 'smith');
    assert.equal(normalizeNamePart('St. Brown'), 'stbrown');
    assert.equal(normalizeNamePart('José'), 'jose');
  });

  it('does not trust a reused PGID and matches by name + birthdate instead', () => {
    const m27 = [player(100, 'Josh', 'Weru', { PLBD: 7358, PCOL: 314 }), player(200, 'Ron', 'Stone Jr', { PLBD: 53820, PCOL: 252 })];
    const m26 = [player(100, 'Ron', 'Stone Jr', { PLBD: 53820, PCOL: 252 })];
    const res = matchPlayers(m27, m26);
    assert.equal(res.matches.get(0), undefined, 'Weru is new');
    assert.deepEqual(res.matches.get(1), { m27Index: 1, m26Index: 0, method: 'name+birthdate' });
    assert.equal(res.collisions.length, 1);
  });

  it('matches name changes when PGID, birthdate and college agree', () => {
    const res = matchPlayers([player(10698, 'Cam', 'Heyward', { PLBD: 12849, PCOL: 157 })], [player(10698, 'Cameron', 'Heyward', { PLBD: 12849, PCOL: 157 })]);
    assert.equal(res.matches.get(0)?.method, 'pgid+identity');
    assert.equal(res.collisions.length, 0);
  });

  it('requires uniqueness for name-only matches', () => {
    const m27 = [player(1, 'Mike', 'Williams', { PLBD: 1, PCOL: 5 })];
    const m26 = [player(2, 'Mike', 'Williams', { PLBD: 9, PCOL: 5 }), player(3, 'Mike', 'Williams', { PLBD: 8, PCOL: 6 })];
    assert.equal(matchPlayers(m27, m26).matches.get(0)?.m26Index, 0, 'college disambiguates');
    const m26b = [player(2, 'Mike', 'Williams', { PLBD: 9, PCOL: 7 }), player(3, 'Mike', 'Williams', { PLBD: 8, PCOL: 6 })];
    assert.equal(matchPlayers(m27, m26b).matches.size, 0, 'ambiguous -> new player');
  });
});

describe('asset matcher', () => {
  const visors = new Map([
    ['GearVisor_None', 1700],
    ['GearVisor_visorOakley_Prizm', 378],
    ['GearVisor_visorOakley_clear', 952],
    ['GearVisor_visorClear', 40],
  ]);
  it('tokenizes camelCase, digits and underscores', () => {
    assert.deepEqual(tokenize('GearHand_glove_NikeVaporJet7_TeamColor'), ['gear', 'hand', 'glove', 'nike', 'vapor', 'jet', '7', 'team', 'color']);
  });
  it('maps Oakley Prizm variants to the M26 Oakley Prizm visor', () => {
    const m = new AssetMatcher(visors);
    assert.equal(m.match('OakleyPrizm24K_Visor').value, 'GearVisor_visorOakley_Prizm');
    assert.equal(m.match('OakleyPrizmChrome_Visor').value, 'GearVisor_visorOakley_Prizm');
    assert.equal(m.match('GearVisor_visorOakley_clearreflective').value, 'GearVisor_visorOakley_clear');
    assert.equal(m.match('GearVisor_None').reason, 'exact');
  });
  it('maps None variants and drops them when the slot has no None option', () => {
    assert.equal(new AssetMatcher(new Map([['GearWrist_None', 5], ['GearWrist_wristTapedNormal_Black', 3]])).match('GearWrist_none').value, 'GearWrist_None');
    assert.equal(new AssetMatcher(new Map([['Flakjacket_On', 131]])).match('Flakjacket_None').value, null);
  });
  it('maps rolled jersey styles to the standard style', () => {
    const m = new AssetMatcher(new Map([['Gear_JerseyStyle_SleeveStandard', 79], ['Gear_JerseyStyle_SleeveTight', 3059], ['Gear_JerseyStyle_SleeveLong', 24]]));
    assert.equal(m.match('JerseyStyle_RolledLow').value, 'Gear_JerseyStyle_SleeveStandard');
  });
});

describe('contract migration', () => {
  const layout = { salaryYears: 7, bonusYears: 7 };
  it('rebuilds M26 contract fields from PLCT', () => {
    const out: Rec = new Map([['PCSA', { type: 0, value: 999 }]]);
    const plct: Rec = new Map(
      Object.entries({ PCON: 3, PSA0: 100, PSA1: 110, PSA2: 120, PSA3: 0, PSB0: 20, PSB1: 20, PSB2: 20 }).map(([k, v]) => [k, { type: 0, value: v }]),
    );
    const stats = newContractStats();
    migrateContract(out, plct, layout, stats, 'x');
    assert.equal(getInt(out, 'PCON'), 3);
    assert.equal(getInt(out, 'PCYL'), 3);
    assert.equal(getInt(out, 'PVCO'), 3);
    assert.equal(getInt(out, 'PTSA'), 330);
    assert.equal(getInt(out, 'PVTS'), 330);
    assert.equal(getInt(out, 'PSBO'), 60);
    assert.equal(getInt(out, 'PCSA'), 120);
    assert.equal(getInt(out, 'PSA6'), 0);
  });
  it('clamps 8-year contracts to 7 and zeroes free agents', () => {
    const plct: Rec = new Map(Object.entries({ PCON: 8, PSA0: 1, PSA7: 9 }).map(([k, v]) => [k, { type: 0, value: v }]));
    const out: Rec = new Map();
    const stats = newContractStats();
    migrateContract(out, plct, layout, stats, 'x');
    assert.equal(getInt(out, 'PCON'), 7);
    assert.equal(out.has('PSA7'), false);
    assert.equal(getInt(out, 'PTSA'), 1);
    assert.equal(stats.yearsClamped, 1);
    const fa: Rec = new Map([['PCSA', { type: 0, value: 55 }], ['PCYL', { type: 0, value: 2 }]]);
    migrateContract(fa, undefined, layout, stats, 'fa');
    assert.equal(getInt(fa, 'PCON'), 0);
    assert.equal(getInt(fa, 'PCYL'), 0);
    assert.equal(getInt(fa, 'PCSA'), 55);
  });
});
