#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { convertRoster } from './converter/convert.ts';
import { inspectRoster } from './converter/inspect.ts';
import type { MatchedVisualMode } from './converter/types.ts';
import { convertDraftClass, draftOutputFilename, inspectDraftClass } from './draft/convert.ts';

/** Draft classes (CAREERDRAFT-*) use a 52-byte header-size field at 0x0A; rosters use 56. */
function isDraftClass(buf: Buffer): boolean {
  return buf.length >= 0x46 && buf.toString('latin1', 0, 8) === 'FBCHUNKS' && buf.readUInt32LE(0x0a) === 0x34;
}

const USAGE = `Madden 24 / 25 / 27 -> Madden 26 roster converter

Usage:
  m27-to-m26 --m27 <ROSTER-M24|M25|M27> --m26 <ROSTER-M26-BASE> --out <OUTPUT> [options]
  m27-to-m26 --draft <CAREERDRAFT-M24|M25|M27> [--out <OUTPUT>] [--rating-adjust <n>] [--adjust-physicals] [--name <name>]
  m27-to-m26 --inspect <ROSTER | CAREERDRAFT>

Options:
  --m27 <path>             Source roster to convert: Madden 24, 25 or 27 (FBCHUNKS)
  --source <path>          Alias of --m27
  --m26 <path>             Madden 26 base roster used for schema, faces, gear and portraits
  --out <path>             Output Madden 26 roster file (default: <m27 name>-M26 next to the source)
  --visual-mode <mode>     keep-m26 (default) | m27-equipment-m26-face
  --include-injuries       Carry over the source INJY table (default: off)
  --name <roster name>     Override the roster name stored in the file header
  --report <path>          Write the full JSON conversion report to this path
  --json                   Print the full report as JSON instead of a summary
  --inspect <path>         Print information about a roster or draft class file and exit

Draft class options (no Madden 26 base file needed):
  --draft <path>           Madden 24, 25 or 27 CAREERDRAFT-* draft class to convert to Madden 26
  --rating-adjust <n>      Shift prospect ratings by n (-15..+10, default 0)
  --adjust-physicals       Also shift speed/accel/agility/COD/strength/jumping/injury/stamina/toughness
  --name <name>            Output name: writes CAREERDRAFT-<name> (default CAREERDRAFT-<source>_M26)
  -h, --help               Show this help
`;

/** Allow "--rating-adjust -5" (node:util parseArgs would treat "-5" as an option). */
function joinNegativeValues(argv: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--rating-adjust' && i + 1 < argv.length && /^-\d+$/.test(argv[i + 1])) out.push(`--rating-adjust=${argv[++i]}`);
    else out.push(argv[i]);
  }
  return out;
}

function fail(msg: string): never {
  process.stderr.write(`Error: ${msg}\n\n${USAGE}`);
  process.exit(1);
}

