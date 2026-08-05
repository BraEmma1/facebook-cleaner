/**
 * @file Browser window creation and hardening.
 *
 * @module electron/window-manager
 */

import { BrowserWindow, shell } from 'electron';
import { fileURLToPath, URL } from 'node:url';
import { join, dirname } from 'node:path';

const currentDir = dirname(fileURLToPath(import.meta.url));

/** Vite dev-server origin; must match `server.port` in `vite.config.js`. */
const DEV_SERVER_URL = 'http://localhost:5273';

/**
 * Create the main application window.
 *
 * @returns {BrowserWindow}
 */
export function createWindow() {
  const isDev = process.env.NODE_ENV === 'development';

  const window = new BrowserWindow({
    width: 1280,
    height: 860,
    minWidth: 1040,
    minHeight: 680,
    backgroundColor: '#0b0f14',
    // Hidden until first paint, so the app never flashes an empty white frame.
    show: false,
    autoHideMenuBar: true,
    titleBarStyle: process.platform === 'darwin' ? 'hiddenInset' : 'default',
    webPreferences: {
      preload: join(currentDir, 'preload.mjs'),
      // `contextIsolation` keeps the preload's privileged scope separate from
      // page scripts — the single most important renderer protection.
      contextIsolation: true,
      nodeIntegration: false,
      // ESM preload scripts require the sandbox to be off. Context isolation
      // plus a strict, allow-listed preload API is what carries the security
      // burden here; the preload exposes no general-purpose Node surface.
      sandbox: false,
      webviewTag: false,
      // The renderer only ever loads local content.
      webSecurity: true,
      spellcheck: false,
    },
  });

  window.once('ready-to-show', () => window.show());

  if (isDev) {
    window.loadURL(DEV_SERVER_URL);
    window.webContents.openDevTools({ mode: 'detach' });
  } else {
    window.loadFile(fileURLToPath(new URL('../dist/renderer/index.html', import.meta.url)));
  }

  // External links open in the user's real browser, never inside the app frame.
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    return { action: 'deny' };
  });

  // Block in-place navigation away from the app's own origin: a stray link
  // should never be able to replace the UI with a remote page that then holds
  // a preload bridge.
  window.webContents.on('will-navigate', (event, url) => {
    const allowed = isDev ? url.startsWith(DEV_SERVER_URL) : url.startsWith('file://');
    if (!allowed) {
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) void shell.openExternal(url);
    }
  });

  // No permission the renderer could request is needed; deny them all.
  window.webContents.session.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));

  return window;
}
