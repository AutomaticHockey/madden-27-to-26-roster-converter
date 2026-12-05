import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { convertRoster, ConversionError } from './converter/convert.ts';
import { inspectRoster } from './converter/inspect.ts';
import { FbchunksError } from './fbchunks/index.ts';
import { TdfParseError } from './tdb2/reader.ts';
import type { ConvertOptions, MatchedVisualMode } from './converter/types.ts';
import { convertDraftClass, draftOutputFilename, inspectDraftClass, RATING_ADJUSTMENT_MAX, RATING_ADJUSTMENT_MIN } from './draft/convert.ts';
import { DraftClassError } from './draft/parser.ts';
import type { DraftConvertOptions } from './draft/types.ts';

export const DEFAULT_PORT = 3456;
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const DOWNLOAD_TTL_MS = 30 * 60 * 1000;
const MAX_STORED_RESULTS = 20;

const here = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PUBLIC_DIR = path.resolve(here, '..', 'public');

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

interface StoredResult {
  buffer: Buffer;
  filename: string;
  createdAt: number;
}

class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  const data = JSON.stringify(body);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(data), 'Cache-Control': 'no-store' });
  res.end(data);
}

async function readBody(req: http.IncomingMessage): Promise<Buffer> {
  const declared = Number(req.headers['content-length'] ?? 0);
  if (declared > MAX_BODY_BYTES) throw new HttpError(413, `Upload too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB)`);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, `Upload too large (max ${MAX_BODY_BYTES / 1024 / 1024} MB)`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readForm(req: http.IncomingMessage): Promise<FormData> {
  const type = req.headers['content-type'] ?? '';
  if (!type.toLowerCase().startsWith('multipart/form-data')) throw new HttpError(415, 'Expected multipart/form-data');
  const body = await readBody(req);
  try {
    return await new Request('http://localhost/upload', { method: 'POST', headers: { 'content-type': type }, body: new Uint8Array(body) }).formData();
  } catch {
    throw new HttpError(400, 'Malformed multipart body');
  }
}

async function fileField(form: FormData, name: string): Promise<{ buffer: Buffer; filename: string } | undefined> {
  const v = form.get(name);
  if (!v || typeof v === 'string') return undefined;
  return { buffer: Buffer.from(await v.arrayBuffer()), filename: (v as File).name || name };
}

function parseOptions(form: FormData): ConvertOptions {
  let opts: Record<string, unknown> = {};
  const raw = form.get('options');
  if (typeof raw === 'string' && raw.trim()) {
    try {
      opts = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'options must be valid JSON');
    }
  }
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  const mode = (field('matchedVisualMode') ?? opts.matchedVisualMode ?? 'keep-m26') as MatchedVisualMode;
  if (mode !== 'keep-m26' && mode !== 'm27-equipment-m26-face') throw new HttpError(400, `Invalid matchedVisualMode "${String(mode)}"`);
  const inj = field('includeInjuries') ?? opts.includeInjuries;
  const gp = field('genericPortraits') ?? opts.genericPortraits;
  const rosterName = field('rosterName') ?? (typeof opts.rosterName === 'string' ? opts.rosterName : undefined);
  return {
    matchedVisualMode: mode,
    includeInjuries: inj === true || inj === 'true' || inj === '1' || inj === 'on',
    genericPortraits: gp === undefined ? true : !(gp === false || gp === 'false' || gp === '0' || gp === 'off'),
    rosterName: rosterName && rosterName.trim() ? rosterName.trim() : undefined,
  };
}

export function outputFilename(sourceName: string, rosterName?: string): string {
  const cleanPart = (raw: string) =>
    path
      .basename(raw)
      .replace(/^ROSTER-/i, '')
      .replace(/[^A-Za-z0-9_]+/g, '_')
      .replace(/^_+|_+$/g, '');
  if (rosterName && rosterName.trim()) {
    const custom = cleanPart(rosterName.trim());
    if (custom) return `ROSTER-${custom}`;
  }
  const base = cleanPart(sourceName || 'Converted') || 'Converted';
  return `ROSTER-${base}_M26`;
}

const truthy = (v: unknown) => v === true || v === 'true' || v === '1' || v === 'on';

export function parseDraftOptions(form: FormData): DraftConvertOptions {
  let opts: Record<string, unknown> = {};
  const raw = form.get('options');
  if (typeof raw === 'string' && raw.trim()) {
    try {
      opts = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'options must be valid JSON');
    }
  }
  const field = (k: string) => {
    const v = form.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  const adjRaw = field('ratingAdjustment') ?? opts.ratingAdjustment;
  let ratingAdjustment = 0;
  if (adjRaw !== undefined && adjRaw !== null && adjRaw !== '') {
    ratingAdjustment = Number(adjRaw);
    if (!Number.isInteger(ratingAdjustment) || ratingAdjustment < RATING_ADJUSTMENT_MIN || ratingAdjustment > RATING_ADJUSTMENT_MAX) {
      throw new HttpError(400, `ratingAdjustment must be an integer from ${RATING_ADJUSTMENT_MIN} to ${RATING_ADJUSTMENT_MAX}`);
    }
  }
  const draftName = field('draftName') ?? (typeof opts.draftName === 'string' ? opts.draftName : undefined);
  return {
    ratingAdjustment,
    adjustPhysicals: truthy(field('adjustPhysicals') ?? opts.adjustPhysicals),
    draftName: draftName && draftName.trim() ? draftName.trim() : undefined,
  };
}

function isRosterError(e: unknown): boolean {
  return e instanceof FbchunksError || e instanceof TdfParseError || e instanceof ConversionError;
}

export interface ServerOptions {
  publicDir?: string;
}

