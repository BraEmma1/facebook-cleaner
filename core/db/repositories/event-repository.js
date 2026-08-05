/**
 * @file Persistence for structured log events and selector telemetry.
 *
 * Writes are buffered and flushed on a timer. A verbose run emits thousands of
 * debug lines, and one synchronous INSERT per line would inject unpredictable
 * latency into the middle of humanised timing — which is exactly what the
 * humanisation is trying to avoid.
 *
 * @module core/db/repositories/event-repository
 */

import { LogLevel } from '../../config/constants.js';

/**
 * @typedef {object} EventRecord
 * @property {number} id
 * @property {number|null} runId
 * @property {number|null} postId
 * @property {number} at
 * @property {string} level
 * @property {string} scope
 * @property {string} message
 * @property {Record<string, unknown>|null} data
 * @property {string|null} screenshot
 */

export class EventRepository {
  /** @type {import('../database.js').DatabaseConnection} */
  #db;

  /** @type {Array<Record<string, unknown>>} */
  #buffer = [];

  /** @type {NodeJS.Timeout|null} */
  #timer = null;

  /** @type {number} */
  #flushIntervalMs;

  /** @type {number} */
  #maxBuffer;

  /**
   * @param {object} options
   * @param {import('../database.js').DatabaseConnection} options.db
   * @param {number} [options.flushIntervalMs]
   * @param {number} [options.maxBuffer] Flush immediately once the buffer
   *   reaches this size, bounding memory on a very chatty run.
   */
  constructor({ db, flushIntervalMs = 1000, maxBuffer = 200 }) {
    this.#db = db;
    this.#flushIntervalMs = flushIntervalMs;
    this.#maxBuffer = maxBuffer;
  }

