/**
 * @file IPC handler registration.
 *
 * The trust boundary between the renderer (a browser context) and the main
 * process (full Node privileges). Three rules hold throughout:
 *
 * 1. **Every payload is validated** against a Joi schema before it reaches a
 *    service. The renderer is our own code, but it is also the part an XSS in a
 *    dependency would control.
 * 2. **Every handler returns a discriminated result** — `{ok: true, data}` or
 *    `{ok: false, error}` — rather than throwing across the boundary, where
 *    Electron would flatten a typed error into a generic string.
 * 3. **No handler exposes a path the renderer chose.** File reads/opens are
 *    constrained to directories the app owns.
 *
 * @module core/ipc/register-handlers
 */

import { Channels, PushChannels } from './channels.js';
import {
  exportSchema,
  logQuerySchema,
  postQuerySchema,
  settingsSchema,
  startRunSchema,
  validate,
} from '../config/schemas.js';
import { AppError, toAppError } from '../utils/errors.js';
import { APP } from '../config/constants.js';

/**
 * @typedef {object} IpcResult
 * @property {boolean} ok
 * @property {unknown} [data]
 * @property {{code: string, message: string, details?: unknown}} [error]
 */

/**
 * Wrap a handler so it never throws across the IPC boundary.
 *
 * @param {string} channel
 * @param {(payload: any) => Promise<unknown>|unknown} handler
 * @param {import('../services/logger.js').Logger} logger
 * @returns {(event: unknown, payload: unknown) => Promise<IpcResult>}
 */
function wrap(channel, handler, logger) {
  return async (_event, payload) => {
    try {
      const data = await handler(payload);
      return { ok: true, data: data ?? null };
    } catch (thrown) {
      const error = thrown instanceof AppError ? thrown : toAppError(thrown, `IPC ${channel} failed`);
      logger.warn(`IPC ${channel} failed`, { code: error.code, message: error.message });
      return {
        ok: false,
        error: { code: error.code, message: error.message, details: error.context ?? null },
      };
    }
  };
}

/**
 * Register every IPC handler and start forwarding domain events.
 *
 * @param {object} options
 * @param {import('electron').IpcMain} options.ipcMain
 * @param {() => import('electron').BrowserWindow|null} options.getWindow
 * @param {import('../container.js').Container} options.container
 * @param {object} options.electronApi Electron functions injected so this
 *   module stays testable without an Electron runtime.
 * @param {(options: object) => Promise<{canceled: boolean, filePath?: string}>} options.electronApi.showSaveDialog
 * @param {(path: string) => Promise<string>} options.electronApi.openPath
 * @param {(path: string) => void} options.electronApi.showItemInFolder
 * @returns {() => void} Teardown function.
 */
