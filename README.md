# Madden 27 → Madden 26 Roster Converter

Convert any **Madden NFL 27** PC roster file into a valid, ready-to-load **Madden NFL 26** PC roster file — **no Frosty mods, no going offline**, just a clean save-file conversion with a local drag-and-drop GUI and CLI.

## Features
- **Local Drag-and-Drop Web GUI** (`Start-Converter.bat`) — zero external runtime dependencies, works 100% offline.
- **Exact Binary Compatibility** — lossless `TDB2` reader/writer + `FBCHUNKS` container with verified CRC-32/BZIP2 checksums (exact 6,291,530-byte M26 output).
- **Schema Whitelist & Blacklist** — automatically strips M27-only tables (`PRSN` Persona Engine, `PLCT`, and `INJY` by default) and M27-only fields (`PLAY.PLCE`, `TEAM.TPST`), while restoring M26 legacy traits (`TR*`) and visual fields (`PGHE`, `PSKI`, `PSTY`).
- **Contract Migration (`PLCT` → `PLAY`)** — maps M27's separate `PLCT` contract table back into M26's inline `PLAY` salary/bonus fields, recalculates cap hits, and clamps 8-year deals to M26's 7-year limit.
- **Safe Player Matching** — matches players across `PGID`, name, birthdate, and college to handle EA's reused `PGID` collisions and name updates.
- **Equipment & Face Sanitization** — preserves existing players' M26 face scans/outfits (or optionally applies sanitized M27 gear), strips M27-only equipment slots (balaclavas, turtlenecks, gold shield, pants style, etc.), and remaps M27-only gear assets to the closest valid M26 equivalents.
- **Generic 3D Head Portraits** — assigns matching M26 3D generic face portraits to new players/rookies without M26 photos instead of black silhouettes.

## Quick Start (Windows GUI)
Requires **Node.js 22.18+** (tested on Node 24).

1. Double-click **`Start-Converter.bat`** (first run installs TypeScript and builds automatically, then opens `http://localhost:3456`).
2. Drop your **Madden 27 roster file** on the left and a **Madden 26 base roster file** (from `Documents\Madden NFL 26\saves\`) on the right.
3. Click **Convert to Madden 26** → **Download Converted Roster**.
4. Copy the downloaded `ROSTER-*` file into `Documents\Madden NFL 26\saves\` and load it in Madden 26.

## CLI & Development
```bash
npm install
npm run build
npm test
npm run cli -- --m27 <ROSTER-M27> --m26 <ROSTER-M26> --out <ROSTER-OUT> [--visual-mode keep-m26|m27-equipment-m26-face] [--include-injuries] [--report report.json]
npm run cli -- --draft <CAREERDRAFT-M27> [--out <CAREERDRAFT-OUT>] [--rating-adjust -5] [--adjust-physicals] [--name E2M2027]
npm run cli -- --inspect <ROSTER-* | CAREERDRAFT-*>
npm start          # starts local GUI server on http://localhost:3456
```

## Draft Classes (`CAREERDRAFT-*`)
Converts a Madden 27 draft class to Madden 26 from **one file** - no Madden 26 base file needed (a built-in M26 catalog lives in `src/draft/m26Catalog.ts`, regenerated with `node scripts/build-draft-catalog.ts <CAREERDRAFT-M26> <ROSTER-M26>`).

- Container: uncompressed FBCHUNKS, 70-byte header (`0x16` save timestamp as 6 x u16, `0x22` 28-byte build string, `0x3E` dcVer 5 = M26 / 7 = M27, `0x42` prospect count), 455 fixed slots, zero padded, **no checksum**. M26 = 1,954,750 bytes (4,096-byte JSON + 200-byte struct), M27 = 2,673,650 bytes (5,632 + 244).
- Struct: M27 `firstName` is 21 bytes (M26: 17), so `lastName..ratings..bodyType` shift by +4; M27 removed `traitPredictability` + one unknown byte (handedness onward shifts by +2) and appended 42 bytes of persona data. The 59-byte rating block is identical in order in both games.
- Visuals: strips `skinTone`, `paletteMods`, `itemInstanceTag`, `transforms`, the `Head` (cyber face) loadout, duplicate loadouts and M27-only slots (tattoos, pants, shoe overrides, helmet flags, ...); remaps unknown assets to the closest M26 asset; replaces cyber faces with an M26 generic head of the same skin tone / hair / facial hair and writes its exact generic 3D portrait.
- Ratings: optional `ratingAdjustment` (-15..+10). Physical and durability ratings (speed, acceleration, agility, change of direction, strength, jumping, injury, stamina, toughness) only move with `adjustPhysicals`. Results are clamped to 12..99, and a rating already outside that range never moves further out.
- HTTP: `POST /api/draft/inspect` and `POST /api/draft/convert` (multipart field `draft`; options `draftName`, `ratingAdjustment`, `adjustPhysicals`), then `GET /api/download/:id`.

## Project Layout
- `src/tdb2/` — Lossless Blaze TDF / TDB2 reader & writer, tag codec, record helpers
- `src/fbchunks/` — FBCHUNKS container reader/writer and CRC-32/BZIP2 checksum
- `src/draft/` — Draft class format types, parser/writer, built-in M26 catalog, `convertDraftClass()`, `inspectDraftClass()`
- `src/converter/` — Schema & visual catalog extraction, player matcher, contract migrator, BLOB sanitizer, asset matcher, generic 3D head portrait lookup, `convertRoster()`, `inspectRoster()`
- `src/cli.ts`, `src/server.ts` — CLI and local HTTP API (`/api/inspect`, `/api/convert`, `/api/draft/inspect`, `/api/draft/convert`, `/api/download/:id`)
- `public/` — Zero-dependency offline drag-and-drop web GUI
- `tests/` — Automated `node:test` suite
