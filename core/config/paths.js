/**
 * @file Filesystem layout resolution.
 *
 * `core/` must never import `electron` — that is what keeps the automation
 * engine runnable (and testable) under plain Node. The main process resolves
 * `app.getPath('userData')` and passes it in here.
 *
 * @module core/config/paths
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { STORAGE } from './constants.js';

/**
 * @typedef {object} AppPaths
 * @property {string} root Base data directory.
 * @property {string} database SQLite file.
 * @property {string} sessionDir Directory holding Playwright storage state.
 * @property {string} sessionFile Playwright `storageState` JSON.
 * @property {string} screenshotDir Failure/checkpoint screenshots.
 * @property {string} logDir Rotated log files.
 * @property {string} exportDir Generated CSV exports.
 * @property {string} selectorPack Hot-editable selector pack.
 */

/**
 * Build the path map and ensure every directory exists.
 *
 * @param {string} userDataDir Absolute path to the app's writable data root.
 * @returns {AppPaths}
 */
export function createPaths(userDataDir) {
  const sessionDir = join(userDataDir, STORAGE.SESSION_DIR);
  const screenshotDir = join(userDataDir, STORAGE.SCREENSHOT_DIR);
  const logDir = join(userDataDir, STORAGE.LOG_DIR);
  const exportDir = join(userDataDir, STORAGE.EXPORT_DIR);

  for (const dir of [userDataDir, sessionDir, screenshotDir, logDir, exportDir]) {
    mkdirSync(dir, { recursive: true });
  }

  return Object.freeze({
    root: userDataDir,
    database: join(userDataDir, STORAGE.DB_FILE),
    sessionDir,
    sessionFile: join(sessionDir, STORAGE.SESSION_FILE),
    screenshotDir,
    logDir,
    exportDir,
    selectorPack: join(userDataDir, STORAGE.SELECTOR_PACK_FILE),
  });
}
