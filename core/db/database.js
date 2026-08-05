/**
 * @file SQLite connection management.
 *
 * `better-sqlite3` is synchronous by design. That is the right trade here: the
 * database work is small, indexed, single-writer, and lives in the Electron
 * main process where the only thing it can block is the automation loop — which
 * is already waiting on multi-second human-shaped delays. An async driver would
 * add ceremony and interleaving hazards for no measurable win.
 *
 * @module core/db/database
 */

import Database from 'better-sqlite3';
import { DatabaseError } from '../utils/errors.js';
import { runMigrations, CURRENT_SCHEMA_VERSION } from './migrations.js';

export class DatabaseConnection {
  /** @type {import('better-sqlite3').Database|null} */
  #db = null;

  /** @type {string} */
  #filePath;

  /** @type {import('../services/logger.js').Logger|null} */
  #logger;

  /**
   * @param {object} options
   * @param {string} options.filePath Absolute path, or `':memory:'` for tests.
   * @param {import('../services/logger.js').Logger} [options.logger]
   */
  constructor({ filePath, logger = null }) {
    this.#filePath = filePath;
    this.#logger = logger;
  }

  /**
   * Open the database, apply pragmas, and migrate to the current schema.
   *
   * @returns {import('better-sqlite3').Database}
   * @throws {DatabaseError}
   */
  open() {
    if (this.#db) return this.#db;

    try {
      this.#db = new Database(this.#filePath);

      // WAL lets the UI read counts while the delete loop writes, without
      // either blocking the other.
      this.#db.pragma('journal_mode = WAL');
      // NORMAL trades a vanishingly small durability window (losing the last
      // few writes on OS-level crash) for a large throughput win. Re-scanning
      // a handful of posts is an acceptable worst case.
      this.#db.pragma('synchronous = NORMAL');
      this.#db.pragma('foreign_keys = ON');
      this.#db.pragma('busy_timeout = 5000');
      this.#db.pragma('temp_store = MEMORY');

      const applied = runMigrations(this.#db, this.#logger);
      this.#logger?.info('Database ready', {
        file: this.#filePath,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        migrationsApplied: applied,
      });

      return this.#db;
    } catch (err) {
      throw new DatabaseError(`Could not open database at ${this.#filePath}`, {
        cause: /** @type {Error} */ (err),
        context: { filePath: this.#filePath },
      });
    }
  }

  /**
   * The live handle.
   *
   * @returns {import('better-sqlite3').Database}
   * @throws {DatabaseError} If {@link open} has not been called.
   */
  get handle() {
    if (!this.#db) throw new DatabaseError('Database accessed before open()');
    return this.#db;
  }

  /** @returns {boolean} */
  get isOpen() {
    return this.#db !== null && this.#db.open;
  }

  /**
   * Wrap `fn` in a transaction. Nested calls are safe — `better-sqlite3`
   * promotes inner transactions to savepoints automatically.
   *
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  transaction(fn) {
    return this.handle.transaction(fn)();
  }

  /**
   * Reclaim space and refresh the query planner's statistics. Worth running
   * after a large run retires tens of thousands of rows.
   *
   * @returns {void}
   */
  optimize() {
    if (!this.isOpen) return;
    try {
      this.handle.pragma('wal_checkpoint(TRUNCATE)');
      this.handle.exec('ANALYZE');
      this.handle.exec('VACUUM');
    } catch (err) {
      this.#logger?.warn('Database optimize failed', { error: String(err) });
    }
  }

  /**
   * Close the connection. Idempotent.
   *
   * @returns {void}
   */
  close() {
    if (!this.#db) return;
    try {
      this.#db.pragma('wal_checkpoint(TRUNCATE)');
      this.#db.close();
    } catch (err) {
      this.#logger?.warn('Error closing database', { error: String(err) });
    } finally {
      this.#db = null;
    }
  }
}
