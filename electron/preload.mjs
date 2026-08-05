/**
 * @file Preload bridge.
 *
 * The only channel between the renderer and Node privileges. It exposes a
 * fixed, hand-written API surface rather than a generic `invoke(channel, args)`
 * passthrough — a generic bridge would let any script in the renderer reach
 * every IPC handler, which defeats the point of context isolation.
 *
 * Written as ESM (`.mjs`), consistent with the rest of the project. Electron
 * supports ESM preload scripts when `sandbox: false`, which
 * `window-manager.js` sets.
 *
 * @module electron/preload
 */

import { contextBridge, ipcRenderer } from 'electron';
import { Channels, PushChannels } from '../core/ipc/channels.js';

/**
 * Invoke a main-process handler and return the raw result envelope.
 *
 * ## Why this does not throw
 *
 * `contextBridge` does not preserve custom properties on `Error` objects. An
 * Error rejected here is reconstructed in the renderer's world with only its
 * message and stack, so a `.code` attached on this side silently arrives as
 * `undefined` — which defeats the entire point of the typed error hierarchy.
 *
 * A plain `{ok, data, error}` object, by contrast, is structured-cloneable and
 * crosses intact. `src/lib/api.js` unwraps it into a real rejection *in the
 * renderer's own context*, where custom properties survive. Components still
 * get ordinary `try`/`catch` ergonomics; the code just travels as data.
 *
 * @param {string} channel
 * @param {unknown} [payload]
 * @returns {Promise<{ok: boolean, data?: any, error?: {code: string, message: string, details?: unknown}}>}
 */
async function call(channel, payload = undefined) {
  const result = await ipcRenderer.invoke(channel, payload);

  if (!result || typeof result !== 'object' || !('ok' in result)) {
    return {
      ok: false,
      error: { code: 'MALFORMED_IPC', message: `Malformed IPC response on "${channel}"`, details: null },
    };
  }

  return result;
}

/**
 * The API exposed to the renderer as `window.fbCleaner`.
 *
 * Grouped by domain so the renderer reads as `api.runs.start(...)` rather than
 * a flat list of forty functions.
 *
 * Every method resolves to a `{ok, data, error}` envelope — see {@link call}.
 * Consume it through `src/lib/api.js`, which unwraps envelopes into resolved
 * values and typed rejections.
 */