function main(): void {
  let args;
  try {
    args = parseArgs({
      args: joinNegativeValues(process.argv.slice(2)),
      options: {
        m27: { type: 'string' },
        source: { type: 'string' },
        m26: { type: 'string' },
        out: { type: 'string', short: 'o' },
        'visual-mode': { type: 'string' },
        'include-injuries': { type: 'boolean' },
        name: { type: 'string' },
        report: { type: 'string' },
        json: { type: 'boolean' },
        inspect: { type: 'string' },
        draft: { type: 'string' },
        'rating-adjust': { type: 'string' },
        'adjust-physicals': { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
      allowPositionals: false,
    }).values;
  } catch (e) {
    fail((e as Error).message);
  }

  if (args.help) {
    process.stdout.write(USAGE);
    return;
  }

  if (args.inspect) {
    const buf = fs.readFileSync(args.inspect);
    const info = isDraftClass(buf) ? inspectDraftClass(buf) : inspectRoster(buf);
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    return;
  }

  if (args.draft) {
    runDraft(args.draft, args);
    return;
  }

  args.m27 ??= args.source;
  if (!args.m27) fail('--m27 (or --source) is required');
  if (!args.m26) fail('--m26 is required');
  const mode = (args['visual-mode'] ?? 'keep-m26') as MatchedVisualMode;
  if (mode !== 'keep-m26' && mode !== 'm27-equipment-m26-face') fail(`invalid --visual-mode "${mode}"`);
  const out = args.out ?? path.join(path.dirname(args.m27), `${path.basename(args.m27)}-M26`);

  const { outputBuffer, report } = convertRoster(fs.readFileSync(args.m27), fs.readFileSync(args.m26), {
    matchedVisualMode: mode,
    includeInjuries: args['include-injuries'] === true,
    rosterName: args.name,
  });
  fs.writeFileSync(out, outputBuffer);
  if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2));

  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const p = report.players;
  const lines = [
    `Converted ${report.source.game} "${report.source.rosterName}" -> ${report.output.game} (${report.durationMs} ms)`,
    `  Output:     ${out}`,
    `  File:       ${report.output.fileSize} bytes, checksum ${report.output.checksum} (${report.output.checksumValid ? 'valid' : 'INVALID'})`,
    `  Tables:     ${report.tables.emitted.join(', ')} (dropped: ${report.tables.droppedFromSource.join(', ') || 'none'})`,
    `  Players:    ${p.outputPlayers} (${p.matched} matched to M26, ${p.newPlayers} new; ${p.pgidCollisions} PGID collisions)`,
    `  Matched by: ${Object.entries(p.matchedBy).map(([k, v]) => `${k}=${v}`).join(', ')}`,
    report.source.contractSource === 'PLCT'
      ? `  Contracts:  ${report.contracts.fromPlct} from PLCT, ${report.contracts.noContract} without contract, ${report.contracts.yearsClamped} clamped`
      : `  Contracts:  ${report.contracts.inlineKept} kept from source PLAY, ${report.contracts.noContract} without contract, ${report.contracts.yearsClamped} clamped`,
    `  Visuals:    ${report.visuals.blobsFromM26} from M26, ${report.visuals.blobsFromM27} sanitised from source ${report.source.visualTable ?? '(none)'}, ${report.visuals.legacySlotsRemapped} legacy slots renumbered, ${report.visuals.itanRemapped} assets remapped, ${report.visuals.genrRemapped} heads remapped`,
    `  Portraits:  ${report.portraits.keptFromM26} kept (M26), ${report.portraits.keptFromM27} kept (source), ${report.portraits.genericAssigned} generic 3D heads, ${report.portraits.reset} source portraits not valid in M26`,
    ...(report.draftPicks.fromBase ? [`  Draft picks: ${report.draftPicks.kept} kept from the M26 base (source has no DFTP table)`] : []),
    ...report.warnings.map((w) => `  Warning:    ${w}`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

function runDraft(
  src: string,
  args: { out?: string; name?: string; report?: string; json?: boolean; 'rating-adjust'?: string; 'adjust-physicals'?: boolean },
): void {
  let ratingAdjustment = 0;
  if (args['rating-adjust'] !== undefined) {
    ratingAdjustment = Number(args['rating-adjust']);
    if (!Number.isInteger(ratingAdjustment)) fail(`invalid --rating-adjust "${args['rating-adjust']}"`);
  }
  const out = args.out ?? path.join(path.dirname(src), draftOutputFilename(path.basename(src), args.name));
  const { outputBuffer, report } = convertDraftClass(fs.readFileSync(src), {
    ratingAdjustment,
    adjustPhysicals: args['adjust-physicals'] === true,
    draftName: args.name,
  });
  fs.writeFileSync(out, outputBuffer);
  if (args.report) fs.writeFileSync(args.report, JSON.stringify(report, null, 2));
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return;
  }
  const p = report.prospects;
  const v = report.visuals;
  const r = report.ratings;
  const lines = [
    `Converted ${report.source.game} draft class (${report.source.prospects} prospects) -> ${report.output.game} (${report.durationMs} ms)`,
    `  Output:     ${out} (${report.output.fileSize} bytes, dcVer ${report.output.dcVer})`,
    `  Faces:      ${p.cyberfacesStripped} cyber faces stripped, ${p.headsRemapped} heads remapped, ${p.portraitsAssigned} generic 3D portraits`,
    ...(p.headsFromPortrait || p.headsGuessed
      ? [`  Heads:      ${p.headsFromPortrait} matched from portrait ID, ${p.headsGuessed} without any head hint`]
      : []),
    `  Visuals:    ${v.assetsRemapped} assets remapped, ${v.assetsDropped} dropped, max JSON ${v.maxJsonBytes}/4095 bytes`,
    ...(v.emptyVisualsBuilt ? [`  Gear:       ${v.emptyVisualsBuilt} empty visuals rebuilt with default Madden 26 gear`] : []),
    ...(p.heightsFixed ? [`  Heights:    ${p.heightsFixed} impossible heights replaced with a typical height for the position`] : []),
    ...(p.bodyTypesDerived ? [`  Body types: ${p.bodyTypesDerived} derived from position / weight (source has no body type)`] : []),
    `  Ratings:    adjustment ${r.adjustment}${r.adjustPhysicals ? ' (incl. physicals)' : ''}, avg OVR ${r.avgOverallBefore} -> ${r.avgOverallAfter}`,
    ...report.warnings.map((w) => `  Warning:    ${w}`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
}

try {
  main();
} catch (e) {
  process.stderr.write(`Error: ${(e as Error).message}\n`);
  process.exit(1);
}
