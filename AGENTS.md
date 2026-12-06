# AGENTS.md — Madden Converter Project Guide & Handoff

This document gives any future agent or chat everything needed to work cleanly in this repository, reuse our verified binary/UI foundations, and research or build new converters (such as a **Franchise `CAREER-*` Converter / Injector**).

---

## 1. Project Overview & Philosophy
- **Goal:** Convert Madden PC save files (**Madden 24, 25, and 27 → Madden 26**) purely at the **save-file level** — no Frosty mods, no patching game files, no going offline.
- **Stack:** Node.js 24 + TypeScript (ESM, `"type": "module"`), **zero runtime npm dependencies**, plain Node `http` server, offline static HTML/CSS/JS GUI, wrapped in **Electron** (`electron-builder` portable Windows `.exe`), tested with `node:test`.
- **GitHub Repo:** `https://github.com/AutomaticHockey/madden-27-to-26-roster-converter` (MIT licensed).

### Hard Rules (Always Follow)
1. **Never commit copyrighted EA or community save files or built binaries.** `.gitignore` blocks `ROSTER-*`, `CAREERDRAFT-*`, `CAREER-*`, `release/`, `dist/`, `node_modules/`, and `scratch/`. Always verify `git status` and `git ls-files` before committing.
2. **Never modify user sample files** outside `m27-to-m26-converter/` (treat all source rosters/drafts/franchises as read-only).
3. **Always run `npm run build` and `npm test`** before finishing any code change (currently **177 / 177 tests pass**).
4. **Always rebuild the `.exe`** (`npm run electron:build`) after UI or engine changes if the user expects the desktop app updated. Output goes to `release/Madden-27-to-26-Converter.exe`.
5. **User's preferred workflow:** For major implementation work, delegate heavy coding to **Claude Opus 5.5 (High)** (binary/engine/Electron) and **Claude Sonnet 5.5 (High)** (GUI/design), then audit their output and tests before reporting back.

---

## 2. Repository Layout & Reusable Modules
```
m27-to-m26-converter/
├── src/
│   ├── fbchunks/          # FBCHUNKS container read/write + verified CRC-32/BZIP2 checksum
│   ├── tdb2/              # Lossless Blaze TDF / TDB2 binary reader, writer, tag codec, record helpers
│   ├── converter/         # M24 / M25 / M27 -> M26 Roster converter engine
│   │   ├── convert.ts     # Main convertRoster() pipeline
│   │   ├── schema.ts      # Dynamic M26 schema & visual catalog extractor
│   │   ├── matcher.ts     # Safe player matcher (PGID + name/DOB/college collision handling)
│   │   ├── contracts.ts   # M27 PLCT -> M26 inline PLAY migration + M24/M25 inline validation
│   │   ├── blob.ts        # BLOB (M26/M27), PLEX (M25), CVPM (M24) visual extractors
│   │   ├── visuals.ts     # CHVI/LOUT/PINS sanitizer + M24/M25 LEGACY_SLOT_REMAP
│   │   ├── assetMatcher.ts# Token-based closest M26 equipment/gear matcher
│   │   ├── genericPortraits.ts # 193 exact M26 GENR -> PSXP 3D generic portrait mappings (zero silhouettes)
│   │   └── inspect.ts     # Roster inspection & version detection
│   ├── draft/             # M24 / M25 / M27 -> M26 Draft Class (CAREERDRAFT-*) converter engine
│   │   ├── parser.ts      # Verified M24/M25/M26/M27 binary struct & JSON parser/writer
│   │   ├── convert.ts     # Main convertDraftClass(), ratings scaler, QB qbStyle safeguard
│   │   ├── m26Catalog.ts  # Built-in M26 draft template, 31 slots, 807 assets, 193 heads
│   │   └── legacyPortraits.ts # 104 legacy M24/M25 portrait -> head hints
│   ├── cli.ts             # CLI (--source/--m27, --m26, --draft, --out, --rating-adjust, --inspect)
│   ├── server.ts          # Plain Node HTTP server + multipart parser + download store
│   └── index.ts           # Public library exports
├── public/                # Offline desktop GUI (index.html, styles.css, app.js)
├── electron/main.mjs      # Electron shell: ephemeral 127.0.0.1:0 server, dark window, smart Saves dialog
├── build/                 # Custom matte-black/green app icons (icon.ico, icon.png)
├── scripts/               # build-icon.mjs, build-draft-catalog.ts
├── tests/                 # 177 node:test tests across rosters, drafts, TDB2, FBCHUNKS, HTTP API
└── Start-Converter.bat    # Optional browser launcher for dev/non-exe use
```

