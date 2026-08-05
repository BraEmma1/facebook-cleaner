/**
 * @file Failure and checkpoint screenshots.
 *
 * Screenshots are the only practical way to debug a selector break on someone
 * else's Facebook account, since the DOM differs per user and per A/B cohort.
 * Captures are viewport-only (not full-page) — a full-page capture of an
 * infinite-scroll Activity Log can run to tens of megabytes.
 *
 * @module core/automation/screenshot-service
 */

import { existsSync, mkdirSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Events } from '../utils/event-bus.js';

export class ScreenshotService {
  /** @type {string} */
  #dir;

  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /**
   * @param {object} options
   * @param {string} options.directory
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({ directory, settings, logger, bus = null }) {
    this.#dir = directory;
    this.#settings = settings;
    this.#logger = logger;
    this.#bus = bus;
    if (!existsSync(this.#dir)) mkdirSync(this.#dir, { recursive: true });
  }

  /**
   * Capture the viewport.
   *
   * Never throws: a screenshot failure during error handling would mask the
   * original error, which is always the more important one.
   *
   * @param {import('playwright').Page} page
   * @param {string} label Short slug, e.g. `'delete-failed'`.
   * @param {object} [options]
   * @param {boolean} [options.fullPage]
   * @param {Record<string, unknown>} [options.context] Logged alongside the path.
   * @returns {Promise<string|null>} Absolute path, or `null` on failure.
   */
  async capture(page, label, { fullPage = false, context = {} } = {}) {
    if (!page || page.isClosed()) return null;

    const filename = `${new Date().toISOString().replace(/[:.]/g, '-')}_${slugify(label)}.png`;
    const path = join(this.#dir, filename);

    try {
      await page.screenshot({ path, fullPage, timeout: 12_000, animations: 'disabled' });
      this.#logger.debug('Screenshot captured', { path, ...context });
      this.#bus?.emit(Events.SCREENSHOT_CAPTURED, { path, label, ...context });
      return path;
    } catch (err) {
      this.#logger.debug('Screenshot failed', { label, error: String(err) });
      return null;
    }
  }

  /**
   * Capture only if the operator has enabled failure screenshots.
   *
   * @param {import('playwright').Page} page
   * @param {string} label
   * @param {Record<string, unknown>} [context]
   * @returns {Promise<string|null>}
   */
  async captureFailure(page, label, context = {}) {
    if (!this.#settings.get('screenshotOnFailure')) return null;
    return this.capture(page, label, { context });
  }

  /**
   * Capture a checkpoint, full-page so the whole challenge is visible.
   *
   * @param {import('playwright').Page} page
   * @param {Record<string, unknown>} [context]
   * @returns {Promise<string|null>}
   */
  async captureCheckpoint(page, context = {}) {
    if (!this.#settings.get('screenshotOnCheckpoint')) return null;
    return this.capture(page, 'checkpoint', { fullPage: true, context });
  }

  /**
   * List stored screenshots, newest first.
   *
   * @param {number} [limit]
   * @returns {Array<{path: string, name: string, size: number, at: number}>}
   */
  list(limit = 100) {
    try {
      return readdirSync(this.#dir)
        .filter((f) => f.endsWith('.png'))
        .map((name) => {
          const path = join(this.#dir, name);
          const stat = statSync(path);
          return { path, name, size: stat.size, at: stat.mtimeMs };
        })
        .sort((a, b) => b.at - a.at)
        .slice(0, limit);
    } catch (err) {
      this.#logger.debug('Could not list screenshots', { error: String(err) });
      return [];
    }
  }

  /**
   * Delete screenshots older than the retention window.
   *
   * @param {number} retentionDays
   * @returns {number} Files removed.
   */
  prune(retentionDays) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    let removed = 0;

    try {
      for (const entry of readdirSync(this.#dir)) {
        if (!entry.endsWith('.png')) continue;
        const path = join(this.#dir, entry);
        if (statSync(path).mtimeMs < cutoff) {
          rmSync(path, { force: true });
          removed += 1;
        }
      }
    } catch (err) {
      this.#logger.debug('Screenshot pruning failed', { error: String(err) });
    }

    if (removed > 0) this.#logger.info('Pruned old screenshots', { removed, retentionDays });
    return removed;
  }

  /** @returns {string} The screenshot directory. */
  get directory() {
    return this.#dir;
  }
}

/**
 * Make a string safe for use in a filename.
 *
 * @param {string} text
 * @returns {string}
 */
function slugify(text) {
  return String(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'capture';
}
