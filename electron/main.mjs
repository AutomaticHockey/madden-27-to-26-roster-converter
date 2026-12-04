// Electron entry point: runs the converter's local HTTP server on an ephemeral
// 127.0.0.1 port and shows the existing web GUI in a native desktop window.
import { app, BrowserWindow, Menu, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../dist/server.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// app.getAppPath() is the project root in dev and `resources/app.asar` when packaged.
// Electron's patched fs reads straight out of the asar archive, so the server can
// serve public/ from there unchanged.
const appRoot = app.getAppPath();
const publicDir = path.join(appRoot, 'public');
const iconPath = path.join(here, '..', 'build', 'icon.ico');

const SINGLE_INSTANCE = app.requestSingleInstanceLock();
if (!SINGLE_INSTANCE) app.quit();

/** @type {import('node:http').Server | undefined} */
let server;
/** @type {BrowserWindow | undefined} */
let mainWindow;
let baseUrl = '';

function startServer() {
  return new Promise((resolve, reject) => {
    const srv = createServer({ publicDir });
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      if (!addr || typeof addr === 'string') return reject(new Error('Server did not bind to a TCP port'));
      server = srv;
      resolve(`http://127.0.0.1:${addr.port}`);
    });
  });
}

function isDirectory(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function defaultSaveDir(filename) {
  const downloads = app.getPath('downloads');
  if (/\.json$/i.test(filename)) return downloads;
  if (/^(ROSTER|CAREERDRAFT)-/i.test(filename)) {
    const saves = path.join(app.getPath('documents'), 'Madden NFL 26', 'saves');
    if (isDirectory(saves)) return saves;
  }
  return downloads;
}

function isAppUrl(url) {
  return baseUrl !== '' && (url === baseUrl || url.startsWith(`${baseUrl}/`));
}

function openExternalSafely(url) {
  if (/^https?:\/\//i.test(url) && !isAppUrl(url)) void shell.openExternal(url);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 860,
    minHeight: 620,
    backgroundColor: '#0A0B0A',
    title: 'Madden 27 -> 26 Converter',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  win.once('ready-to-show', () => win.show());

  // Keep the page's own <title> from replacing the window title.
  win.on('page-title-updated', (e) => e.preventDefault());

  win.webContents.setWindowOpenHandler(({ url }) => {
    openExternalSafely(url);
    return { action: 'deny' };
  });

  win.webContents.on('will-navigate', (e, url) => {
    if (isAppUrl(url)) return;
    e.preventDefault();
    openExternalSafely(url);
  });

  win.on('closed', () => {
    if (mainWindow === win) mainWindow = undefined;
  });

  void win.loadURL(`${baseUrl}/`);
  return win;
}

app.on('second-instance', () => {
  if (!mainWindow) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.focus();
});

app.whenReady().then(async () => {
  if (!SINGLE_INSTANCE) return;
  Menu.setApplicationMenu(null);

  session.defaultSession.on('will-download', (_e, item) => {
    const filename = item.getFilename();
    item.setSaveDialogOptions({
      title: 'Save converted file',
      defaultPath: path.join(defaultSaveDir(filename), filename),
    });
  });

  try {
    baseUrl = await startServer();
  } catch (err) {
    console.error('Failed to start converter server:', err);
    app.exit(1);
    return;
  }

  mainWindow = createWindow();

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });
});

app.on('window-all-closed', () => app.quit());

app.on('will-quit', () => {
  if (!server) return;
  server.closeAllConnections?.();
  server.close();
  server = undefined;
});
