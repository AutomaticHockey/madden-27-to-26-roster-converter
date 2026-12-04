import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');

/** Real sample rosters (read-only). Override with M26_ROSTER / M27_ROSTER env vars. */
export const M26_PATH = process.env.M26_ROSTER ?? path.join(root, 'Madden 26 roster file', 'ROSTER-Official');
export const M27_PATH = process.env.M27_ROSTER ?? path.join(root, 'Jaeger-Roster', 'ROSTER-JAEGER');

export const samplesAvailable = fs.existsSync(M26_PATH) && fs.existsSync(M27_PATH);
export const skipReason = samplesAvailable ? false : `sample rosters not found (${M26_PATH}, ${M27_PATH})`;

let m26: Buffer | undefined;
let m27: Buffer | undefined;
export const readM26 = (): Buffer => (m26 ??= fs.readFileSync(M26_PATH));
export const readM27 = (): Buffer => (m27 ??= fs.readFileSync(M27_PATH));