export function createServer(opts: ServerOptions = {}): http.Server {
  const publicDir = path.resolve(opts.publicDir ?? DEFAULT_PUBLIC_DIR);
  const results = new Map<string, StoredResult>();

  const prune = () => {
    const now = Date.now();
    for (const [id, r] of results) if (now - r.createdAt > DOWNLOAD_TTL_MS) results.delete(id);
    while (results.size > MAX_STORED_RESULTS) results.delete(results.keys().next().value!);
  };

  const serveStatic = (req: http.IncomingMessage, res: http.ServerResponse, pathname: string) => {
    let rel: string;
    try {
      rel = decodeURIComponent(pathname);
    } catch {
      throw new HttpError(400, 'Bad path');
    }
    if (rel.endsWith('/')) rel += 'index.html';
    const file = path.resolve(publicDir, `.${rel}`);
    if (file !== publicDir && !file.startsWith(publicDir + path.sep)) throw new HttpError(403, 'Forbidden');
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      throw new HttpError(404, 'Not found');
    }
    if (!stat.isFile()) throw new HttpError(404, 'Not found');
    res.writeHead(200, { 'Content-Type': MIME[path.extname(file).toLowerCase()] ?? 'application/octet-stream', 'Content-Length': stat.size });
    if (req.method === 'HEAD') return void res.end();
    fs.createReadStream(file).pipe(res);
  };

  const handle = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;

    if (p === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true });

    if (p === '/api/inspect') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      const form = await readForm(req);
      const out: Record<string, unknown> = {};
      for (const key of ['m27', 'm26']) {
        const f = await fileField(form, key);
        if (!f) continue;
        try {
          out[key] = { filename: f.filename, ...inspectRoster(f.buffer) };
        } catch (e) {
          if (!isRosterError(e)) throw e;
          out[key] = { filename: f.filename, error: (e as Error).message };
        }
      }
      if (Object.keys(out).length === 0) throw new HttpError(400, 'Upload a roster file in the "m27" and/or "m26" field');
      return sendJson(res, 200, out);
    }

    if (p === '/api/convert') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      const form = await readForm(req);
      const m27 = await fileField(form, 'm27');
      const m26 = await fileField(form, 'm26');
      if (!m27 || !m26) throw new HttpError(400, 'Both the source roster ("m27" field: Madden 24, 25 or 27) and the "m26" base roster are required');
      const options = parseOptions(form);
      let result;
      try {
        result = convertRoster(m27.buffer, m26.buffer, options);
      } catch (e) {
        if (isRosterError(e)) throw new HttpError(422, (e as Error).message);
        throw e;
      }
      prune();
      const id = crypto.randomUUID();
      const filename = outputFilename(m27.filename, options.rosterName);
      results.set(id, { buffer: result.outputBuffer, filename, createdAt: Date.now() });
      return sendJson(res, 200, { downloadId: id, downloadUrl: `/api/download/${id}`, filename, size: result.outputBuffer.length, report: result.report });
    }

    if (p === '/api/draft/inspect') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      const form = await readForm(req);
      const f = await fileField(form, 'draft');
      if (!f) throw new HttpError(400, 'Upload a CAREERDRAFT file in the "draft" field');
      try {
        return sendJson(res, 200, { filename: f.filename, ...inspectDraftClass(f.buffer) });
      } catch (e) {
        if (e instanceof DraftClassError) throw new HttpError(422, e.message);
        throw e;
      }
    }

    if (p === '/api/draft/convert') {
      if (req.method !== 'POST') throw new HttpError(405, 'Use POST');
      const form = await readForm(req);
      const f = await fileField(form, 'draft');
      if (!f) throw new HttpError(400, 'A Madden 24, 25 or 27 CAREERDRAFT file is required in the "draft" field');
      const options = parseDraftOptions(form);
      let result;
      try {
        result = convertDraftClass(f.buffer, options);
      } catch (e) {
        if (e instanceof DraftClassError) throw new HttpError(422, e.message);
        throw e;
      }
      prune();
      const id = crypto.randomUUID();
      const filename = draftOutputFilename(f.filename, options.draftName);
      results.set(id, { buffer: result.outputBuffer, filename, createdAt: Date.now() });
      return sendJson(res, 200, { downloadId: id, downloadUrl: `/api/download/${id}`, filename, size: result.outputBuffer.length, report: result.report });
    }

    const dl = /^\/api\/download\/([0-9a-f-]{36})$/i.exec(p);
    if (dl) {
      if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Use GET');
      prune();
      const r = results.get(dl[1]);
      if (!r) throw new HttpError(404, 'Download expired or not found — convert again');
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': r.buffer.length,
        'Content-Disposition': `attachment; filename="${r.filename}"`,
        'Cache-Control': 'no-store',
      });
      if (req.method === 'HEAD') return void res.end();
      return void res.end(r.buffer);
    }

    if (p.startsWith('/api/')) throw new HttpError(404, 'Unknown API route');
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed');
    return serveStatic(req, res, p);
  };

  return http.createServer((req, res) => {
    handle(req, res).catch((e: unknown) => {
      const status = e instanceof HttpError ? e.status : 500;
      if (status === 500) console.error(e);
      if (res.headersSent) return void res.destroy();
      sendJson(res, status, { error: status === 500 ? `Internal error: ${(e as Error).message}` : (e as Error).message });
    });
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const port = Number(process.env.PORT ?? DEFAULT_PORT);
  const host = process.env.HOST ?? '127.0.0.1';
  createServer().listen(port, host, () => {
    console.log(`M24/M25/M27 -> M26 roster converter running at http://localhost:${port}`);
  });
}