  /**
   * Queue an event for persistence.
   *
   * @param {object} event
   * @param {number|null} [event.runId]
   * @param {number|null} [event.postId]
   * @param {string} event.level
   * @param {string} [event.scope]
   * @param {string} event.message
   * @param {Record<string, unknown>|null} [event.data]
   * @param {string|null} [event.screenshot]
   * @returns {void}
   */
  append({ runId = null, postId = null, level, scope = 'app', message, data = null, screenshot = null }) {
    this.#buffer.push({
      runId,
      postId,
      at: Date.now(),
      level,
      scope,
      message: String(message).slice(0, 4000),
      dataJson: data ? safeStringify(data) : null,
      screenshot,
    });

    if (this.#buffer.length >= this.#maxBuffer) {
      this.flush();
      return;
    }

    if (!this.#timer) {
      this.#timer = setTimeout(() => this.flush(), this.#flushIntervalMs);
      // Do not hold the process open just to flush logs at exit.
      this.#timer.unref?.();
    }
  }

  /**
   * Write buffered events. Safe to call at any time; a no-op when empty.
   *
   * @returns {number} Events written.
   */
  flush() {
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
    if (this.#buffer.length === 0) return 0;

    const batch = this.#buffer;
    this.#buffer = [];

    try {
      const stmt = this.#db.handle.prepare(
        `INSERT INTO events (run_id, post_id, at, level, scope, message, data_json, screenshot)
         VALUES (@runId, @postId, @at, @level, @scope, @message, @dataJson, @screenshot)`,
      );
      this.#db.transaction(() => {
        for (const row of batch) stmt.run(row);
      });
      return batch.length;
    } catch (err) {
      // Logging must never take the run down. Surface on the console and drop.
      console.error('[EventRepository] flush failed:', err);
      return 0;
    }
  }

  /**
   * Paginated log query.
   *
   * @param {object} query Validated by `logQuerySchema`.
   * @param {number|null} query.runId
   * @param {string} query.level Minimum level; empty means all.
   * @param {string} query.search
   * @param {number} query.limit
   * @param {number} query.offset
   * @returns {{rows: EventRecord[], total: number}}
   */
  query({ runId, level, search, limit, offset }) {
    this.flush();

    const where = [];
    /** @type {unknown[]} */
    const params = [];

    if (runId !== null && runId !== undefined) {
      where.push('run_id = ?');
      params.push(runId);
    }
    if (level) {
      const threshold = LogLevel[level] ?? LogLevel.debug;
      const allowed = Object.entries(LogLevel)
        .filter(([, v]) => v >= threshold)
        .map(([k]) => k);
      where.push(`level IN (${allowed.map(() => '?').join(',')})`);
      params.push(...allowed);
    }
    if (search) {
      where.push('(message LIKE ? OR data_json LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';

    const total = this.#db.handle.prepare(`SELECT COUNT(*) AS n FROM events ${whereSql}`).get(...params).n;
    const rows = this.#db.handle
      .prepare(`SELECT * FROM events ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`)
      .all(...params, limit, offset)
      .map(mapEvent);

    return { rows, total };
  }

  /**
   * Stream events for export.
   *
   * @param {number|null} runId
   * @yields {EventRecord}
   * @returns {Generator<EventRecord, void, unknown>}
   */
  *iterate(runId = null) {
    this.flush();
    const sql = runId === null
      ? 'SELECT * FROM events ORDER BY id ASC'
      : 'SELECT * FROM events WHERE run_id = ? ORDER BY id ASC';
    const stmt = this.#db.handle.prepare(sql);
    const cursor = runId === null ? stmt.iterate() : stmt.iterate(runId);
    for (const row of cursor) yield mapEvent(row);
  }

  /**
   * Drop events older than the retention window.
   *
   * @param {number} retentionDays
   * @returns {number} Rows removed.
   */
  prune(retentionDays) {
    const cutoff = Date.now() - retentionDays * 86_400_000;
    return this.#db.handle.prepare('DELETE FROM events WHERE at < ?').run(cutoff).changes;
  }

  /**
   * Record the outcome of a selector strategy attempt.
   *
   * Written directly rather than buffered: the resolver consults these
   * aggregates when ordering its fallback chain, so a stale read would defeat
   * the healing.
   *
   * @param {string} target Selector-pack key.
   * @param {string} strategy Stable strategy signature.
   * @param {boolean} success
   * @returns {void}
   */
  recordSelectorAttempt(target, strategy, success) {
    this.#db.handle
      .prepare(
        `INSERT INTO selector_stats (target, strategy, successes, failures, last_ok_at)
         VALUES (@target, @strategy, @ok, @fail, @lastOk)
         ON CONFLICT (target, strategy) DO UPDATE SET
           successes  = successes + @ok,
           failures   = failures  + @fail,
           last_ok_at = COALESCE(@lastOk, last_ok_at)`,
      )
      .run({
        target,
        strategy,
        ok: success ? 1 : 0,
        fail: success ? 0 : 1,
        lastOk: success ? Date.now() : null,
      });
  }

  /**
   * Aggregate selector telemetry, most-reliable first.
   *
   * @param {string} [target] Restrict to one target.
   * @returns {Array<{target: string, strategy: string, successes: number, failures: number, lastOkAt: number|null}>}
   */
  selectorStats(target = '') {
    const sql = target
      ? 'SELECT * FROM selector_stats WHERE target = ? ORDER BY successes DESC'
      : 'SELECT * FROM selector_stats ORDER BY target ASC, successes DESC';
    const rows = target
      ? this.#db.handle.prepare(sql).all(target)
      : this.#db.handle.prepare(sql).all();

    return rows.map((r) => ({
      target: r.target,
      strategy: r.strategy,
      successes: r.successes,
      failures: r.failures,
      lastOkAt: r.last_ok_at,
    }));
  }

  /**
   * Flush and stop the timer. Called during shutdown.
   *
   * @returns {void}
   */
  dispose() {
    this.flush();
  }
}

/**
 * Map a raw SQLite row to an {@link EventRecord}.
 *
 * @param {Record<string, any>} row
 * @returns {EventRecord}
 */
function mapEvent(row) {
  let data = null;
  if (row.data_json) {
    try {
      data = JSON.parse(row.data_json);
    } catch {
      data = { raw: row.data_json };
    }
  }
  return {
    id: row.id,
    runId: row.run_id,
    postId: row.post_id,
    at: row.at,
    level: row.level,
    scope: row.scope,
    message: row.message,
    data,
    screenshot: row.screenshot,
  };
}

/**
 * Stringify log data, tolerating circular references and Error instances.
 *
 * @param {unknown} value
 * @returns {string}
 */
function safeStringify(value) {
  const seen = new WeakSet();
  try {
    return JSON.stringify(
      value,
      (_key, val) => {
        if (val instanceof Error) {
          return { name: val.name, message: val.message, code: /** @type {any} */ (val).code };
        }
        if (typeof val === 'object' && val !== null) {
          if (seen.has(val)) return '[Circular]';
          seen.add(val);
        }
        if (typeof val === 'bigint') return String(val);
        return val;
      },
      0,
    ).slice(0, 8000);
  } catch {
    return '"[unserialisable]"';
  }
}
