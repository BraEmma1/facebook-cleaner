/**
 * @file Renderer-side access to the preload bridge.
 *
 * Every component goes through this module rather than touching
 * `window.fbCleaner` directly. That gives one place to stub the bridge when the
 * UI is opened in a plain browser (`vite` without Electron), which is how the
 * layout work gets done without launching the full app.
 *
 * @module src/lib/api
 */

/** @typedef {typeof import('../../electron/preload.mjs')} PreloadApi */

/**
 * A no-op bridge used when the renderer is loaded outside Electron. Every call
 * rejects with a clear message rather than throwing `undefined is not a
 * function` somewhere deep in a component.
 *
 * @returns {Record<string, any>}
 */
function createUnavailableBridge() {
  const fail = () => Promise.reject(new Error('Not running inside Electron — the desktop bridge is unavailable.'));

  return {
    app: { info: fail, paths: fail },
    session: { status: fail, login: fail, logout: fail, clear: fail },
    runs: {
      start: fail, confirm: fail, pause: fail, resume: fail, stop: fail, reset: fail,
      progress: fail, history: fail, resumable: fail, remove: fail, requeueFailed: fail,
    },
    posts: { query: fail, summary: fail },
    logs: { query: fail, prune: fail },
    settings: { get: fail, update: fail, reset: fail },
    selectors: { get: fail, save: fail, reset: fail, stats: fail },
    exports: { run: fail, choosePath: fail },
    files: { open: fail, screenshots: fail },
    onEvent: () => () => {},
  };
}

/**
 * Turn a `{ok, data, error}` envelope from the preload bridge into either a
 * resolved value or a thrown, typed error.
 *
 * This runs in the *renderer's* context on purpose. `contextBridge` strips
 * custom properties from `Error` objects that cross it, so an error thrown on
 * the preload side would arrive with `code === undefined`. Constructing the
 * Error here keeps `code` and `details` intact.
 *
 * @param {{ok: boolean, data?: any, error?: {code: string, message: string, details?: unknown}}} envelope
 * @returns {any}
 * @throws {Error & {code: string, details: unknown}}
 */
function unwrap(envelope) {
  if (!envelope || typeof envelope !== 'object' || !('ok' in envelope)) return envelope;
  if (envelope.ok) return envelope.data;

  const error = new Error(envelope.error?.message ?? 'Unknown error');
  /** @type {any} */ (error).code = envelope.error?.code ?? 'UNKNOWN';
  /** @type {any} */ (error).details = envelope.error?.details ?? null;
  throw error;
}

/**
 * Wrap every method on the bridge so callers get plain values and real
 * rejections instead of envelopes.
 *
 * `onEvent` is passed through untouched: it is a subscription that returns an
 * unsubscribe function, not a request that returns an envelope.
 *
 * @param {Record<string, any>} bridge
 * @returns {Record<string, any>}
 */
function wrapBridge(bridge) {
  /** @type {Record<string, any>} */
  const wrapped = {};

  for (const [namespace, value] of Object.entries(bridge)) {
    if (typeof value === 'function') {
      wrapped[namespace] = value.bind(bridge);
      continue;
    }

    /** @type {Record<string, any>} */
    const methods = {};
    for (const [name, fn] of Object.entries(value)) {
      methods[name] = typeof fn === 'function'
        ? async (...args) => unwrap(await fn(...args))
        : fn;
    }
    wrapped[namespace] = methods;
  }

  return wrapped;
}

const bridge = /** @type {any} */ (globalThis).fbCleaner;

/** The live bridge, or a failing stub outside Electron. */
export const api = bridge ? wrapBridge(bridge) : createUnavailableBridge();

/** Whether the desktop bridge is actually present. */
export const isDesktop = Boolean(bridge);

/**
 * Extract a displayable message from a rejected bridge call.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function errorMessage(error) {
  if (!error) return 'Unknown error';
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  return JSON.stringify(error);
}