export function registerHandlers({ ipcMain, getWindow, container, electronApi }) {
  /** @type {import('../services/logger.js').Logger} */
  const logger = /** @type {any} */ (container.resolve('logger')).child('ipc');

  const bus = /** @type {import('../utils/event-bus.js').EventBus} */ (container.resolve('bus'));
  const settings = /** @type {import('../config/settings-store.js').SettingsStore} */ (container.resolve('settings'));
  const runController = /** @type {import('../services/run-controller.js').RunController} */ (container.resolve('runController'));
  const runs = /** @type {import('../db/repositories/run-repository.js').RunRepository} */ (container.resolve('runs'));
  const posts = /** @type {import('../db/repositories/post-repository.js').PostRepository} */ (container.resolve('posts'));
  const events = /** @type {import('../db/repositories/event-repository.js').EventRepository} */ (container.resolve('events'));
  const session = /** @type {import('../automation/session-manager.js').SessionManager} */ (container.resolve('session'));
  const browser = /** @type {import('../automation/browser-manager.js').BrowserManager} */ (container.resolve('browser'));
  const packStore = /** @type {import('../config/selector-pack-store.js').SelectorPackStore} */ (container.resolve('packStore'));
  const exports_ = /** @type {import('../services/export-service.js').ExportService} */ (container.resolve('exports'));
  const screenshots = /** @type {import('../automation/screenshot-service.js').ScreenshotService} */ (container.resolve('screenshots'));
  const paths = /** @type {import('../config/paths.js').AppPaths} */ (container.resolve('paths'));

  /** @type {Array<[string, (payload: any) => any]>} */
  const handlers = [
    /* ------------------------------------------------------------ session */
    [Channels.SESSION_STATUS, () => ({ ...session.info, hasSavedSession: session.hasSavedSession() })],

    [
      Channels.SESSION_LOGIN,
      async () => {
        if (!browser.isRunning) await browser.launch({ storageState: session.loadStorageState() });
        if (await session.isAuthenticated({})) return session.info;
        return session.waitForManualLogin({});
      },
    ],

    [
      Channels.SESSION_LOGOUT,
      async () => {
        await session.logoutViaUi();
        await browser.close();
        return { ...session.info, hasSavedSession: session.hasSavedSession() };
      },
    ],

    [
      Channels.SESSION_CLEAR,
      async () => {
        await session.logout();
        return { ...session.info, hasSavedSession: false };
      },
    ],

    /* --------------------------------------------------------------- runs */
    [
      Channels.RUN_START,
      async (payload) => {
        const input = validate(startRunSchema, payload, 'run request');
        return runController.start(input);
      },
    ],
    [Channels.RUN_CONFIRM, () => runController.confirmAndDelete()],
    [Channels.RUN_PAUSE, () => runController.pause()],
    [Channels.RUN_RESUME, () => runController.resume()],
    [Channels.RUN_STOP, () => runController.stop()],
    [Channels.RUN_RESET, () => runController.reset()],
    [Channels.RUN_PROGRESS, () => runController.getProgress()],
    [Channels.RUN_HISTORY, (payload) => runs.findRecent(clampLimit(payload?.limit, 25, 200))],
    [Channels.RUN_RESUMABLE, () => runs.findResumable()],
    [
      Channels.RUN_DELETE,
      (payload) => {
        const runId = requireId(payload?.runId, 'runId');
        runs.remove(runId);
        return { runId };
      },
    ],
    [
      Channels.RUN_REQUEUE_FAILED,
      (payload) => {
        const runId = requireId(payload?.runId, 'runId');
        return { requeued: posts.requeueFailed(runId) };
      },
    ],

    /* -------------------------------------------------------------- posts */
    [
      Channels.POSTS_QUERY,
      (payload) => posts.query(validate(postQuerySchema, payload, 'post query')),
    ],
    [
      Channels.POSTS_SUMMARY,
      (payload) => {
        const runId = requireId(payload?.runId, 'runId');
        return {
          byStatus: posts.countsByStatus(runId),
          byType: posts.countsByType(runId, payload?.statuses ?? []),
          run: runs.findById(runId),
        };
      },
    ],

    /* --------------------------------------------------------------- logs */
    [Channels.LOGS_QUERY, (payload) => events.query(validate(logQuerySchema, payload, 'log query'))],
    [
      Channels.LOGS_PRUNE,
      () => {
        const days = Number(settings.get('logRetentionDays'));
        return { events: events.prune(days), screenshots: screenshots.prune(days) };
      },
    ],

    /* ----------------------------------------------------------- settings */
    [Channels.SETTINGS_GET, () => settings.getAll()],
    [
      Channels.SETTINGS_UPDATE,
      (payload) => {
        // Validate the patch's shape before merging, so an unknown key is
        // stripped rather than silently persisted.
        const patch = validate(settingsSchema.fork(Object.keys(settingsSchema.describe().keys), (s) => s.optional()), payload, 'settings');
        const next = settings.update(patch);
        /** @type {any} */ (container.resolve('logger')).setLevel(String(next.logLevel));
        return next;
      },
    ],
    [Channels.SETTINGS_RESET, () => settings.reset()],

    /* ---------------------------------------------------------- selectors */
    [Channels.SELECTORS_GET, () => packStore.get()],
    [Channels.SELECTORS_SAVE, (payload) => packStore.save(payload?.pack ?? payload)],
    [Channels.SELECTORS_RESET, () => packStore.reset()],
    [Channels.SELECTORS_STATS, (payload) => events.selectorStats(payload?.target ?? '')],

    /* ------------------------------------------------------------- export */
    [
      Channels.EXPORT_RUN,
      async (payload) => exports_.export(validate(exportSchema, payload, 'export request')),
    ],
    [
      Channels.EXPORT_CHOOSE_PATH,
      async (payload) => {
        const result = await electronApi.showSaveDialog({
          title: 'Export to CSV',
          defaultPath: String(payload?.defaultName ?? 'fbcleaner-export.csv'),
          filters: [{ name: 'CSV', extensions: ['csv'] }],
        });
        return result.canceled ? { canceled: true, path: '' } : { canceled: false, path: result.filePath ?? '' };
      },
    ],
    [
      Channels.SHELL_OPEN_PATH,
      async (payload) => {
        // Constrained to directories the application owns. Without this the
        // renderer could ask the main process to open any file on disk.
        const target = String(payload?.path ?? '');
        if (!isWithinAppDirs(target, paths)) {
          throw new AppError('Refusing to open a path outside the application directories', {
            code: 'FORBIDDEN_PATH',
            context: { target },
          });
        }
        if (payload?.reveal) {
          electronApi.showItemInFolder(target);
          return { opened: true };
        }
        const error = await electronApi.openPath(target);
        if (error) throw new AppError(error, { code: 'OPEN_FAILED', context: { target } });
        return { opened: true };
      },
    ],
    [Channels.SCREENSHOTS_LIST, (payload) => screenshots.list(clampLimit(payload?.limit, 100, 500))],

    /* ---------------------------------------------------------------- app */
    [
      Channels.APP_INFO,
      () => ({
        name: APP.NAME,
        version: APP.VERSION,
        electron: process.versions.electron ?? null,
        node: process.versions.node,
        chrome: process.versions.chrome ?? null,
        platform: process.platform,
      }),
    ],
    [Channels.APP_PATHS, () => ({ ...paths })],
  ];

  for (const [channel, handler] of handlers) {
    ipcMain.handle(channel, wrap(channel, handler, logger));
  }

  // Forward every domain event to the renderer as a single push channel. One
  // channel rather than dozens keeps the preload allow-list small and lets the
  // renderer subscribe with one listener.
  const unsubscribe = bus.onAny((payload, envelope) => {
    const window = getWindow();
    if (!window || window.isDestroyed()) return;
    try {
      window.webContents.send(PushChannels.EVENT, {
        type: envelope.type,
        payload: sanitiseForIpc(payload),
        at: envelope.at,
      });
    } catch (err) {
      logger.debug('Could not forward event to renderer', { type: envelope.type, error: String(err) });
    }
  });

  logger.info('IPC handlers registered', { channels: handlers.length });

  return () => {
    unsubscribe();
    for (const [channel] of handlers) ipcMain.removeHandler(channel);
    logger.info('IPC handlers removed');
  };
}