### Commands
```bash
npm install
npm run typecheck          # tsc --noEmit
npm run build              # compiles src/ -> dist/
npm test                   # runs all 177 node:test tests
npm start                  # starts local server on http://localhost:3456
npm run electron:dev       # launches Electron desktop window in dev
npm run electron:build     # builds portable release/Madden-27-to-26-Converter.exe
```

---

## 3. Verified Binary Format Knowledge (Already Cracked)

### A. Rosters (`ROSTER-*`, M24–M27)
- **Container:** 74-byte `FBCHUNKS` header + zlib stream (level 9) + zero padding (`6,291,530` bytes for M25/M26/M27; `1,500,074` bytes for M24).
- **Checksum:** **CRC-32/BZIP2** (poly `0x04C11DB7`, non-reflected, init `0xFFFFFFFF`, xorout `0xFFFFFFFF`) of the **decompressed** TDB2 payload, stored as uint32 LE at header offset `0x1A`.
- **Database:** `TDB2` (EA Blaze TDF binary). M26 omits default-valued fields (`0`, `""`, `0.0`); always omit defaults when writing M26.
- **Madden save display naming:** Madden displays the save name from the filename **after the last hyphen (`-`)**. Always emit `ROSTER-<NameWithoutExtraHyphens>` (e.g., `ROSTER-JAEGER_M26`, never `ROSTER-JAEGER-M26` which displays as just `M26`!). Same rule applies to `CAREERDRAFT-<Name>` and `CAREER-<Name>`.
- **M26 Windows Saves Path:** `Documents\Madden NFL 26\saves\` (note: on OneDrive-synced Windows PCs this resolves via `app.getPath('documents')` to `OneDrive\Documents\Madden NFL 26\saves\`).
- **Portraits (`PSXP`):** `PSXP = 0` renders a black silhouette in M26. `src/converter/genericPortraits.ts` holds 193 exact M26 `genericHeadName -> PSXP` 3D generic face portrait IDs (0 overlap with real NFL player `PSXP`s) so new/classic players never show black silhouettes.
- **Visuals differences across years:**
  - M27/M26: `BLOB.BLBM` (`Map<PGID, gzipped [CHAN, CHVI]>`)
  - M25: `PLEX` (`Map<PGID, gzipped bare CHVI>`) + legacy slot IDs (`LEGACY_SLOT_REMAP`)
  - M24: `CVPM` (`Map<PGID, uncompressed CHVI struct>`) + legacy slot IDs (`LEGACY_SLOT_REMAP`)

### B. Draft Classes (`CAREERDRAFT-*`, M24–M27)
- **Container:** Uncompressed 70-byte `FBCHUNKS` header, **no checksum**, fixed 455-prospect capacity, zero-padded tail:
  - M24: `dcVer = 4`, `2,245,950` bytes (`4,600` JSON + `336` struct, 58 ratings)
  - M25: `dcVer = 4`, `1,966,580` bytes (`4,096` JSON + `226` struct, 58 ratings)
  - M26: `dcVer = 5`, `1,954,750` bytes (`4,096` JSON + `200` struct, 59 ratings — inserts `unkRating1 = 127` at index 22)
  - M27: `dcVer = 7`, `2,673,650` bytes (`5,632` JSON + `244` struct, 59 ratings + 42 trailing Persona bytes)
- **Quirks already solved:** Strip cyber faces (`assetName`), map M27 Freshman bodyType `4 -> 1`, replace QB `qbStyle === 0` with varied `1..13`, fix height-0 prospects, remap M25 slot names, recover M24 heads from portrait IDs.

---

## 4. UI / Design System Rules (Strict!)
The user explicitly dislikes "vibecoded" UIs (no bubbly rounded corners, no gradients, no neon, no drop shadows). Any new tab or feature in `public/` **must** follow the Linear / Vercel / Supabase Dark aesthetic already in `public/styles.css`:
- **Surfaces:** `--canvas: #0A0B0A`, `--surface-1: #111211`, `--surface-2: #171918`, `--surface-3: #1F2220`
- **Borders:** `1px solid #252826` (`--border`), `#353A37` (`--border-strong`)
- **Accent:** Muted forest/emerald green `--accent: #2D7A56` (hover `#358C63`, text `#5DB48A`), muted crimson `--danger: #B34747`, muted ochre `--warn: #B3883B`. **Zero neon.**
- **Geometry:** `border-radius: 2px` to `4px` MAX everywhere. **Zero `linear-gradient` / `radial-gradient`, zero `box-shadow`.**
- **Layout:** Fixed `220px` left sidebar (`TOOLS` nav) + `44px` top bar + dense flat panels with `11px` uppercase headers and monospace tabular numbers.
- **Security:** Render all dynamic strings as text nodes (`document.createTextNode`), never `innerHTML` with user or file data. Keep `electron/main.mjs` strict (`contextIsolation: true`, `nodeIntegration: false`, `sandbox: true`).