const api = {
  app: {
    /** @returns {Promise<Record<string, unknown>>} */
    info: () => call(Channels.APP_INFO),
    /** @returns {Promise<Record<string, string>>} */
    paths: () => call(Channels.APP_PATHS),
  },

  session: {
    /** @returns {Promise<Record<string, unknown>>} */
    status: () => call(Channels.SESSION_STATUS),
    /** @returns {Promise<Record<string, unknown>>} */
    login: () => call(Channels.SESSION_LOGIN),
    /** @returns {Promise<Record<string, unknown>>} */
    logout: () => call(Channels.SESSION_LOGOUT),
    /** @returns {Promise<Record<string, unknown>>} */
    clear: () => call(Channels.SESSION_CLEAR),
  },

  runs: {
    /**
     * @param {{filter: Record<string, unknown>, dryRun?: boolean, resumeRunId?: number|null}} payload
     * @returns {Promise<{runId: number, state: string}>}
     */
    start: (payload) => call(Channels.RUN_START, payload),
    /** @returns {Promise<{runId: number, state: string}>} */
    confirm: () => call(Channels.RUN_CONFIRM),
    /** @returns {Promise<{state: string}>} */
    pause: () => call(Channels.RUN_PAUSE),
    /** @returns {Promise<{state: string}>} */
    resume: () => call(Channels.RUN_RESUME),
    /** @returns {Promise<{state: string}>} */
    stop: () => call(Channels.RUN_STOP),
    /** @returns {Promise<{state: string}>} */
    reset: () => call(Channels.RUN_RESET),
    /** @returns {Promise<Record<string, unknown>>} */
    progress: () => call(Channels.RUN_PROGRESS),
    /**
     * @param {number} [limit]
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    history: (limit) => call(Channels.RUN_HISTORY, { limit }),
    /** @returns {Promise<Record<string, unknown>|null>} */
    resumable: () => call(Channels.RUN_RESUMABLE),
    /**
     * @param {number} runId
     * @returns {Promise<{runId: number}>}
     */
    remove: (runId) => call(Channels.RUN_DELETE, { runId }),
    /**
     * @param {number} runId
     * @returns {Promise<{requeued: number}>}
     */
    requeueFailed: (runId) => call(Channels.RUN_REQUEUE_FAILED, { runId }),
  },

  posts: {
    /**
     * @param {Record<string, unknown>} query
     * @returns {Promise<{rows: Array<Record<string, unknown>>, total: number}>}
     */
    query: (query) => call(Channels.POSTS_QUERY, query),
    /**
     * @param {number} runId
     * @param {string[]} [statuses]
     * @returns {Promise<Record<string, unknown>>}
     */
    summary: (runId, statuses) => call(Channels.POSTS_SUMMARY, { runId, statuses }),
  },

  logs: {
    /**
     * @param {Record<string, unknown>} query
     * @returns {Promise<{rows: Array<Record<string, unknown>>, total: number}>}
     */
    query: (query) => call(Channels.LOGS_QUERY, query),
    /** @returns {Promise<{events: number, screenshots: number}>} */
    prune: () => call(Channels.LOGS_PRUNE),
  },

  settings: {
    /** @returns {Promise<Record<string, unknown>>} */
    get: () => call(Channels.SETTINGS_GET),
    /**
     * @param {Record<string, unknown>} patch
     * @returns {Promise<Record<string, unknown>>}
     */
    update: (patch) => call(Channels.SETTINGS_UPDATE, patch),
    /** @returns {Promise<Record<string, unknown>>} */
    reset: () => call(Channels.SETTINGS_RESET),
  },

  selectors: {
    /** @returns {Promise<Record<string, unknown>>} */
    get: () => call(Channels.SELECTORS_GET),
    /**
     * @param {Record<string, unknown>} pack
     * @returns {Promise<Record<string, unknown>>}
     */
    save: (pack) => call(Channels.SELECTORS_SAVE, { pack }),
    /** @returns {Promise<Record<string, unknown>>} */
    reset: () => call(Channels.SELECTORS_RESET),
    /**
     * @param {string} [target]
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    stats: (target) => call(Channels.SELECTORS_STATS, { target }),
  },

  exports: {
    /**
     * @param {{kind: string, runId?: number|null, destination?: string}} payload
     * @returns {Promise<{path: string, rows: number}>}
     */
    run: (payload) => call(Channels.EXPORT_RUN, payload),
    /**
     * @param {string} [defaultName]
     * @returns {Promise<{canceled: boolean, path: string}>}
     */
    choosePath: (defaultName) => call(Channels.EXPORT_CHOOSE_PATH, { defaultName }),
  },

  files: {
    /**
     * @param {string} path
     * @param {boolean} [reveal] Show in the file manager instead of opening.
     * @returns {Promise<{opened: boolean}>}
     */
    open: (path, reveal = false) => call(Channels.SHELL_OPEN_PATH, { path, reveal }),
    /**
     * @param {number} [limit]
     * @returns {Promise<Array<Record<string, unknown>>>}
     */
    screenshots: (limit) => call(Channels.SCREENSHOTS_LIST, { limit }),
  },

  /**
   * Subscribe to main-process domain events.
   *
   * @param {(event: {type: string, payload: unknown, at: number}) => void} listener
   * @returns {() => void} Unsubscribe function.
   */
  onEvent(listener) {
    /**
     * @param {unknown} _event
     * @param {{type: string, payload: unknown, at: number}} data
     */
    const handler = (_event, data) => {
      try {
        listener(data);
      } catch (err) {
        console.error('[preload] event listener threw:', err);
      }
    };

    ipcRenderer.on(PushChannels.EVENT, handler);
    return () => ipcRenderer.removeListener(PushChannels.EVENT, handler);
  },
};

contextBridge.exposeInMainWorld('fbCleaner', api);