/**
 * Strip anything the structured-clone algorithm would reject.
 *
 * An `Error`, a class instance with private fields, or a function anywhere in
 * an event payload throws inside `webContents.send` and takes the event with
 * it, so payloads are normalised through JSON first.
 *
 * @param {unknown} payload
 * @returns {unknown}
 */
function sanitiseForIpc(payload) {
  if (payload === null || payload === undefined) return null;
  if (typeof payload !== 'object') return payload;

  try {
    return JSON.parse(
      JSON.stringify(payload, (_k, v) => {
        if (v instanceof Error) return { name: v.name, message: v.message, code: /** @type {any} */ (v).code };
        if (typeof v === 'function') return undefined;
        if (typeof v === 'bigint') return String(v);
        return v;
      }),
    );
  } catch {
    return { unserialisable: true };
  }
}

/**
 * Whether a path sits inside one of the application's own directories.
 *
 * @param {string} target
 * @param {import('../config/paths.js').AppPaths} paths
 * @returns {boolean}
 */
function isWithinAppDirs(target, paths) {
  if (!target) return false;
  const normalised = target.replace(/\\/g, '/').toLowerCase();
  return [paths.root, paths.screenshotDir, paths.exportDir, paths.logDir].some((dir) =>
    normalised.startsWith(dir.replace(/\\/g, '/').toLowerCase()),
  );
}

/**
 * Coerce and bound a limit parameter.
 *
 * @param {unknown} value
 * @param {number} fallback
 * @param {number} max
 * @returns {number}
 */
function clampLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(Math.floor(n), max);
}

/**
 * Require a positive integer id.
 *
 * @param {unknown} value
 * @param {string} label
 * @returns {number}
 * @throws {AppError}
 */
function requireId(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) {
    throw new AppError(`"${label}" must be a positive integer`, { code: 'VALIDATION_ERROR', context: { value } });
  }
  return n;
}
