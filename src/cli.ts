#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { convertRoster } from './converter/convert.ts';
import { inspectRoster } from './converter/inspect.ts';
import type { MatchedVisualMode } from './converter/types.ts';

const USAGE = `Madden 27 -> Madden 26 roster converter

Usage:
  m27-to-m26 --m27 <ROSTER-M27> --m26 <ROSTER-M26-BASE> --out <OUTPUT> [options]
  m27-to-m26 --inspect <ROSTER>

Options:
  --m27 <path>             Madden 27 source roster (FBCHUNKS)
  --m26 <path>             Madden 26 base roster used for schema, faces, gear and portraits
  --out <path>             Output Madden 26 roster file (default: <m27 name>-M26 next to the source)
  --visual-mode <mode>     keep-m26 (default) | m27-equipment-m26-face
  --include-injuries       Carry over the M27 INJY table (default: off)
  --name <roster name>     Override the roster name stored in the file header
  --report <path>          Write the full JSON conversion report to this path
  --json                   Print the full report as JSON instead of a summary
  --inspect <path>         Print information about a roster file and exit
  -h, --help               Show this help
`;

function fail(msg: string): never {
  process.stderr.write(`Error: ${msg}\n\n${USAGE}`);
  process.exit(1);
}

function main(): void {
  let args;
  try {
    args = parseArgs({
      options: {
        m27: { type: 'string' },
        m26: { type: 'string' },
        out: { type: 'string', short: 'o' },
        'visual-mode': { type: 'string' },
        'include-injuries': { type: 'boolean' },
        name: { type: 'string' },
        report: { type: 'string' },
        json: { type: 'boolean' },
        inspect: { type: 'string' },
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
    const info = inspectRoster(fs.readFileSync(args.inspect));
    process.stdout.write(`${JSON.stringify(info, null, 2)}\n`);
    return;
  }

  if (!args.m27) fail('--m27 is required');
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
    `  Contracts:  ${report.contracts.fromPlct} from PLCT, ${report.contracts.noContract} without contract, ${report.contracts.yearsClamped} clamped`,
    `  Visuals:    ${report.visuals.blobsFromM26} from M26, ${report.visuals.blobsFromM27} sanitised from M27, ${report.visuals.itanRemapped} assets remapped, ${report.visuals.genrRemapped} heads remapped`,
    `  Portraits:  ${report.portraits.keptFromM26} kept (M26), ${report.portraits.keptFromM27} kept (M27), ${report.portraits.genericAssigned} generic 3D heads, ${report.portraits.reset} silhouette`,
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
