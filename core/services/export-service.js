/**
 * @file CSV export for posts and logs.
 *
 * Rows are streamed from SQLite and written incrementally rather than joined in
 * memory, so exporting a 10,000-post run costs a constant few hundred kilobytes
 * instead of building one enormous string.
 *
 * @module core/services/export-service
 */

import { createWriteStream, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { POST_TYPE_LABELS } from '../config/constants.js';
import { escapeCsvField } from '../utils/csv.js';
import { formatDateTime, isoTimestamp } from '../utils/time.js';

/** Column layout for post exports. */
const POST_COLUMNS = Object.freeze([
  { key: 'postedAt', label: 'Posted At', format: (v) => formatDateTime(v) },
  { key: 'type', label: 'Type', format: (v) => POST_TYPE_LABELS[v] ?? v },
  { key: 'status', label: 'Status' },
  { key: 'snippet', label: 'Snippet' },
  { key: 'permalink', label: 'URL' },
  { key: 'deletedAt', label: 'Deleted At', format: (v) => formatDateTime(v) },
  { key: 'discoveredAt', label: 'Discovered At', format: (v) => formatDateTime(v) },
  { key: 'attempts', label: 'Attempts' },
  { key: 'matchReason', label: 'Match Reason' },
  { key: 'skipReason', label: 'Skip Reason' },
  { key: 'errorCode', label: 'Error Code' },
  { key: 'errorMessage', label: 'Error' },
  { key: 'fbId', label: 'Facebook ID' },
]);

/** Column layout for log exports. */
const LOG_COLUMNS = Object.freeze([
  { key: 'at', label: 'Timestamp', format: (v) => isoTimestamp(v) },
  { key: 'level', label: 'Level' },
  { key: 'scope', label: 'Scope' },
  { key: 'message', label: 'Message' },
  { key: 'data', label: 'Data', format: (v) => (v ? JSON.stringify(v) : '') },
  { key: 'screenshot', label: 'Screenshot' },
  { key: 'runId', label: 'Run' },
]);

/** Statuses included by each export kind. */
const KIND_STATUSES = Object.freeze({
  deleted: ['deleted'],
  discovered: ['discovered', 'matched', 'deleting', 'deleted', 'skipped', 'failed'],
  failed: ['failed'],
  all: [],
});

export class ExportService {
  /** @type {import('../db/repositories/post-repository.js').PostRepository} */
  #posts;

  /** @type {import('../db/repositories/event-repository.js').EventRepository} */
  #events;

  /** @type {string} */
  #exportDir;

  /** @type {import('./logger.js').Logger} */
  #logger;

  /**
   * @param {object} options
   * @param {import('../db/repositories/post-repository.js').PostRepository} options.posts
   * @param {import('../db/repositories/event-repository.js').EventRepository} options.events
   * @param {string} options.exportDir
   * @param {import('./logger.js').Logger} options.logger
   */
  constructor({ posts, events, exportDir, logger }) {
    this.#posts = posts;
    this.#events = events;
    this.#exportDir = exportDir;
    this.#logger = logger;
    if (!existsSync(this.#exportDir)) mkdirSync(this.#exportDir, { recursive: true });
  }

  /**
   * Export posts or logs to a CSV file.
   *
   * @param {object} options Validated by `exportSchema`.
   * @param {string} options.kind One of `deleted`, `discovered`, `failed`, `logs`, `all`.
   * @param {number|null} [options.runId]
   * @param {string} [options.destination] Full path; defaults to the export dir.
   * @returns {Promise<{path: string, rows: number}>}
   */
  async export({ kind, runId = null, destination = '' }) {
    const path = destination || join(this.#exportDir, this.#defaultFilename(kind, runId));

    const rows =
      kind === 'logs'
        ? await this.#writeCsv(path, LOG_COLUMNS, this.#events.iterate(runId))
        : await this.#writeCsv(path, POST_COLUMNS, this.#posts.iterate(runId, KIND_STATUSES[kind] ?? []));

    this.#logger.info('Export complete', { kind, runId, path, rows });
    return { path, rows };
  }

  /**
   * Stream rows into a CSV file.
   *
   * @param {string} path
   * @param {ReadonlyArray<{key: string, label: string, format?: (v: unknown) => unknown}>} columns
   * @param {Iterable<Record<string, unknown>>} source
   * @returns {Promise<number>} Rows written.
   */
  #writeCsv(path, columns, source) {
    return new Promise((resolve, reject) => {
      const stream = createWriteStream(path, { encoding: 'utf8' });
      let count = 0;

      stream.on('error', reject);
      stream.on('finish', () => resolve(count));

      // UTF-8 BOM so Excel on Windows renders non-ASCII post text correctly.
      stream.write('﻿');
      stream.write(`${columns.map((c) => escapeCsvField(c.label)).join(',')}\r\n`);

      try {
        for (const row of source) {
          const line = columns
            .map((col) => escapeCsvField(col.format ? col.format(row[col.key]) : row[col.key]))
            .join(',');
          stream.write(`${line}\r\n`);
          count += 1;
        }
        stream.end();
      } catch (err) {
        stream.destroy();
        reject(err);
      }
    });
  }

  /**
   * Build a descriptive default filename.
   *
   * @param {string} kind
   * @param {number|null} runId
   * @returns {string}
   */
  #defaultFilename(kind, runId) {
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:]/g, '-');
    const scope = runId === null ? 'all-runs' : `run-${runId}`;
    return `fbcleaner_${kind}_${scope}_${stamp}.csv`;
  }

  /** @returns {string} The default export directory. */
  get directory() {
    return this.#exportDir;
  }
}
