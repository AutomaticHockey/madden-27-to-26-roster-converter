// Renders build/icon.ico (256/48/32/16 PNG-in-ICO) from inline SVG using Electron's
// Chromium renderer, so text and curves are anti-aliased exactly like the app UI.
// Run with: npx electron scripts/build-icon.mjs
import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'build');

// Full mark (>= 48px): "27 › 26" on a matte-black tile with a 1px-style hairline border.
const fullSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="256" height="256">
  <rect x="6" y="6" width="244" height="244" rx="44" fill="#0A0B0A"/>
  <rect x="17" y="17" width="222" height="222" rx="34" fill="#111211" stroke="#252826" stroke-width="2"/>
  <text x="70" y="146" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="64" letter-spacing="-2" fill="#6E746F">27</text>
  <path d="M119 106 L136 128 L119 150" fill="none" stroke="#2D7A56" stroke-width="11" stroke-linecap="round" stroke-linejoin="round"/>
  <text x="187" y="146" text-anchor="middle" font-family="Segoe UI, Arial, sans-serif" font-weight="700" font-size="64" letter-spacing="-2" fill="#E9ECE9">26</text>
  <rect x="60" y="182" width="136" height="8" rx="4" fill="#2D7A56"/>
</svg>`;

// Small mark (<= 32px): text is unreadable at this size, so use a bold green double chevron.
const smallSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32" width="32" height="32">
  <rect x="0.5" y="0.5" width="31" height="31" rx="6" fill="#111211" stroke="#252826" stroke-width="1"/>
  <path d="M9 9 L15 16 L9 23" fill="none" stroke="#6E746F" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
  <path d="M17 9 L23 16 L17 23" fill="none" stroke="#2D7A56" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>
</svg>`;

const sizes = [
  { size: 256, svg: fullSvg },
  { size: 48, svg: fullSvg },
  { size: 32, svg: smallSvg },
  { size: 16, svg: smallSvg },
];

function buildIco(pngs) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(pngs.length, 4);
  const dir = Buffer.alloc(16 * pngs.length);
  let offset = 6 + dir.length;
  pngs.forEach(({ size, data }, i) => {
    const o = i * 16;
    dir.writeUInt8(size >= 256 ? 0 : size, o);
    dir.writeUInt8(size >= 256 ? 0 : size, o + 1);
    dir.writeUInt8(0, o + 2); // palette
    dir.writeUInt8(0, o + 3);
    dir.writeUInt16LE(1, o + 4); // planes
    dir.writeUInt16LE(32, o + 6); // bpp
    dir.writeUInt32LE(data.length, o + 8);
    dir.writeUInt32LE(offset, o + 12);
    offset += data.length;
  });
  return Buffer.concat([header, dir, ...pngs.map((p) => p.data)]);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({ show: false, webPreferences: { offscreen: true } });
  await win.loadURL('data:text/html,<!doctype html><html><body></body></html>');
  const pngs = [];
  for (const { size, svg } of sizes) {
    const dataUrl = await win.webContents.executeJavaScript(`new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        const c = document.createElement('canvas');
        c.width = c.height = ${size};
        const ctx = c.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, ${size}, ${size});
        resolve(c.toDataURL('image/png'));
      };
      img.onerror = () => reject(new Error('SVG failed to load'));
      img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
    })`);
    const data = Buffer.from(dataUrl.split(',')[1], 'base64');
    pngs.push({ size, data });
    if (size === 256) fs.writeFileSync(path.join(outDir, 'icon.png'), data);
  }
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'icon.ico'), buildIco(pngs));
  console.log(`Wrote ${path.join(outDir, 'icon.ico')} (${pngs.map((p) => p.size).join(', ')})`);
  app.quit();
});
