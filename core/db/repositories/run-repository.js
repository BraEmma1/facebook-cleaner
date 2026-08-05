/**
 * @file Persistence for run records.
 *
 * @module core/db/repositories/run-repository
 */

import { RunState } from '../../config/constants.js';
import { DatabaseError } from '../../utils/errors.js';

/**
 * @typedef {object} RunRecord
 * @property {number} id
 * @property {number} startedAt
 * @property {number|null} finishedAt
 * @property {string} state
 * @property {boolean} dryRun
 * @property {string} deleteMode
 * @property {Record<string, unknown>} filter
 * @property {Record<string, unknown>} settings
 * @property {string|null} accountName
 * @property {string|null} accountId
 * @property {number} discoveredCount
 * @property {number} matchedCount
 * @property {number} deletedCount
 * @property {number} skippedCount
 * @property {number} failedCount
 * @property {string|null} errorCode
 * @property {string|null} errorMessage
 * @property {string|null} scanCursor
 */

export class RunRepository {
  /** @type {import('../database.js').DatabaseConnection} */
  #db;

  /**
   * @param {object} options
   * @param {import('../database.js').DatabaseConnection} options.db
   */
  constructor({ db }) {
    this.#db = db;
  }

  /**
   * Create a run row.
   *
   * @param {object} input
   * @param {boolean} input.dryRun
   * @param {string} input.deleteMode
   * @param {Record<string, unknown>} input.filter
   * @param {Record<string, unknown>} input.settings
   * @param {string|null} [input.accountName]
   * @param {string|null} [input.accountId]
   * @returns {number} The new run id.
   */
  create({ dryRun, deleteMode, filter, settings, accountName = null, accountId = null }) {
    const stmt = this.#db.handle.prepare(`
      INSERT INTO runs (started_at, state, dry_run, delete_mode, filter_json, settings_json, account_name, account_id)
      VALUES (@startedAt, @state, @dryRun, @deleteMode, @filterJson, @settingsJson, @accountName, @accountId)
    `);

    const info = stmt.run({
      startedAt: Date.now(),
      state: RunState.LAUNCHING,
      dryRun: dryRun ? 1 : 0,
      deleteMode,
      filterJson: JSON.stringify(filter ?? {}),
      settingsJson: JSON.stringify(settings ?? {}),
      accountName,
      accountId,
    });

    return Number(info.lastInsertRowid);
  }

  /**
   * Update the run's lifecycle state, stamping `finished_at` on terminal states.
   *
   * @param {number} runId
   * @param {string} state
   * @param {object} [options]
   * @param {string|null} [options.errorCode]
   * @param {string|null} [options.errorMessage]
   * @returns {void}
   */
  setState(runId, state, { errorCode = null, errorMessage = null } = {}) {
    const terminal = [RunState.COMPLETED, RunState.FAILED, RunState.CHECKPOINT].includes(state);

    this.#db.handle
      .prepare(
        `UPDATE runs
            SET state = @state,
                finished_at = CASE WHEN @terminal = 1 THEN @now ELSE finished_at END,
                error_code = COALESCE(@errorCode, error_code),
                error_message = COALESCE(@errorMessage, error_message)
          WHERE id = @runId`,
      )
      .run({ runId, state, terminal: terminal ? 1 : 0, now: Date.now(), errorCode, errorMessage });
  }

  /**
   * Persist the scanner's resume cursor.
   *
   * @param {number} runId
   * @param {string|null} cursor Opaque JSON blob owned by the scanner.
   * @returns {void}
   */
  setScanCursor(runId, cursor) {
    this.#db.handle.prepare('UPDATE runs SET scan_cursor = ? WHERE id = ?').run(cursor, runId);
  }

  /**
   * Recompute the denormalised counters from the `posts` table.
   *
   * Derived rather than incremented: counters that drift from reality are a
   * classic source of "progress bar says 97% forever" bugs, and this is one
   * indexed aggregate query.
   *
   * @param {number} runId
   * @returns {{discovered: number, matched: number, deleted: number, skipped: number, failed: number}}
   */
  refreshCounters(runId) {
    const row = this.#db.handle
      .prepare(
        `SELECT
            COUNT(*)                                                   AS discovered,
            SUM(CASE WHEN status IN ('matched','deleting','deleted','failed') THEN 1 ELSE 0 END) AS matched,
            SUM(CASE WHEN status = 'deleted' THEN 1 ELSE 0 END)        AS deleted,
            SUM(CASE WHEN status = 'skipped' THEN 1 ELSE 0 END)        AS skipped,
            SUM(CASE WHEN status = 'failed'  THEN 1 ELSE 0 END)        AS failed
           FROM posts WHERE run_id = ?`,
      )
      .get(runId);

    const counts = {
      discovered: row?.discovered ?? 0,
      matched: row?.matched ?? 0,
      deleted: row?.deleted ?? 0,
      skipped: row?.skipped ?? 0,
      failed: row?.failed ?? 0,
    };

    this.#db.handle
      .prepare(
        `UPDATE runs SET discovered_count = @discovered, matched_count = @matched,
                          deleted_count = @deleted, skipped_count = @skipped, failed_count = @failed
          WHERE id = @runId`,
      )
      .run({ ...counts, runId });

    return counts;
  }

  /**
   * Fetch one run.
   *
   * @param {number} runId
   * @returns {RunRecord|null}
   */
  findById(runId) {
    const row = this.#db.handle.prepare('SELECT * FROM runs WHERE id = ?').get(runId);
    return row ? mapRun(row) : null;
  }

  /**
   * Most recent runs, newest first.
   *
   * @param {number} [limit]
   * @returns {RunRecord[]}
   */
  findRecent(limit = 25) {
    return this.#db.handle
      .prepare('SELECT * FROM runs ORDER BY started_at DESC LIMIT ?')
      .all(limit)
      .map(mapRun);
  }

  /**
   * The newest run that was interrupted mid-flight and can therefore be resumed.
   *
   * Dry runs are excluded: there is nothing to resume, since they never mutate
   * anything on Facebook.
   *
   * @returns {RunRecord|null}
   */
  findResumable() {
    const row = this.#db.handle
      .prepare(
        `SELECT * FROM runs
          WHERE dry_run = 0
            AND state IN ('discovering','deleting','paused','stopping','launching','authenticating')
          ORDER BY started_at DESC LIMIT 1`,
      )
      .get();
    return row ? mapRun(row) : null;
  }

  /**
   * Mark runs left in a non-terminal state by a crash or force-quit.
   *
   * Called once at startup. Without it, a hard kill leaves a run permanently
   * "deleting" and the resume detector would offer to resume a run whose
   * browser is long gone.
   *
   * @returns {number} Rows affected.
   */
  reconcileOrphans() {
    const info = this.#db.handle
      .prepare(
        `UPDATE runs
            SET state = 'failed',
                finished_at = COALESCE(finished_at, ?),
                error_code = COALESCE(error_code, 'INTERRUPTED'),
                error_message = COALESCE(error_message, 'Application closed before the run finished')
          WHERE state IN ('launching','authenticating','discovering','deleting','stopping')`,
      )
      .run(Date.now());
    return info.changes;
  }

  /**
   * Delete a run and everything cascading from it.
   *
   * @param {number} runId
   * @returns {void}
   * @throws {DatabaseError} If the run does not exist.
   */
  remove(runId) {
    const info = this.#db.handle.prepare('DELETE FROM runs WHERE id = ?').run(runId);
    if (info.changes === 0) throw new DatabaseError(`Run ${runId} not found`, { context: { runId } });
  }

  /**
   * Aggregate lifetime statistics for the dashboard.
   *
   * @returns {{totalRuns: number, totalDeleted: number, totalDiscovered: number, lastRunAt: number|null}}
   */
  lifetimeStats() {
    const row = this.#db.handle
      .prepare(
        `SELECT COUNT(*) AS totalRuns,
                COALESCE(SUM(deleted_count), 0)    AS totalDeleted,
                COALESCE(SUM(discovered_count), 0) AS totalDiscovered,
                MAX(started_at)                    AS lastRunAt
           FROM runs`,
      )
      .get();
    return {
      totalRuns: row?.totalRuns ?? 0,
      totalDeleted: row?.totalDeleted ?? 0,
      totalDiscovered: row?.totalDiscovered ?? 0,
      lastRunAt: row?.lastRunAt ?? null,
    };
  }
}

/**
 * Map a raw SQLite row to a {@link RunRecord}.
 *
 * @param {Record<string, any>} row
 * @returns {RunRecord}
 */
function mapRun(row) {
  return {
    id: row.id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    state: row.state,
    dryRun: Boolean(row.dry_run),
    deleteMode: row.delete_mode,
    filter: safeParse(row.filter_json),
    settings: safeParse(row.settings_json),
    accountName: row.account_name,
    accountId: row.account_id,
    discoveredCount: row.discovered_count,
    matchedCount: row.matched_count,
    deletedCount: row.deleted_count,
    skippedCount: row.skipped_count,
    failedCount: row.failed_count,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    scanCursor: row.scan_cursor,
  };
}

/**
 * Parse JSON without throwing on corrupt columns.
 *
 * @param {string|null} text
 * @returns {Record<string, unknown>}
 */
function safeParse(text) {
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}
