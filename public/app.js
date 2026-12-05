/* M24 / M25 / M27 → M26 Roster Converter — local web GUI (no dependencies, works offline). */
(() => {
  'use strict';

  // ───────────────────────── helpers ─────────────────────────
  const $ = (id) => document.getElementById(id);
  const NS = 'http://www.w3.org/2000/svg';

  /** Create an element. Text children are always inserted as text nodes (never HTML). */
  function h(tag, attrs, ...kids) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v == null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const kid of kids.flat()) {
      if (kid == null || kid === false) continue;
      el.append(kid instanceof Node ? kid : document.createTextNode(String(kid)));
    }
    return el;
  }

  const ICONS = {
    upload: '<path d="M12 16V4m0 0L7.5 8.5M12 4l4.5 4.5M4 16v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/>',
    check: '<path d="M4 12.5l5 5L20 6.5"/>',
    x: '<circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/>',
    warn: '<path d="M12 3.5L2.5 20h19z"/><path d="M12 10v4.5M12 17.5v.01"/>',
    shield: '<path d="M12 3l8 3v6c0 4.5-3.2 8-8 9-4.8-1-8-4.5-8-9V6z"/><path d="M8.5 12l2.5 2.5L16 9.5"/>',
  };
  function icon(name, size = 16) {
    const s = document.createElementNS(NS, 'svg');
    s.setAttribute('viewBox', '0 0 24 24');
    s.setAttribute('width', size);
    s.setAttribute('height', size);
    s.setAttribute('fill', 'none');
    s.setAttribute('stroke', 'currentColor');
    s.setAttribute('stroke-width', '2');
    s.setAttribute('stroke-linecap', 'round');
    s.setAttribute('stroke-linejoin', 'round');
    s.setAttribute('aria-hidden', 'true');
    s.innerHTML = ICONS[name]; // static, trusted strings only
    return s;
  }

  const fmtInt = (n) => (typeof n === 'number' ? n.toLocaleString('en-US') : String(n ?? '—'));
  const sum = (o) => Object.values(o || {}).reduce((a, b) => a + (Number(b) || 0), 0);
  function fmtBytes(n) {
    if (!Number.isFinite(n)) return '—';
    if (n >= 1e6) return (n / 1e6).toFixed(2) + ' MB';
    if (n >= 1e3) return (n / 1e3).toFixed(1) + ' KB';
    return n + ' B';
  }
  function fmtDuration(ms) {
    if (!Number.isFinite(ms)) return '—';
    return ms >= 1000 ? (ms / 1000).toFixed(2) + ' s' : Math.round(ms) + ' ms';
  }
  const sortedEntries = (o) => Object.entries(o || {}).sort((a, b) => (typeof b[1] === 'number' ? b[1] - a[1] : 0) || a[0].localeCompare(b[0]));

  // ───────────────────────── state ─────────────────────────
  const SLOTS = {
    m27: {
      tag: 'M24–M27', title: 'Source Roster (M24 / M25 / M27)', sub: 'Madden 24, 25, or 27 roster file to convert into Madden 26.',
      expectYears: [2024, 2025, 2027], need: 'Madden 24, 25, or 27',
    },
    m26: {
      tag: 'Madden 26', title: 'Madden 26 Base Roster', sub: 'Your existing Madden 26 roster used as the base (FBCHUNKS, year 2026).',
      expectYears: [2026], need: 'Madden 26',
    },
  };
  const state = {
    m27: { file: null, info: null, verdict: null, loading: false, token: 0 },
    m26: { file: null, info: null, verdict: null, loading: false, token: 0 },
    converting: false,
    result: null,
  };

  // ───────────────────────── health ─────────────────────────
  async function checkHealth() {
    const box = $('health');
    try {
      const r = await fetch('/api/health', { cache: 'no-store' });
      const j = await r.json();
      if (!j.ok) throw new Error('not ok');
      box.classList.add('ok');
      box.classList.remove('bad');
      $('healthText').textContent = 'Engine online · local';
    } catch {
      box.classList.add('bad');
      box.classList.remove('ok');
      $('healthText').textContent = 'Engine offline';
    }
  }

  // ───────────────────────── drop cards ─────────────────────────
  /** Decide whether an inspection result is acceptable for a slot. */
  function judge(slot, data) {
    if (!data) return { level: 'error', message: 'No inspection result was returned.' };
    if (data.error) return { level: 'error', message: `Not a valid FBCHUNKS roster file. ${data.error}` };
    const want = SLOTS[slot].expectYears;
    const other = slot === 'm27' ? 'm26' : 'm27';
    if (!want.includes(data.year)) {
      if (SLOTS[other].expectYears.includes(data.year)) {
        return {
          level: 'error',
          message: `This is a ${data.game} roster, but this slot needs ${SLOTS[slot].need}. Drop it in the ${SLOTS[other].title} card instead.`,
          swap: other,
        };
      }
      return { level: 'error', message: `This looks like ${data.game || 'an unknown game'} (year ${data.year}). This slot needs a ${SLOTS[slot].need} roster.` };
    }
    if (!data.checksumValid) return { level: 'warn', message: 'The checksum does not match the data. The file may be corrupted or edited — conversion can still be attempted.' };
    return { level: 'ok' };
  }

  function renderSlot(slot) {
    const s = state[slot];
    const meta = SLOTS[slot];
    const body = $('body-' + slot);
    const zone = $('zone-' + slot);
    zone.classList.toggle('loaded', !!s.file);
    zone.classList.toggle('is-ok', s.verdict?.level === 'ok');
    zone.classList.toggle('is-warn', s.verdict?.level === 'warn');
    zone.classList.toggle('is-error', s.verdict?.level === 'error');

    const head = h('div', null,
      h('div', { class: 'dz-head' }, h('span', { class: 'dz-tag ' + slot }, meta.tag), h('h3', { class: 'dz-title' }, meta.title.replace(meta.tag + ' ', ''))),
      h('p', { class: 'dz-sub', id: 'hint-' + slot }, meta.sub));

    const kids = [head];

    if (!s.file) {
      const ic = h('div', { class: 'dz-icon' }, icon('upload', 26));
      kids.push(h('div', { class: 'dz-empty' }, ic,
        h('div', { class: 'dz-cta' }, 'Drop roster file here or ', h('u', null, 'browse')),
        h('div', { class: 'muted' }, 'Any file name — the contents are what count.')));
    } else if (s.loading) {
      kids.push(fileRow(s.file), h('div', { class: 'dz-loading' }, h('span', { class: 'spinner dark' }), 'Inspecting roster…'));
    } else {
      kids.push(fileRow(s.file));
      const d = s.info;
      const v = s.verdict;
      if (v.level === 'error') {
        kids.push(h('div', { class: 'alert alert-error', role: 'alert' }, icon('x', 18), h('div', null, h('strong', null, 'Cannot use this file. '), v.message)));
      } else {
        if (v.level === 'warn') kids.push(h('div', { class: 'alert alert-warn', role: 'alert' }, icon('warn', 18), h('div', null, h('strong', null, 'Warning. '), v.message)));
        kids.push(h('div', { class: 'badges' },
          h('span', { class: 'badge badge-info' }, d.game),
          d.checksumValid
            ? h('span', { class: 'badge badge-ok' }, icon('shield', 13), 'Checksum valid')
            : h('span', { class: 'badge badge-bad' }, icon('warn', 13), 'Checksum invalid'),
          h('span', { class: 'badge badge-ok' }, icon('check', 13), 'Correct slot')));
        kids.push(h('p', { class: 'rname' }, 'Roster name: ', h('b', null, d.rosterName || '(unnamed)')));
        kids.push(h('div', { class: 'stat-row' },
          stat(fmtInt(d.players), 'players'),
          stat(fmtInt(d.tables.length), 'tables'),
          stat(fmtInt(d.teams), 'teams')));
      }
      if (v.level !== 'ok' && v.swap) {
        // no auto-swap; message already tells the user which card to use
      }
    }
    if (s.file && !s.loading) kids.push(h('div', { class: 'dz-change' }, 'Click or drop another file to ', h('u', null, 'replace'), ' it.'));
    body.replaceChildren(...kids);
  }
  const stat = (v, l) => h('div', { class: 'stat' }, h('b', null, v), h('span', null, l));
  const fileRow = (f) => h('div', { class: 'dz-file' }, h('span', { class: 'dz-file-name', title: f.name }, f.name), h('span', { class: 'dz-file-size' }, fmtBytes(f.size)));

  async function loadFile(slot, file) {
    if (!file) return;
    const s = state[slot];
    const token = ++s.token;
    Object.assign(s, { file, info: null, verdict: null, loading: true });
    clearResult();
    hideError();
    renderSlot(slot);
    refresh();
    try {
      const fd = new FormData();
      fd.append(slot, file, file.name);
      const r = await fetch('/api/inspect', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (token !== s.token) return;
      if (!r.ok) throw new Error(j.error || `Server returned ${r.status}`);
      s.info = j[slot];
      s.verdict = judge(slot, s.info);
    } catch (e) {
      if (token !== s.token) return;
      s.info = null;
      s.verdict = { level: 'error', message: `Could not inspect file: ${e.message}` };
    }
    s.loading = false;
    renderSlot(slot);
    refresh();
  }

  function wireSlot(slot) {
    const zone = $('zone-' + slot);
    const input = $('file-' + slot);
    input.addEventListener('change', () => {
      const f = input.files && input.files[0];
      input.value = '';
      loadFile(slot, f);
    });
    let depth = 0;
    zone.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; zone.classList.add('dragover'); });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    zone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; zone.classList.remove('dragover'); } });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      zone.classList.remove('dragover');
      const f = e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0];
      loadFile(slot, f);
    });
    renderSlot(slot);
  }

  // Dropping outside a card must not navigate the browser to the file.
  for (const ev of ['dragover', 'drop']) window.addEventListener(ev, (e) => { if (!e.target.closest || !e.target.closest('.dropzone')) e.preventDefault(); });

  // ───────────────────────── options + convert button ─────────────────────────
  const canConvert = () => ['m27', 'm26'].every((k) => state[k].file && !state[k].loading && state[k].verdict && state[k].verdict.level !== 'error');

  function refresh() {
    const ready = canConvert() && !state.converting;
    $('convertBtn').disabled = !ready;
    const hint = $('convertHint');
    if (state.converting) hint.textContent = 'Converting — this usually takes a couple of seconds…';
    else if (canConvert()) hint.textContent = 'Ready. Your original files are never modified.';
    else if (['m27', 'm26'].some((k) => state[k].loading)) hint.textContent = 'Inspecting files…';
    else if (['m27', 'm26'].some((k) => state[k].verdict?.level === 'error')) hint.textContent = 'Fix the red error above to continue.';
    else hint.textContent = 'Load a valid Madden 24, 25, or 27 source roster and a Madden 26 base roster to continue.';

    const ph = state.m27.info && !state.m27.info.error && state.m27.info.rosterName;
    $('rosterName').placeholder = ph || 'e.g. MyRoster (leave blank to use source name)';
    if (typeof updateNamePreview === 'function') updateNamePreview();
  }

  function showError(msg) {
    $('errorText').textContent = msg;
    $('errorBanner').hidden = false;
    $('errorBanner').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  const hideError = () => { $('errorBanner').hidden = true; };

  async function convert() {
    if (!canConvert() || state.converting) return;
    state.converting = true;
    hideError();
    clearResult();
    const btn = $('convertBtn');
    btn.classList.add('is-busy');
    $('convertLabel').textContent = 'Converting…';
    $('convertStatus').textContent = 'Reading rosters, matching players, rebuilding contracts and visuals…';
    refresh();
    try {
      const fd = new FormData();
      fd.append('m27', state.m27.file, state.m27.file.name);
      fd.append('m26', state.m26.file, state.m26.file.name);
      fd.append('matchedVisualMode', document.querySelector('input[name="visualMode"]:checked').value);
      fd.append('includeInjuries', $('includeInjuries').checked ? 'true' : 'false');
      fd.append('genericPortraits', $('genericPortraits').checked ? 'true' : 'false');
      const name = $('rosterName').value.trim();
      if (name) fd.append('rosterName', name);
      const r = await fetch('/api/convert', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Server returned ${r.status}`);
      state.result = j;
      renderResult(j);
    } catch (e) {
      showError(e.message || String(e));
    } finally {
      state.converting = false;
      btn.classList.remove('is-busy');
      $('convertLabel').textContent = 'Convert roster';
      $('convertStatus').textContent = '';
      refresh();
    }
  }

  // ───────────────────────── result rendering ─────────────────────────
  function clearResult() {
    state.result = null;
    $('results').hidden = true;
  }

  function kpi(label, value, sub) {
    return h('div', { class: 'kpi' }, h('div', { class: 'kpi-label' }, label), h('div', { class: 'kpi-value' }, value), sub ? h('div', { class: 'kpi-sub' }, sub) : null);
  }

  function table(headers, rows, opts = {}) {
    const numCols = new Set(opts.num || []);
    const monoCols = new Set(opts.mono || []);
    return h('div', { class: 'table-scroll' },
      h('table', { class: 'tbl' + (opts.compact ? ' tbl-compact' : '') },
        h('thead', null, h('tr', null, headers.map((t, i) => h('th', { class: numCols.has(i) ? 'num' : null }, t)))),
        h('tbody', null, rows.map((r) => h('tr', null, r.map((c, i) => h('td', { class: [numCols.has(i) ? 'num' : '', monoCols.has(i) ? 'mono' : ''].join(' ').trim() || null }, c)))))));
  }

  function block(title, count, ...content) {
    return h('section', { class: 'block' }, h('h3', null, title, count != null ? h('span', { class: 'count' }, count) : null), ...content);
  }

  const empty = (t) => h('div', { class: 'empty' }, t);

  function renderResult(res) {
    const rep = res.report;
    const out = rep.output;
    $('resultsSub').textContent = `${fmtInt(out.players)} players written to "${out.rosterName}" in ${fmtDuration(rep.durationMs)}.`;
    $('outName').textContent = res.filename;
    $('outSize').textContent = fmtBytes(res.size);
    const cs = $('outChecksum');
    cs.className = 'badge ' + (out.checksumValid ? 'badge-ok' : 'badge-bad');
    cs.replaceChildren(icon(out.checksumValid ? 'shield' : 'warn', 13), out.checksumValid ? 'Checksum verified' : 'Checksum mismatch');
    const dl = $('downloadBtn');
    dl.href = res.downloadUrl;
    dl.setAttribute('download', res.filename);

    // warnings + clamped (deduplicated & explained in plain English)
    const rawWarnings = rep.warnings || [];
    const clamped = rep.clamped || [];
    const clampedSet = new Set(clamped.map((c) => `${c.table}.${c.field}:`));
    const otherWarnings = rawWarnings.filter((w) => {
      for (const prefix of clampedSet) if (w.startsWith(prefix)) return false;
      return true;
    });
    const describeClamp = (c) => {
      if (c.table === 'TEAM' && /^TRV\d+$/.test(c.field)) {
        return `Madden 26 caps this internal team value at ${fmtInt(c.max)} (the source game allowed higher). Lowered automatically so it loads safely.`;
      }
      if (c.field === 'PCYL' || c.field === 'PCON') {
        return `Madden 26 caps contracts at ${fmtInt(c.max)} years. Shortened automatically with cap hit recalculated.`;
      }
      return `Madden 26 caps ${c.table}.${c.field} at ${fmtInt(c.max)}. Clamped automatically for compatibility.`;
    };
    const describeWarning = (w) => {
      if (/contract\(s\) longer than \d+ years were shortened/.test(w)) {
        const ex = (rep.contracts?.clampExamples || []).slice(0, 3).join(', ');
        return `${w} Madden 26 only supports up to 7-year deals — cap hit was recalculated automatically.${ex ? ` (${ex})` : ''}`;
      }
      return w;
    };
    const totalItems = otherWarnings.length + clamped.length;
    const wb = $('warnBanner');
    wb.hidden = totalItems === 0;
    $('warnTitle').textContent = `${totalItems} automatic adjustment${totalItems === 1 ? '' : 's'} made (safe to load in Madden 26)`;
    $('warnList').replaceChildren(...otherWarnings.map((w) => h('li', null, describeWarning(w))));
    $('warnList').hidden = otherWarnings.length === 0;
    $('clampWrap').hidden = clamped.length === 0;
    const ct = $('clampTbl');
    ct.replaceChildren(
      h('thead', null, h('tr', null, ['Field', 'M26 Limit', 'Adjusted', 'What happened'].map((t, i) => h('th', { class: i === 1 || i === 2 ? 'num' : null }, t)))),
      h('tbody', null, clamped.map((c) => h('tr', null,
        h('td', { class: 'mono' }, `${c.table}.${c.field}`),
        h('td', { class: 'num' }, fmtInt(c.max)),
        h('td', { class: 'num' }, fmtInt(c.count)),
        h('td', null, describeClamp(c), (c.examples && c.examples.length) ? h('div', { class: 'muted' }, c.examples.slice(0, 3).join('; ')) : null)))));

    // KPIs
    const p = rep.players;
    const v = rep.visuals;
    const slotsStripped = sum(v.slotsStripped);
    const kept = rep.portraits.keptFromM26 + rep.portraits.keptFromM27;
    const srcGame = rep.source.game || 'source';
    const inline = rep.source.contractSource === 'PLAY';
    const contractCount = inline ? rep.contracts.inlineKept : rep.contracts.fromPlct;
    const grid = $('kpiGrid');
    grid.replaceChildren(
      kpi('Players converted', fmtInt(p.outputPlayers), `from ${fmtInt(p.sourcePlayers)} in the ${srcGame} roster`),
      kpi('Matched vs new rookies', h('span', null, fmtInt(p.matched), h('small', null, ' / '), fmtInt(p.newPlayers)),
        h('span', null, h('span', { class: 'good' }, 'matched to M26'), ' · ', h('span', { class: 'new' }, 'brand-new'))),
      kpi(inline ? 'Contracts kept' : 'Contracts migrated', fmtInt(contractCount), rep.contracts.noContract ? `${fmtInt(rep.contracts.noContract)} without a contract` : inline ? `all kept from ${srcGame}` : 'all rebuilt from M27 PLCT'),
      kpi('Equipment remaps', fmtInt(v.itanRemapped), `${fmtInt(slotsStripped)} slots stripped · ${fmtInt(v.itanDropped)} items dropped`),
      kpi('Portraits kept / generic', h('span', null, fmtInt(kept), h('small', null, ' / '), fmtInt(rep.portraits.genericAssigned ?? 0)),
        `${fmtInt(rep.portraits.keptFromM26)} M26 photos · ${fmtInt(rep.portraits.genericAssigned ?? 0)} generic 3D heads`),
      kpi('Duration', fmtDuration(rep.durationMs), `${fmtInt(out.blobEntries)} visual blobs · ${fmtInt(rep.depthChart.kept)} depth entries`));

    $('pane-tables').replaceChildren(...tablesPane(rep));
    $('pane-visuals').replaceChildren(...visualsPane(rep));
    $('pane-players').replaceChildren(...playersPane(rep));
    selectTab('tables', false);

    $('results').hidden = false;
    $('results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  function tablesPane(rep) {
    const t = rep.tables;
    const rows = rep.output.tables || {};
    const stripped = Object.entries(t.fieldsStripped || {}).filter(([, fs]) => fs.length > 0);
    const zero = Object.entries(t.fieldsZeroFilled || {});
    return [
      block('Emitted tables', t.emitted.length, h('div', { class: 'chips' }, t.emitted.map((n) => h('span', { class: 'chip' }, h('b', null, n), h('span', null, fmtInt(rows[n] ?? 0) + ' rows'))))),
      block(`Dropped from ${rep.source.game || 'source'}`, t.droppedFromSource.length, t.droppedFromSource.length
        ? h('div', { class: 'chips' }, t.droppedFromSource.map((n) => h('span', { class: 'chip drop' }, h('b', null, n), h('span', null, rep.source.tables[n] != null ? fmtInt(rep.source.tables[n]) + ' rows' : '')))) : empty('No tables were dropped.')),
      block('Stripped fields', stripped.length, stripped.length
        ? h('div', { class: 'field-list' }, stripped.map(([tn, fs]) => h('div', { class: 'field-item' }, h('span', { class: 'tname' }, tn), h('span', { class: 'fnames' }, fs.map((f) => h('code', null, f))))))
        : empty('No fields needed stripping.')),
      block('Restored from M26', t.fieldsRestoredFromBase.length, t.fieldsRestoredFromBase.length
        ? h('div', { class: 'chips' }, t.fieldsRestoredFromBase.map((f) => h('span', { class: 'chip restore' }, h('b', null, f)))) : empty('Nothing was restored from the base roster.')),
      zero.length ? block('Zero-filled fields', zero.length, h('p', { class: 'note' }, 'Fields that are never 0 in M26 but were 0 in the source, filled from the matched M26 player or the position average.'),
        table(['Field', 'Rows filled'], zero.map(([f, n]) => [f, fmtInt(n)]), { num: [1], mono: [0], compact: true })) : null,
    ];
  }

  function visualsPane(rep) {
    const v = rep.visuals;
    const slots = sortedEntries(v.slotsStripped);
    const keys = sortedEntries(v.keysStripped);
    const remaps = Object.entries(v.itanRemaps || {}).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
    const gen = Object.entries(v.genrRemaps || {}).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
    const fixes = sortedEntries(v.chviValuesFixed);
    return [
      block('Visual sources', null, h('div', { class: 'kv' },
        kvRow('Blobs kept from M26', v.blobsFromM26), kvRow(`Blobs built from sanitized ${rep.source.visualTable || 'source'}`, v.blobsFromM27), kvRow('Blobs synthesized', v.blobsSynthesized),
        kvRow('Loadouts dropped / added', `${fmtInt(v.loadoutsDropped)} / ${fmtInt(v.loadoutsAdded ?? 0)}`), kvRow('Required slots added to new players', v.requiredSlotsAdded),
        kvRow('Legacy gear slots renumbered', v.legacySlotsRemapped ?? 0),
        kvRow('Assets remapped / dropped', `${fmtInt(v.itanRemapped)} / ${fmtInt(v.itanDropped)}`))),
      block('Slots stripped', slots.length, slots.length
        ? h('div', { class: 'chips' }, slots.map(([n, c]) => h('span', { class: 'chip drop' }, h('b', null, n), h('span', null, fmtInt(c) + '×')))) : empty('No equipment slots were stripped.')),
      keys.length ? block('Keys stripped', keys.length, h('div', { class: 'chips' }, keys.map(([n, c]) => h('span', { class: 'chip drop' }, h('b', null, n), h('span', null, fmtInt(c) + '×'))))) : null,
      block('Source → M26 asset remaps', remaps.length, remaps.length
        ? table(['Source asset', '', 'M26 replacement', 'Count', 'Reason'],
          remaps.map(([from, r]) => [from, h('span', { class: 'arrow-cell' }, '→'), r.to ?? h('span', { class: 'muted' }, '(removed)'), fmtInt(r.count), r.reason]),
          { num: [3], mono: [0, 2], compact: true })
        : empty('No source-only assets needed remapping.')),
      block('Generic head remaps', gen.length, gen.length
        ? table(['Source head', '', 'M26 head', 'Count'], gen.map(([from, r]) => [from, h('span', { class: 'arrow-cell' }, '→'), r.to, fmtInt(r.count)]), { num: [3], mono: [0, 2], compact: true })
        : empty('No generic heads were remapped.')),
      block('Face & skin fixes', null, h('div', { class: 'two-col' },
        h('div', { class: 'kv' }, kvRow('Generic heads remapped', v.genrRemapped), kvRow('Head assignments (GNHD)', v.gnhdAssigned), kvRow('Names regenerated (ASNM)', v.asnmRegenerated),
          kvRow('ASNM not in base', v.asnmNotInBase), kvRow('Scan references cleared (ISCN)', v.iscnCleared)),
        fixes.length ? table(['CHVI value', 'Fixed'], fixes.map(([n, c]) => [n, fmtInt(c)]), { num: [1], mono: [0], compact: true }) : empty('No CHVI values needed fixing.'))),
    ];
  }

  const kvRow = (l, v) => h('div', null, h('span', null, l), h('span', null, typeof v === 'number' ? fmtInt(v) : v));

  const METHOD_LABELS = {
    'pgid+name': 'PGID + name', 'pgid+identity': 'PGID + identity', 'peps+birthdate': 'Player ID + birthdate',
    'name+birthdate': 'Name + birthdate', 'name+college': 'Name + college', 'name-unique': 'Unique name',
  };

  function playersPane(rep) {
    const p = rep.players;
    const methods = Object.entries(p.matchedBy || {}).sort((a, b) => b[1] - a[1]);
    const max = Math.max(1, ...methods.map((m) => m[1]));
    const coll = p.pgidCollisionExamples || [];
    return [
      block('Match method breakdown', fmtInt(p.matched) + ' matched', h('div', { class: 'bars' }, methods.map(([m, c]) =>
        h('div', { class: 'bar-row' }, h('span', { class: 'bl' }, METHOD_LABELS[m] || m), h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: `width:${(c / max) * 100}%` })), h('span', { class: 'bv' }, fmtInt(c)))))),
      block('Roster overview', null, h('div', { class: 'two-col' },
        h('div', { class: 'kv' }, kvRow(`${rep.source.game || 'Source'} players`, p.sourcePlayers), kvRow('Output players', p.outputPlayers), kvRow('Matched to M26', p.matched), kvRow('New players (rookies)', p.newPlayers)),
        h('div', { class: 'kv' }, kvRow('M26 players not in source', p.basePlayersNotInSource), kvRow('Duplicate PGIDs skipped', p.duplicatePgidsSkipped), kvRow('PGID collisions', p.pgidCollisions),
          kvRow(rep.draftPicks.fromBase ? 'Draft picks kept (from M26 base)' : 'Draft picks kept', rep.draftPicks.kept)))),
      block('PGID collisions', p.pgidCollisions, p.pgidCollisions
        ? [h('p', { class: 'note' }, 'EA re-used the same player ID for two different people. These were not matched by ID.'),
          table(['PGID', `${rep.source.game || 'Source'} player`, 'Madden 26 player'], coll.map((c) => [String(c.pgid), c.m27Name, c.m26Name]), { mono: [0], compact: true }),
          p.pgidCollisions > coll.length ? h('p', { class: 'note' }, `Showing ${coll.length} of ${fmtInt(p.pgidCollisions)}.`) : null]
        : empty('No PGID collisions — every shared ID belongs to the same person.')),
      block('New players (sample)', p.newPlayers, p.newPlayerExamples.length
        ? [h('ul', { class: 'name-list' }, p.newPlayerExamples.map((n) => h('li', null, n))),
          p.newPlayers > p.newPlayerExamples.length ? h('p', { class: 'note', style: 'margin-top:10px' }, `Showing ${p.newPlayerExamples.length} of ${fmtInt(p.newPlayers)}.`) : null]
        : empty('No brand-new players.')),
    ];
  }

  // ───────────────────────── tabs ─────────────────────────
  const TABS = ['tables', 'visuals', 'players'];
  function selectTab(name, focus) {
    for (const t of TABS) {
      const on = t === name;
      const tab = $('tab-' + t);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      $('pane-' + t).hidden = !on;
      if (on && focus) tab.focus();
    }
  }
  function wireTabs() {
    for (const t of TABS) {
      $('tab-' + t).addEventListener('click', () => selectTab(t, false));
      $('tab-' + t).addEventListener('keydown', (e) => {
        const i = TABS.indexOf(t);
        if (e.key === 'ArrowRight') { e.preventDefault(); selectTab(TABS[(i + 1) % 3], true); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); selectTab(TABS[(i + 2) % 3], true); }
        else if (e.key === 'Home') { e.preventDefault(); selectTab(TABS[0], true); }
        else if (e.key === 'End') { e.preventDefault(); selectTab(TABS[2], true); }
      });
    }
  }

  // ───────────────────────── init ─────────────────────────
  function downloadReport() {
    if (!state.result) return;
    const blob = new Blob([JSON.stringify(state.result.report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: state.result.filename.replace(/-M26$/, '') + '-M26-report.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  wireSlot('m27');
  wireSlot('m26');
  wireTabs();
  $('convertBtn').addEventListener('click', convert);
  $('jsonBtn').addEventListener('click', downloadReport);
  $('errorClose').addEventListener('click', hideError);
  const updateNamePreview = () => {
    const raw = $('rosterName').value.trim();
    $('nameCount').textContent = `${$('rosterName').value.length} / 27`;
    const clean = (s) => s.replace(/^ROSTER-/i, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
    const src = state.m27.file?.name || '';
    const preview = raw
      ? `ROSTER-${clean(raw) || 'Converted'}`
      : src
        ? `ROSTER-${clean(src) || 'Converted'}_M26`
        : 'ROSTER-<name>';
    $('namePreview').textContent = `Saves as ${preview} (shown in Madden 26 as "${preview.replace(/^ROSTER-/, '')}")`;
  };
  $('rosterName').addEventListener('input', updateNamePreview);

  // ═════════════════════════ Draft Class Converter ═════════════════════════
  const dstate = { file: null, info: null, verdict: null, loading: false, token: 0, converting: false, result: null };
  const M26_JSON_LIMIT = 4095;

  const fmtAdj = (n) => (n === 0 ? '0 (Keep as-is)' : `${n > 0 ? '+' : ''}${n} pts`);
  const DRAFT_SOURCES = ['Madden 24', 'Madden 25', 'Madden 27'];
  /** "Madden 25" -> "M25" */
  const shortGame = (g) => (g ? String(g).replace(/^Madden /, 'M') : 'Source');

  function judgeDraft(data) {
    if (!data) return { level: 'error', message: 'No inspection result was returned.' };
    if (data.game === 'Madden 26') {
      return { level: 'error', message: `This is already a Madden 26 draft class (dcVer ${data.dcVer}) — there is nothing to convert. Drop a Madden 24, 25, or 27 draft class instead.` };
    }
    if (!DRAFT_SOURCES.includes(data.game)) return { level: 'error', message: `This looks like ${data.game || 'an unknown game'}. This tool needs a Madden 24, 25, or 27 draft class.` };
    if (data.sizeValid === false) return { level: 'warn', message: `The file size (${fmtBytes(data.fileSize)}) is not the expected ${fmtBytes(data.expectedFileSize)}. It may be damaged or edited — conversion can still be attempted.` };
    return { level: 'ok' };
  }

  function renderDraftSlot() {
    const s = dstate;
    const body = $('body-draft');
    const zone = $('zone-draft');
    zone.classList.toggle('loaded', !!s.file);
    zone.classList.toggle('is-ok', s.verdict?.level === 'ok');
    zone.classList.toggle('is-warn', s.verdict?.level === 'warn');
    zone.classList.toggle('is-error', s.verdict?.level === 'error');

    const kids = [h('div', null,
      h('div', { class: 'dz-head' }, h('span', { class: 'dz-tag draft' }, 'M24 / M25 / M27'), h('h3', { class: 'dz-title' }, 'Draft Class')),
      h('p', { class: 'dz-sub', id: 'hint-draft' }, 'The CAREERDRAFT-* file exported from Madden 24, 25, or 27 (dcVer 4 / 7).'))];

    if (!s.file) {
      kids.push(h('div', { class: 'dz-empty' }, h('div', { class: 'dz-icon' }, icon('upload', 26)),
        h('div', { class: 'dz-cta' }, 'Drop draft class file here or ', h('u', null, 'browse')),
        h('div', { class: 'muted' }, 'Any file name — the contents are what count.')));
    } else if (s.loading) {
      kids.push(fileRow(s.file), h('div', { class: 'dz-loading' }, h('span', { class: 'spinner dark' }), 'Inspecting draft class…'));
    } else {
      kids.push(fileRow(s.file));
      const d = s.info;
      const v = s.verdict;
      if (v.level === 'error') {
        kids.push(h('div', { class: 'alert alert-error', role: 'alert' }, icon('x', 18), h('div', null, h('strong', null, 'Cannot use this file. '), v.message)));
      } else {
        if (v.level === 'warn') kids.push(h('div', { class: 'alert alert-warn', role: 'alert' }, icon('warn', 18), h('div', null, h('strong', null, 'Warning. '), v.message)));
        kids.push(h('div', { class: 'badges' },
          h('span', { class: 'badge badge-info' }, d.game),
          h('span', { class: 'badge badge-info' }, `dcVer ${d.dcVer}`),
          h('span', { class: 'badge badge-ok' }, icon('check', 13), 'Valid draft class')));
        kids.push(h('p', { class: 'rname' }, 'Internal name: ', h('b', null, d.rosterName || '(unnamed)')));
        kids.push(h('div', { class: 'stat-row cols-5' },
          stat(fmtInt(d.prospects), 'prospects'),
          stat(fmtInt(d.cyberfaces), 'cyber faces'),
          stat(Number.isFinite(d.avgOverall) ? d.avgOverall.toFixed(1) : '—', 'avg OVR'),
          stat(fmtInt(d.maxJsonBytes), 'max visuals bytes'),
          stat(fmtBytes(d.fileSize), 'file size')));
      }
    }
    if (s.file && !s.loading) kids.push(h('div', { class: 'dz-change' }, 'Click or drop another file to ', h('u', null, 'replace'), ' it.'));
    body.replaceChildren(...kids);
  }

  const dCanConvert = () => !!dstate.file && !dstate.loading && !!dstate.verdict && dstate.verdict.level !== 'error';

  function refreshDraft() {
    $('d-convertBtn').disabled = !dCanConvert() || dstate.converting;
    const hint = $('d-convertHint');
    if (dstate.converting) hint.textContent = 'Converting — this usually takes a second or two…';
    else if (dCanConvert()) hint.textContent = 'Ready. Your original file is never modified.';
    else if (dstate.loading) hint.textContent = 'Inspecting file…';
    else if (dstate.verdict?.level === 'error') hint.textContent = 'Fix the red error above to continue.';
    else hint.textContent = 'Load a valid Madden 24, 25, or 27 draft class to continue.';
    const ph = dstate.info && dstate.verdict?.level !== 'error' && dstate.info.rosterName;
    $('d-name').placeholder = ph ? `e.g. ${ph.replace(/[^A-Za-z0-9_]+/g, '_')} (leave blank to use source name)` : 'e.g. MyDraftClass (leave blank to use source name)';
    updateDraftNamePreview();
  }

  async function loadDraftFile(file) {
    if (!file) return;
    const token = ++dstate.token;
    Object.assign(dstate, { file, info: null, verdict: null, loading: true });
    clearDraftResult();
    hideDraftError();
    renderDraftSlot();
    refreshDraft();
    try {
      const fd = new FormData();
      fd.append('draft', file, file.name);
      const r = await fetch('/api/draft/inspect', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (token !== dstate.token) return;
      if (!r.ok) {
        const msg = j.error || `Server returned ${r.status}`;
        dstate.verdict = { level: 'error', message: r.status === 422 ? `This is not a valid Madden draft class (CAREERDRAFT) file. ${msg}` : `Could not inspect file: ${msg}` };
      } else {
        dstate.info = j;
        dstate.verdict = judgeDraft(j);
      }
    } catch (e) {
      if (token !== dstate.token) return;
      dstate.info = null;
      dstate.verdict = { level: 'error', message: `Could not inspect file: ${e.message}` };
    }
    dstate.loading = false;
    renderDraftSlot();
    refreshDraft();
  }

  function wireDraftSlot() {
    const zone = $('zone-draft');
    const input = $('file-draft');
    input.addEventListener('change', () => {
      const f = input.files && input.files[0];
      input.value = '';
      loadDraftFile(f);
    });
    let depth = 0;
    zone.addEventListener('dragenter', (e) => { e.preventDefault(); depth++; zone.classList.add('dragover'); });
    zone.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
    zone.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; zone.classList.remove('dragover'); } });
    zone.addEventListener('drop', (e) => {
      e.preventDefault();
      depth = 0;
      zone.classList.remove('dragover');
      loadDraftFile(e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]);
    });
    renderDraftSlot();
  }

  // options
  const draftClean = (s) => s.split(/[\\/]/).pop().replace(/^CAREERDRAFT-/i, '').replace(/[^A-Za-z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  function updateDraftNamePreview() {
    const raw = $('d-name').value.trim();
    $('d-nameCount').textContent = `${$('d-name').value.length} / 27`;
    const src = dstate.file?.name || '';
    let shown;
    if (raw && draftClean(raw)) shown = draftClean(raw);
    else if (src) shown = `${draftClean(src) || 'Converted'}_M26`;
    else shown = null;
    $('d-namePreview').textContent = shown
      ? `Saves as CAREERDRAFT-${shown} — shown in Madden 26 as "${shown}"`
      : 'Saves as CAREERDRAFT-<name> — shown in Madden 26 as "<name>"';
  }

  const getAdj = () => Number($('d-adj').value) || 0;
  function syncAdjUi() {
    const n = getAdj();
    const out = $('d-adjOut');
    out.textContent = fmtAdj(n);
    out.classList.toggle('neutral', n === 0);
    $('d-adj').setAttribute('aria-valuetext', fmtAdj(n));
    for (const b of document.querySelectorAll('.pickpill')) b.setAttribute('aria-pressed', Number(b.dataset.adj) === n ? 'true' : 'false');
    const phys = $('d-phys');
    phys.disabled = n === 0;
    if (n === 0) phys.checked = false;
    $('d-physCard').classList.toggle('is-disabled', n === 0);
    $('d-physDesc').textContent = n === 0
      ? 'Off by default. Leaving this off keeps Speed, Acceleration, Agility, Strength, Jumping, Injury, Stamina, and Toughness untouched. (Available once an adjustment is set.)'
      : 'Off by default. Leaving this off keeps Speed, Acceleration, Agility, Strength, Jumping, Injury, Stamina, and Toughness untouched. Tick it to shift those too.';
  }

  function showDraftError(msg) {
    $('d-errorText').textContent = msg;
    $('d-errorBanner').hidden = false;
    $('d-errorBanner').scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
  const hideDraftError = () => { $('d-errorBanner').hidden = true; };

  async function convertDraft() {
    if (!dCanConvert() || dstate.converting) return;
    dstate.converting = true;
    hideDraftError();
    clearDraftResult();
    const btn = $('d-convertBtn');
    btn.classList.add('is-busy');
    $('d-convertLabel').textContent = 'Converting…';
    $('d-convertStatus').textContent = 'Rebuilding prospects, heads, equipment and ratings for Madden 26…';
    refreshDraft();
    try {
      const fd = new FormData();
      fd.append('draft', dstate.file, dstate.file.name);
      const adj = getAdj();
      fd.append('ratingAdjustment', String(adj));
      fd.append('adjustPhysicals', adj !== 0 && $('d-phys').checked ? 'true' : 'false');
      const name = $('d-name').value.trim();
      if (name) fd.append('draftName', name);
      const r = await fetch('/api/draft/convert', { method: 'POST', body: fd });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(j.error || `Server returned ${r.status}`);
      dstate.result = j;
      renderDraftResult(j);
    } catch (e) {
      showDraftError(e.message || String(e));
    } finally {
      dstate.converting = false;
      btn.classList.remove('is-busy');
      $('d-convertLabel').textContent = 'Convert Draft Class to Madden 26';
      $('d-convertStatus').textContent = '';
      refreshDraft();
    }
  }

  function clearDraftResult() {
    dstate.result = null;
    $('d-results').hidden = true;
  }

  const TRUNC_RE = /^Prospect (\d+) \((.*)\): truncated (.*) to fit Madden 26$/;
  const plural = (n, one, many) => `${fmtInt(n)} ${n === 1 ? one : many}`;

  function draftNotes(rep) {
    const pr = rep.prospects;
    const v = rep.visuals;
    const notes = [];
    const game = rep.source.game || 'source';
    const fromPortrait = pr.headsFromPortrait || 0;
    const guessed = pr.headsGuessed || 0;
    const swapped = Math.max(0, pr.headsRemapped - fromPortrait - guessed);
    if (pr.cyberfacesStripped) notes.push(`${plural(pr.cyberfacesStripped, 'prospect had', 'prospects had')} a ${game} cyber face (face scan). Madden 26 can't load those, so each one was given a valid generic 3D head${pr.portraitsAssigned ? ` and a matching portrait (${fmtInt(pr.portraitsAssigned)} portraits assigned)` : ''}.`);
    if (swapped) notes.push(`${plural(swapped, 'generic head was', 'generic heads were')} swapped for the closest head that exists in Madden 26.`);
    if (fromPortrait) notes.push(`${plural(fromPortrait, 'prospect had', 'prospects had')} no head stored in the file, so the head (and skin tone) was taken from the prospect's generic portrait.`);
    if (guessed) notes.push(`${plural(guessed, 'prospect had', 'prospects had')} no head and an unrecognised portrait, so a generic Madden 26 head was assigned.`);
    if (v.emptyVisualsBuilt) notes.push(`${plural(v.emptyVisualsBuilt, 'prospect had', 'prospects had')} empty visuals, so standard Madden 26 gear for their position was added.`);
    const renamed = sum(v.slotsRenamed || {});
    if (renamed) notes.push(`${fmtInt(renamed)} ${game} gear slot(s) were renamed to their Madden 26 names.`);
    if (pr.bodyTypesDerived) notes.push(`${game} draft classes have no body type, so ${plural(pr.bodyTypesDerived, 'body type was', 'body types were')} set from position and weight.`);
    if (pr.heightsFixed) notes.push(`${plural(pr.heightsFixed, 'prospect had', 'prospects had')} an impossible height in the source file (e.g. 0 in.), so a typical height for the position was used.`);
    if (pr.commentaryIdsCleared) notes.push(`${plural(pr.commentaryIdsCleared, 'prospect', 'prospects')} with no commentary name were given Madden 26's "none" value.`);
    if (pr.legacyDataDropped) notes.push(`${game}-only trait data was dropped for ${plural(pr.legacyDataDropped, 'prospect', 'prospects')} (Madden 26 draft classes don't store traits).`);
    if (v.assetsRemapped || v.assetsDropped) notes.push(`${fmtInt(v.assetsRemapped)} ${game}-only equipment item(s) were replaced with the closest Madden 26 equivalent and ${fmtInt(v.assetsDropped)} had no equivalent and were removed.`);
    const slots = sum(v.slotsStripped);
    if (slots) notes.push(`${fmtInt(slots)} gear slot(s) that don't exist in Madden 26 were removed.`);
    if (v.elementsTrimmedForSize) notes.push(`${fmtInt(v.elementsTrimmedForSize)} cosmetic element(s) were trimmed so prospect visuals fit Madden 26's size limit.`);
    if (pr.namesTruncated) notes.push(`${plural(pr.namesTruncated, 'prospect name or hometown was', 'prospect names or hometowns were')} shortened to fit Madden 26's text limits.`);
    if (pr.bodyTypesRemapped) notes.push(`${plural(pr.bodyTypesRemapped, 'prospect body type was', 'prospect body types were')} changed to a type Madden 26 supports.`);
    if (pr.m27ExtraBytesDropped) notes.push(`Madden 27-only persona/face-DNA data was dropped for ${plural(pr.m27ExtraBytesDropped, 'prospect', 'prospects')} (Madden 26 has no place to store it).`);
    const rt = rep.ratings;
    if (rt.clampedLow || rt.clampedHigh) notes.push(`The rating adjustment was stopped at Madden's limits (12–99) for ${fmtInt(rt.clampedLow + rt.clampedHigh)} value(s) so nothing goes out of range.`);
    return notes;
  }

  function renderDraftResult(res) {
    const rep = res.report;
    const out = rep.output;
    const pr = rep.prospects;
    const v = rep.visuals;
    const rt = rep.ratings;
    const shown = res.filename.replace(/^CAREERDRAFT-/i, '');

    $('d-resultsSub').textContent = `${fmtInt(pr.converted)} prospects written to "${shown}" in ${fmtDuration(rep.durationMs)}.`;
    $('d-outName').textContent = res.filename;
    $('d-outSize').textContent = fmtBytes(res.size);
    const ver = $('d-outVer');
    ver.className = 'badge badge-ok';
    ver.replaceChildren(icon('shield', 13), `dcVer ${out.dcVer} · ${out.game}`);
    const dl = $('d-downloadBtn');
    dl.href = res.downloadUrl;
    dl.setAttribute('download', res.filename);

    // notes + warnings (truncation warnings are itemised in the Prospects tab instead)
    const notes = draftNotes(rep);
    const otherWarnings = (rep.warnings || []).filter((w) => !TRUNC_RE.test(w));
    const total = notes.length + otherWarnings.length;
    $('d-warnBanner').hidden = total === 0;
    $('d-warnTitle').textContent = `${total} automatic adjustment${total === 1 ? '' : 's'} made (safe to load in Madden 26)`;
    const shownWarn = otherWarnings.slice(0, 12);
    $('d-warnList').replaceChildren(...notes.map((n) => h('li', null, n)), ...shownWarn.map((w) => h('li', null, w)),
      ...(otherWarnings.length > shownWarn.length ? [h('li', null, `…and ${fmtInt(otherWarnings.length - shownWarn.length)} more.`)] : []));

    // KPIs
    const adjusted = rt.adjustment !== 0;
    $('d-kpiGrid').replaceChildren(
      kpi('Prospects converted', fmtInt(pr.converted), `from ${fmtInt(rep.source.prospects)} in the ${shortGame(rep.source.game)} file`),
      kpi('Cyber faces replaced', fmtInt(pr.cyberfacesStripped), `${fmtInt(pr.portraitsAssigned)} matching 3D generic portraits`),
      kpi('Generic heads remapped', fmtInt(pr.headsRemapped), `${fmtInt(pr.headsKept)} kept as-is`),
      kpi('Equipment remapped / dropped', h('span', null, fmtInt(v.assetsRemapped), h('small', null, ' / '), fmtInt(v.assetsDropped)), `${fmtInt(sum(v.slotsStripped))} gear slots stripped`),
      adjusted
        ? kpi('Ratings adjusted', h('span', null, rt.avgOverallBefore.toFixed(1), h('span', { class: 'arrowc' }, '→'), rt.avgOverallAfter.toFixed(1)),
          `avg OVR · ${fmtAdj(rt.adjustment)} · ${fmtInt(rt.valuesChanged)} values${rt.adjustPhysicals ? ' · incl. physicals' : ''}`)
        : kpi('Ratings adjusted', 'None', `kept as-is · avg OVR ${rt.avgOverallAfter.toFixed(1)}`),
      kpi('Duration', fmtDuration(rep.durationMs), `${fmtBytes(res.size)} · avg visuals ${fmtInt(Math.round(v.avgJsonBytes))} bytes`));

    $('d-pane-equip').replaceChildren(...draftEquipPane(rep));
    $('d-pane-prospects').replaceChildren(...draftProspectsPane(rep));
    selectDraftTab('equip', false);

    $('d-results').hidden = false;
    $('d-results').scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  const byCount = (o) => Object.entries(o || {}).sort((a, b) => b[1].count - a[1].count || a[0].localeCompare(b[0]));
  const chipList = (entries, cls) => h('div', { class: 'chips' }, entries.map(([n, c]) => h('span', { class: 'chip ' + cls }, h('b', null, n), h('span', null, fmtInt(c) + '×'))));

  function draftEquipPane(rep) {
    const v = rep.visuals;
    const slots = sortedEntries(v.slotsStripped);
    const loadouts = sortedEntries(v.loadoutsDropped);
    const keys = sortedEntries(v.keysStripped);
    const remaps = byCount(v.assetRemaps);
    const heads = byCount(rep.prospects.headRemaps);
    const src = shortGame(rep.source.game);
    const renamed = sortedEntries(v.slotsRenamed);
    return [
      block('Gear slots stripped', slots.length, slots.length ? chipList(slots, 'drop') : empty('No gear slots needed stripping.')),
      loadouts.length ? block('Loadouts dropped', loadouts.length, chipList(loadouts, 'drop')) : null,
      keys.length ? block('Visual keys stripped', keys.length, chipList(keys, 'drop')) : null,
      renamed.length ? block(`${src} → M26 gear slots renamed`, renamed.length, chipList(renamed, 'restore')) : null,
      block(`${src} → M26 asset remaps`, remaps.length, remaps.length
        ? table([`${src} asset`, '', 'M26 replacement', 'Count', 'Reason'],
          remaps.map(([from, r]) => [from, h('span', { class: 'arrow-cell' }, '→'), r.to ?? h('span', { class: 'muted' }, '(removed)'), fmtInt(r.count), r.reason]),
          { num: [3], mono: [0, 2], compact: true })
        : empty(`No ${src}-only equipment needed remapping.`)),
      block('Generic head remaps', heads.length, heads.length
        ? table([`${src} head`, '', 'M26 head', 'Count'], heads.map(([from, r]) => [from, h('span', { class: 'arrow-cell' }, '→'), r.to, fmtInt(r.count)]), { num: [3], mono: [0, 2], compact: true })
        : empty('No generic heads needed remapping — every head already exists in Madden 26.')),
      block('Visuals size check', null, h('div', { class: 'kv' },
        kvRow('Largest prospect visuals', `${fmtInt(v.maxJsonBytes)} / ${fmtInt(M26_JSON_LIMIT)} bytes`),
        kvRow('Average prospect visuals', `${fmtInt(Math.round(v.avgJsonBytes))} bytes`),
        kvRow('Elements trimmed to fit', v.elementsTrimmedForSize),
        kvRow('Assets remapped / dropped', `${fmtInt(v.assetsRemapped)} / ${fmtInt(v.assetsDropped)}`))),
    ];
  }

  function draftProspectsPane(rep) {
    const pr = rep.prospects;
    const rt = rep.ratings;
    const info = dstate.info;
    const truncated = (rep.warnings || []).map((w) => TRUNC_RE.exec(w)).filter(Boolean).map((m) => [m[1], m[2], m[3]]);
    const maxRows = 50;
    const positions = sortedEntries(info && info.positions);
    const sample = (info && info.sample) || [];
    return [
      block('Cyber faces & heads', null, h('div', { class: 'two-col' },
        h('div', { class: 'kv' }, kvRow('Prospects converted', pr.converted), kvRow('Cyber faces replaced', pr.cyberfacesStripped), kvRow('Generic heads kept', pr.headsKept), kvRow('Generic heads remapped', pr.headsRemapped)),
        h('div', { class: 'kv' }, kvRow('3D portraits assigned', pr.portraitsAssigned), kvRow('Portraits changed', pr.portraitsChanged), kvRow('Body types remapped / derived', `${fmtInt(pr.bodyTypesRemapped)} / ${fmtInt(pr.bodyTypesDerived || 0)}`), kvRow(`${shortGame(rep.source.game)}-only data dropped (prospects)`, pr.m27ExtraBytesDropped + (pr.legacyDataDropped || 0))))),
      block('Ratings summary', null, h('div', { class: 'two-col' },
        h('div', { class: 'kv' }, kvRow('Adjustment', fmtAdj(rt.adjustment)), kvRow('Physicals adjusted', rt.adjustment === 0 ? 'n/a' : rt.adjustPhysicals ? 'Yes' : 'No (untouched)'), kvRow('Values changed', rt.valuesChanged)),
        h('div', { class: 'kv' }, kvRow('Avg OVR before', rt.avgOverallBefore.toFixed(1)), kvRow('Avg OVR after', rt.avgOverallAfter.toFixed(1)), kvRow('Stopped at limits (low / high)', `${fmtInt(rt.clampedLow)} / ${fmtInt(rt.clampedHigh)}`)))),
      block('Shortened to fit Madden 26', pr.namesTruncated, truncated.length
        ? [table(['#', 'Prospect', 'Shortened'], truncated.slice(0, maxRows).map(([i, n, f]) => [i, n, f]), { mono: [0], compact: true }),
          truncated.length > maxRows ? h('p', { class: 'note', style: 'margin-top:10px' }, `Showing ${maxRows} of ${fmtInt(truncated.length)}.`) : null]
        : empty('No names or hometowns needed shortening.')),
      info && sample.length ? block('Top prospects in the source class', sample.length,
        table(['Prospect', 'Pos', 'OVR', 'Round'], sample.map((s) => [s.name, s.position, fmtInt(s.overall), s.round >= 1 && s.round <= 7 ? String(s.round) : 'UDFA']), { num: [2, 3], compact: true })) : null,
      info && positions.length ? block('Positions in the class', positions.length, h('div', { class: 'chips pos-chips' }, positions.map(([n, c]) => h('span', { class: 'chip' }, h('b', null, n), h('span', null, fmtInt(c)))))) : null,
      h('p', { class: 'note' }, 'Cyber-face replacements are summarised by count — a prospect-by-prospect face list is not part of the conversion report.'),
    ];
  }

  // detail tabs
  const DTABS = ['equip', 'prospects'];
  function selectDraftTab(name, focus) {
    for (const t of DTABS) {
      const on = t === name;
      const tab = $('d-tab-' + t);
      tab.setAttribute('aria-selected', on ? 'true' : 'false');
      tab.tabIndex = on ? 0 : -1;
      $('d-pane-' + t).hidden = !on;
      if (on && focus) tab.focus();
    }
  }
  function wireDraftTabs() {
    for (const t of DTABS) {
      $('d-tab-' + t).addEventListener('click', () => selectDraftTab(t, false));
      $('d-tab-' + t).addEventListener('keydown', (e) => {
        const i = DTABS.indexOf(t);
        if (e.key === 'ArrowRight') { e.preventDefault(); selectDraftTab(DTABS[(i + 1) % 2], true); }
        else if (e.key === 'ArrowLeft') { e.preventDefault(); selectDraftTab(DTABS[(i + 1) % 2], true); }
        else if (e.key === 'Home') { e.preventDefault(); selectDraftTab(DTABS[0], true); }
        else if (e.key === 'End') { e.preventDefault(); selectDraftTab(DTABS[1], true); }
      });
    }
  }

  function downloadDraftReport() {
    if (!dstate.result) return;
    const blob = new Blob([JSON.stringify(dstate.result.report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = h('a', { href: url, download: dstate.result.filename + '-report.json' });
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }

  // ───────────────────────── mode switcher ─────────────────────────
  const MODES = ['roster', 'draft'];
  const MODE_META = {
    roster: { title: 'Roster Converter', sub: 'Convert a Madden 24, 25, or 27 roster to Madden 26 (PC) using your M26 roster as the base.' },
    draft: { title: 'Draft Class Converter', sub: 'Convert a Madden 24, 25, or 27 CAREERDRAFT-* draft class to Madden 26. No M26 base file needed.' },
  };
  function setMode(mode, focus) {
    if (!MODES.includes(mode)) mode = 'roster';
    for (const m of MODES) {
      const on = m === mode;
      const btn = $('mode-' + m);
      btn.setAttribute('aria-selected', on ? 'true' : 'false');
      btn.tabIndex = on ? 0 : -1;
      $('view-' + m).hidden = !on;
      if (on && focus) btn.focus();
    }
    $('toolTitle').textContent = MODE_META[mode].title;
    $('toolSub').textContent = MODE_META[mode].sub;
    document.title = `${MODE_META[mode].title} · M24–27 → M26 Madden Converter`;
    $('workspace').scrollTop = 0;
    try { history.replaceState(null, '', mode === 'draft' ? '#draft' : location.pathname + location.search); } catch { /* ignore */ }
  }
  function wireModes() {
    for (const m of MODES) {
      $('mode-' + m).addEventListener('click', () => setMode(m, false));
      $('mode-' + m).addEventListener('keydown', (e) => {
        if (['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp'].includes(e.key)) { e.preventDefault(); setMode(MODES[(MODES.indexOf(m) + 1) % 2], true); }
      });
    }
    setMode(location.hash === '#draft' ? 'draft' : 'roster', false);
  }

  wireDraftSlot();
  wireDraftTabs();
  wireModes();
  $('d-convertBtn').addEventListener('click', convertDraft);
  $('d-jsonBtn').addEventListener('click', downloadDraftReport);
  $('d-errorClose').addEventListener('click', hideDraftError);
  $('d-name').addEventListener('input', updateDraftNamePreview);
  $('d-adj').addEventListener('input', syncAdjUi);
  for (const b of document.querySelectorAll('.pickpill')) b.addEventListener('click', () => { $('d-adj').value = b.dataset.adj; syncAdjUi(); });
  syncAdjUi();
  refreshDraft();

  refresh();
  checkHealth();
})();
