import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import type http from 'node:http';
import { createServer, outputFilename } from '../src/server.ts';
import { readFbchunks } from '../src/fbchunks/index.ts';
import { readM26, readM27, skipReason } from './helpers.ts';

describe('HTTP API', () => {
  let server: http.Server;
  let base = '';

  before(async () => {
    server = createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  it('serves health and the static UI', async () => {
    assert.deepEqual(await (await fetch(`${base}/api/health`)).json(), { ok: true });
    const page = await fetch(`${base}/`);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
    assert.equal((await fetch(`${base}/..%2Fpackage.json`)).status, 403);
    assert.equal((await fetch(`${base}/api/nope`)).status, 404);
  });

  it('names output files using Madden ROSTER-<name> format without extra hyphens', () => {
    assert.equal(outputFilename('ROSTER-JAEGER'), 'ROSTER-JAEGER_M26');
    assert.equal(outputFilename('ROSTER-JAEGER', 'M27 Vanilla'), 'ROSTER-M27_Vanilla');
    assert.equal(outputFilename('ROSTER-JAEGER', 'ROSTER-My-Roster'), 'ROSTER-My_Roster');
    assert.equal(outputFilename('../../evil name'), 'ROSTER-evil_name_M26');
  });

  it('POST /api/inspect reports versions', { skip: skipReason }, async () => {
    const form = new FormData();
    form.set('m27', new Blob([readM27()]), 'ROSTER-JAEGER');
    form.set('m26', new Blob([readM26()]), 'ROSTER-Official');
    const res = await fetch(`${base}/api/inspect`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.m27.game, 'Madden 27');
    assert.equal(body.m27.year, 2027);
    assert.equal(body.m27.players, 3041);
    assert.equal(body.m26.game, 'Madden 26');
    assert.equal(body.m26.rosterName, 'Madden-26-RL12-9029966');
    assert.ok(body.m26.tables.some((t: { name: string }) => t.name === 'PLAY'));
  });

  it('POST /api/inspect returns per-file errors for junk', async () => {
    const form = new FormData();
    form.set('m27', new Blob([Buffer.from('not a roster at all, definitely not')]), 'junk.bin');
    const body = await (await fetch(`${base}/api/inspect`, { method: 'POST', body: form })).json();
    assert.match(body.m27.error, /FBCHUNKS|small/);
  });

  it('POST /api/convert + GET /api/download/:id', { skip: skipReason }, async () => {
    const form = new FormData();
    form.set('m27', new Blob([readM27()]), 'ROSTER-JAEGER');
    form.set('m26', new Blob([readM26()]), 'ROSTER-Official');
    form.set('options', JSON.stringify({ matchedVisualMode: 'keep-m26', includeInjuries: false }));
    const res = await fetch(`${base}/api/convert`, { method: 'POST', body: form });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.filename, 'ROSTER-JAEGER_M26');
    assert.equal(body.report.output.year, 2026);
    const dl = await fetch(`${base}${body.downloadUrl}`);
    assert.equal(dl.status, 200);
    assert.match(dl.headers.get('content-disposition') ?? '', /ROSTER-JAEGER_M26/);
    const file = Buffer.from(await dl.arrayBuffer());
    assert.equal(file.length, 6_291_530);
    const f = readFbchunks(file);
    assert.equal(f.header.year, 2026);
    assert.ok(f.checksumValid);
  });

  it('POST /api/convert validates input', async () => {
    const form = new FormData();
    form.set('m27', new Blob([Buffer.alloc(10)]), 'a');
    assert.equal((await fetch(`${base}/api/convert`, { method: 'POST', body: form })).status, 400);
    const form2 = new FormData();
    form2.set('m27', new Blob([Buffer.alloc(100)]), 'a');
    form2.set('m26', new Blob([Buffer.alloc(100)]), 'b');
    const res = await fetch(`${base}/api/convert`, { method: 'POST', body: form2 });
    assert.equal(res.status, 422);
    assert.equal((await fetch(`${base}/api/download/00000000-0000-0000-0000-000000000000`)).status, 404);
  });
});
