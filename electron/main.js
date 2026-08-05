/**
 * @file Electron main-process entry point.
 *
 * Composition root: resolves the writable data directory, builds the DI
 * container, registers IPC, and opens the window. All business logic lives in
 * `core/`; this file only performs the Electron-specific wiring so that `core/`
 * never imports `electron` and stays testable under plain Node.
 *
 * @module electron/main
 */

import { app, BrowserWindow, dialog, ipcMain, shell } from 'electron';
import Store from 'electron-store';
import { createContainer } from '../core/container.js';
import { registerHandlers } from '../core/ipc/register-handlers.js';
import { createWindow } from './window-manager.js';
import { APP } from '../core/config/constants.js';

/** @type {import('../core/container.js').Container|null} */
let container = null;

/** @type {BrowserWindow|null} */
let mainWindow = null;

/** @type {(() => void)|null} */
let teardownIpc = null;

/** @type {boolean} Guards against re-entrant shutdown. */
let shuttingDown = false;

// A second instance would open a second SQLite writer and a second browser
// against the same session file. Refuse and focus the existing window instead.
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  bootstrap();
}

/**
 * Start the application.
 *
 * @returns {void}
 */
function bootstrap() {
  app.setName(APP.NAME);

  app.whenReady().then(async () => {
    try {
      container = createContainer({
        userDataDir: app.getPath('userData'),
        storeAdapter: createSettingsAdapter(),
        enableConsoleLogs: !app.isPackaged,
      });

      /** @type {import('../core/services/logger.js').Logger} */
      const logger = container.resolve('logger');

      // A previous session may have been force-quit mid-run, leaving rows in a
      // non-terminal state. Reconcile before anything reads them.
      const orphans = /** @type {any} */ (container.resolve('runs')).reconcileOrphans();
      if (orphans > 0) logger.warn('Reconciled interrupted runs from a previous session', { orphans });

      // Housekeeping on the configured retention window.
      const retention = Number(/** @type {any} */ (container.resolve('settings')).get('logRetentionDays'));
      /** @type {any} */ (container.resolve('events')).prune(retention);
      /** @type {any} */ (container.resolve('screenshots')).prune(retention);

      mainWindow = createWindow();

      teardownIpc = registerHandlers({
        ipcMain,
        getWindow: () => mainWindow,
        container,
        electronApi: {
          showSaveDialog: (options) =>
            dialog.showSaveDialog(mainWindow ?? undefined, /** @type {any} */ (options)),
          openPath: (path) => shell.openPath(path),
          showItemInFolder: (path) => shell.showItemInFolder(path),
        },
      });

      logger.info('Application ready', { version: APP.VERSION, packaged: app.isPackaged });
    } catch (err) {
      console.error('[main] Fatal error during startup:', err);
      dialog.showErrorBox(
        'FB Cleaner could not start',
        err instanceof Error ? `${err.message}\n\n${err.stack ?? ''}` : String(err),
      );
      app.quit();
    }
  });

  app.on('activate', () => {
    // macOS convention: re-open a window when the dock icon is clicked.
    if (BrowserWindow.getAllWindows().length === 0) mainWindow = createWindow();
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  // Shutdown must be async (stopping a run, closing the browser, flushing the
  // log buffer), so the first quit is vetoed and re-issued once teardown is done.
  app.on('before-quit', (event) => {
    if (shuttingDown) return;
    event.preventDefault();
    shuttingDown = true;
    void shutdown().finally(() => app.exit(0));
  });

  process.on('uncaughtException', (err) => {
    console.error('[main] Uncaught exception:', err);
    try {
      /** @type {any} */ (container?.resolve('logger'))?.error('Uncaught exception', {
        message: err.message,
        stack: err.stack,
      });
    } catch {
      /* logging must not cascade */
    }
  });

  process.on('unhandledRejection', (reason) => {
    console.error('[main] Unhandled rejection:', reason);
    try {
      /** @type {any} */ (container?.resolve('logger'))?.error('Unhandled promise rejection', {
        reason: String(reason),
      });
    } catch {
      /* logging must not cascade */
    }
  });
}

/**
 * Release every resource in dependency order.
 *
 * @returns {Promise<void>}
 */
async function shutdown() {
  try {
    teardownIpc?.();
    if (container) await container.dispose();
  } catch (err) {
    console.error('[main] Error during shutdown:', err);
  }
}

/**
 * Adapt `electron-store` to the container's storage contract.
 *
 * Keeps `core/` free of an Electron-only dependency, and lets tests swap in an
 * in-memory implementation.
 *
 * @returns {import('../core/config/settings-store.js').StoreAdapter}
 */
function createSettingsAdapter() {
  const store = new Store({ name: 'fbcleaner-settings' });
  return {
    get: (key) => store.get(key),
    set: (key, value) => store.set(key, value),
    clear: () => store.clear(),
  };
}
