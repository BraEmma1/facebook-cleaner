/**
 * @file IPC channel names.
 *
 * Shared verbatim by the main process, the preload bridge and the renderer. A
 * single frozen source removes the class of bug where a renamed channel leaves
 * one side listening on a string nobody sends.
 *
 * @module core/ipc/channels
 */

/**
 * Request/response channels (renderer → main, via `ipcRenderer.invoke`).
 *
 * @readonly
 * @enum {string}
 */
export const Channels = Object.freeze({
  // Session
  SESSION_STATUS: 'session:status',
  SESSION_LOGIN: 'session:login',
  SESSION_LOGOUT: 'session:logout',
  SESSION_CLEAR: 'session:clear',

  // Runs
  RUN_START: 'run:start',
  RUN_CONFIRM: 'run:confirm',
  RUN_PAUSE: 'run:pause',
  RUN_RESUME: 'run:resume',
  RUN_STOP: 'run:stop',
  RUN_RESET: 'run:reset',
  RUN_PROGRESS: 'run:progress',
  RUN_HISTORY: 'run:history',
  RUN_RESUMABLE: 'run:resumable',
  RUN_DELETE: 'run:delete',
  RUN_REQUEUE_FAILED: 'run:requeue-failed',

  // Posts
  POSTS_QUERY: 'posts:query',
  POSTS_SUMMARY: 'posts:summary',

  // Logs
  LOGS_QUERY: 'logs:query',
  LOGS_PRUNE: 'logs:prune',

  // Settings
  SETTINGS_GET: 'settings:get',
  SETTINGS_UPDATE: 'settings:update',
  SETTINGS_RESET: 'settings:reset',

  // Selector pack
  SELECTORS_GET: 'selectors:get',
  SELECTORS_SAVE: 'selectors:save',
  SELECTORS_RESET: 'selectors:reset',
  SELECTORS_STATS: 'selectors:stats',

  // Export & files
  EXPORT_RUN: 'export:run',
  EXPORT_CHOOSE_PATH: 'export:choose-path',
  SHELL_OPEN_PATH: 'shell:open-path',
  SCREENSHOTS_LIST: 'screenshots:list',

  // App
  APP_INFO: 'app:info',
  APP_PATHS: 'app:paths',
});

/**
 * Push channels (main → renderer, via `webContents.send`).
 *
 * @readonly
 * @enum {string}
 */
export const PushChannels = Object.freeze({
  EVENT: 'push:event',
});

/** Every invokable channel, for the preload allow-list. */
export const INVOKABLE = Object.freeze(Object.values(Channels));