---

## 5. Research Brief for Next Chat: Franchise Converter (`CAREER-*`)

The user wants to start a new chat to **research first** whether a **Franchise Converter** (M27 / M25 / M24 → M26 offline `CAREER-*` save files, no mods / no going offline) is feasible before building anything.

### Recommended Research Plan (Before Writing Code)
1. **Ask the user for sample `CAREER-*` files:**
   - At least one clean **Madden 26** offline franchise save (`Documents\Madden NFL 26\saves\CAREER-*`)
   - At least one **Madden 27** (and/or M24/M25) offline franchise save (`CAREER-*`)
2. **Inspect the binary container & existing open-source ecosystem:**
   - Offline Franchise files (`CAREER-*`) are **NOT** simple TDB2 rosters — they are Frostbite **FTC / FRAN / TDB3** compressed databases (commonly parsed by `bep713/madden-franchise`, `madden-file-tools` `FranchiseFile`, and Frosty/MMC schema XMLs/JSONs).
   - Check whether `madden-franchise` (npm) or `madden-file-tools` already supports M26 and M27 `CAREER-*` schemas (check schema `.gz` / `.xml` / `.ftx` definitions and checksums).
3. **Evaluate Two Tiers of Feasibility (Be Honest with the User!):**
   - **Tier 1 — Full 1:1 `CAREER-*` Save Converter (M27 save → M26 save):**
     - Diff table counts, table schemas, row references (`bit-packed` pointers / `Table2` / `Table3` indices), coaching trees, scenarios, Persona Engine tables (new in M27), schedules, season stats, and offseason state.
     - Determine whether a full 1:1 conversion is viable without mid-season or offseason crashes — or if the schema drift across hundreds of linked tables makes it too brittle.
   - **Tier 2 — Targeted M26 Franchise Migration / Injector Tools (High Feasibility & High Value!):**
     - Start from a clean **M26 `CAREER-*` base save** and safely migrate/inject specific data from M27 (or external sources):
       - **Coaches** (the user specifically asked about coaches earlier — coaches live in `CAREER-*`, not `ROSTER-*`!)
       - **2026–27 Real NFL Schedule Injector** (Year 1 schedule swap)
       - **Mid-Franchise Ratings / Dev Traits / Contracts Sync** (like Jaeger's Ratings Transfer tool, for M26)
       - **Realistic Offseason Progression / Aging Engine**
       - **Team / Season Stats / Cap / Draft Pick Editor**
4. **Reuse Existing Assets:**
   - If building a Franchise tab, add it directly as a 3rd tool in the left sidebar of this same Electron app (`Roster Converter` | `Draft Class Converter` | `Franchise Tool`) using the exact same matte-black/muted-green theme, `genericPortraits.ts` (193 M26 generic portraits), `AssetMatcher`, and `electron/main.mjs` smart save dialog (just extend the `will-download` regex to `/^(ROSTER|CAREERDRAFT|CAREER)-/i`!).
