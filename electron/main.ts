// main.ts (macOS, ESM)
import { app, BrowserWindow, ipcMain, globalShortcut, clipboard, nativeTheme } from 'electron';
import { fileURLToPath } from 'node:url';
import path, { dirname, join } from 'node:path';
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import { getDb } from './db';
import ClipboardTracker from './clipboard';
import ClipboardRepository from './repository/ClipboardRepository';
import { createMainWindow, broadcast, positionWindowNearCursor } from './windowManager';
import { CopyItem } from './types/clipboard';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

process.env.APP_ROOT = path.join(__dirname, '..');
export const VITE_DEV_SERVER_URL = process.env['VITE_DEV_SERVER_URL'];
export const MAIN_DIST = path.join(process.env.APP_ROOT, 'dist-electron');
export const RENDERER_DIST = path.join(process.env.APP_ROOT, 'dist');

const preloadCandidates = [
  join(MAIN_DIST, 'preload.mjs'),
  join(MAIN_DIST, 'preload/index.js'),
  join(MAIN_DIST, 'preload.js'),
];
const PRELOAD_PATH = preloadCandidates.find(p => fs.existsSync(p)) ?? preloadCandidates[0];

process.env.VITE_PUBLIC = VITE_DEV_SERVER_URL
  ? path.join(process.env.APP_ROOT, 'public')
  : RENDERER_DIST;

// ----------------------
// Keep a single window
// ----------------------
let win: BrowserWindow | null = null;
let isQuitting = false;
let tracker: ClipboardTracker | null = null;

// Painted before the page renders, so it must match --bg in src/App.css.
function windowBackground() {
  return nativeTheme.shouldUseDarkColors ? '#0b0b0f' : '#f5f6f7';
}

nativeTheme.on('updated', () => {
  if (win && !win.isDestroyed()) win.setBackgroundColor(windowBackground());
});

function getOrCreateWindow() {
  if (win && !win.isDestroyed()) return win;

  win = createMainWindow({
    title: app.getName(),
    icon: path.join(process.env.VITE_PUBLIC!, 'icon.png'),
    width: 820,
    height: 520,
    show: false, // keep hidden until we want to reveal
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: PRELOAD_PATH,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
    },
  });

  if (VITE_DEV_SERVER_URL) {
    // Dev: load Vite server ONCE. Subsequent show/hide is instant.
    win.loadURL(VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(RENDERER_DIST, 'index.html'));
  }

  win.once('ready-to-show', () => {
    // Don't auto-show; we’ll show on hotkey or activation
  });

  // Important: hide instead of destroy, so next reveal is instant
  win.on('close', (e) => {
    if (process.platform === 'darwin' && !isQuitting) {
      e.preventDefault();
      win?.hide();
    } else {
      win = null;
    }
  });

  win.webContents.on('did-finish-load', () => {
    win?.webContents.send('main-process-message', new Date().toLocaleString());
  });

  return win;
}

function revealWindow({ nearCursor = false }: { nearCursor?: boolean } = {}) {
  const w = getOrCreateWindow();

  if (w.isMinimized()) w.restore();
  if (nearCursor) positionWindowNearCursor(w);

  // Show & focus quickly without reloading the page
  w.show();

  if (process.platform !== 'darwin') {
    // Nudge focus on Win/Linux
    w.setAlwaysOnTop(true, 'floating');
    w.focus();
    setTimeout(() => w.setAlwaysOnTop(false), 200);
  } else {
    // macOS: hop across spaces briefly so reveal is reliable
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    w.focus();
    setTimeout(() => w.setVisibleOnAllWorkspaces(false), 200);
  }

  w.webContents.send('window-shown');
}

// ----------------------
// Global shortcut
// ----------------------
function registerShortcuts() {
  const ok = globalShortcut.register('Alt+V', () => {
    revealWindow({ nearCursor: true });
  }); // ⌥V

  if (!ok) {
    console.error('Failed to register global shortcut Alt+V');
  }
}

app.whenReady()
  .then(() => {
    console.log('App Name:', app.getName());
    console.log('userData:', app.getPath('userData'));
    console.log('Preload :', PRELOAD_PATH);

    // Packaged builds get the icon from the .icns; in dev the Dock would show Electron's
    if (VITE_DEV_SERVER_URL) app.dock?.setIcon(path.join(process.env.VITE_PUBLIC!, 'icon.png'));

    getDb();

    tracker = new ClipboardTracker((payload: CopyItem) =>
      broadcast('clipboard:changed', payload)
    );
    tracker.startTracking();

    getOrCreateWindow();     // create once, keep around
    registerShortcuts();

    app.on('activate', () => {
      // mac: re-open / show main window on dock click
      if (BrowserWindow.getAllWindows().length === 0) getOrCreateWindow();
      revealWindow();
    });
  })
  .catch((err) => {
    console.error('App init failed:', err);
    app.quit();
  });

app.on('before-quit', () => { isQuitting = true; });

// mac stays running until Cmd+Q; other OSes quit when last window closed
app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// Clean up shortcuts
app.on('will-quit', () => {
  globalShortcut.unregisterAll();
});

process.on('unhandledRejection', (reason) => {
  console.error('Unhandled Rejection:', reason);
});

ipcMain.handle('get-clipboard-history', (_evt, pageSize: number, cursor?: { copyTime: string; id: number }) => {
  pageSize = Math.max(1, Math.min(Math.floor(pageSize) || 50, 500));
  const repo = new ClipboardRepository();
  return repo.getClipBoardHistoryPage(pageSize, cursor);
});

ipcMain.handle('search-clipboard-history', (_evt, query: string, pageSize: number, cursor?: { isStarred: number; copyTime: string; id: number }) => {
  pageSize = Math.max(1, Math.min(Math.floor(pageSize) || 50, 500));
  const repo = new ClipboardRepository();
  return repo.searchClipBoardHistory(typeof query === 'string' ? query : '', pageSize, cursor);
});

ipcMain.handle('toggle-star', (_evt, id: number) => {
  const repo = new ClipboardRepository();
  return repo.toggleStar(id);
});

ipcMain.handle('hide-window', () => {
  if (win && !win.isDestroyed()) win.hide();
});

ipcMain.handle('paste-item', async (_evt, text: string) => {
  if (typeof text !== 'string') return;
  tracker?.suppressText(text);
  clipboard.writeText(text);

  if (process.platform === 'darwin') {
    app.hide();
  } else if (win && !win.isDestroyed()) {
    win.hide();
  }

  if (process.platform !== 'darwin') return;

  // Paste by posting Cmd+V from a helper that ships INSIDE Winv.app.
  //
  // We used to shell out to /usr/bin/osascript ("tell System Events to
  // keystroke v ..."). osascript is a shared Apple platform binary, so macOS
  // attributes the keystroke to osascript itself — not to Winv — and refuses
  // to honor Winv's Accessibility grant (error 1002 "osascript is not allowed
  // to send keystrokes"). The bundled `winv-paste` helper inherits Winv as its
  // responsible process, so Winv's grant applies and the keystroke is allowed.
  const helperPath = app.isPackaged
    ? join(process.resourcesPath, 'winv-paste')
    : join(process.env.APP_ROOT ?? path.join(__dirname, '..'), 'native', 'winv-paste');

  await new Promise<void>((resolve) => {
    execFile(helperPath, [], (err) => {
      if (err) console.error('paste-item helper failed:', err);
      resolve();
    });
  });
});
