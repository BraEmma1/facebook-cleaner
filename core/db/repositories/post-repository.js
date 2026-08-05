/**
 * @file Persistence for discovered / deleted / skipped posts.
 *
 * This repository is the memory-stability lever for large runs. The engine
 * never holds 10,000 post objects in RAM: the scanner streams batches straight
 * to SQLite, and the delete loop pulls work back out in pages via
 * {@link PostRepository#claimNextPending}.
 *
 * @module core/db/repositories/post-repository
 */

import { PostStatus } from '../../config/constants.js';

/**
 * @typedef {object} PostRecord
 * @property {number} id Local row id.
 * @property {number} runId
 * @property {string} fbId Facebook's identifier, or a synthesised stable hash.
 * @property {string|null} permalink
 * @property {number|null} postedAt Epoch ms.
 * @property {string} snippet Truncated preview text.
 * @property {string} rawText Full scraped row text, used for keyword matching.
 * @property {string} type One of {@link PostType}.
 * @property {string} status One of {@link PostStatus}.
 * @property {string|null} matchReason
 * @property {string|null} skipReason
 * @property {number} attempts
 * @property {number} discoveredAt
 * @property {number|null} deletedAt
 * @property {string|null} errorCode
 * @property {string|null} errorMessage
 * @property {string|null} screenshot
 */

export class PostRepository {
  /** @type {import('../database.js').DatabaseConnection} */
  #db;

  /** @type {Record<string, import('better-sqlite3').Statement>} */
  #stmts = {};

  /**
   * @param {object} options
   * @param {import('../database.js').DatabaseConnection} options.db
   */
  constructor({ db }) {
    this.#db = db;
  }

  /**
   * Lazily prepare and memoise a statement.
   *
   * Preparing once and reusing is the difference between ~2k and ~50k inserts
   * per second on a 10,000-post scan.
   *
   * @param {string} key
   * @param {string} sql
   * @returns {import('better-sqlite3').Statement}
   */
  #stmt(key, sql) {
    if (!this.#stmts[key]) this.#stmts[key] = this.#db.handle.prepare(sql);
    return this.#stmts[key];
  }

  /**
   * Insert a batch of freshly discovered posts inside one transaction.
   *
   * Re-seeing a post within the same run is expected (the Activity Log
   * re-renders rows as you scroll), so conflicts update the mutable descriptive
   * fields but never regress `status` — a post already marked `deleted` must
   * not revert to `discovered`.
   *
   * @param {number} runId
   * @param {ReadonlyArray<Partial<PostRecord>>} posts
   * @returns {{inserted: number, updated: number}}
   */
  insertDiscoveredBatch(runId, posts) {
    if (posts.length === 0) return { inserted: 0, updated: 0 };

    const insert = this.#stmt(
      'insertDiscovered',
      `INSERT INTO posts (run_id, fb_id, permalink, posted_at, snippet, raw_text, type, status, discovered_at)
       VALUES (@runId, @fbId, @permalink, @postedAt, @snippet, @rawText, @type, @status, @discoveredAt)
       ON CONFLICT (run_id, fb_id) DO UPDATE SET
         permalink = COALESCE(excluded.permalink, posts.permalink),
         posted_at = COALESCE(excluded.posted_at, posts.posted_at),
         snippet   = CASE WHEN LENGTH(excluded.snippet) > LENGTH(posts.snippet)
                          THEN excluded.snippet ELSE posts.snippet END,
         raw_text  = CASE WHEN LENGTH(excluded.raw_text) > LENGTH(posts.raw_text)
                          THEN excluded.raw_text ELSE posts.raw_text END,
         type      = CASE WHEN posts.type = 'unknown' THEN excluded.type ELSE posts.type END`,
    );

    const before = this.countByRun(runId);
    const now = Date.now();

    this.#db.transaction(() => {
      for (const post of posts) {
        insert.run({
          runId,
          fbId: post.fbId,
          permalink: post.permalink ?? null,
          postedAt: post.postedAt ?? null,
          snippet: post.snippet ?? '',
          rawText: post.rawText ?? '',
          type: post.type ?? 'unknown',
          status: post.status ?? PostStatus.DISCOVERED,
          discoveredAt: post.discoveredAt ?? now,
        });
      }
    });

    const after = this.countByRun(runId);
    const inserted = after - before;
    return { inserted, updated: posts.length - inserted };
  }

  /**
   * Apply match results to a run's discovered posts.
   *
   * @param {number} runId
   * @param {ReadonlyArray<{fbId: string, matched: boolean, reason: string}>} decisions
   * @returns {void}
   */
  applyMatchDecisions(runId, decisions) {
    const matched = this.#stmt(
      'markMatched',
      `UPDATE posts SET status = 'matched', match_reason = @reason, skip_reason = NULL
        WHERE run_id = @runId AND fb_id = @fbId AND status IN ('discovered','skipped')`,
    );
    const skipped = this.#stmt(
      'markSkippedByFilter',
      `UPDATE posts SET status = 'skipped', skip_reason = @reason
        WHERE run_id = @runId AND fb_id = @fbId AND status IN ('discovered','matched')`,
    );

    this.#db.transaction(() => {
      for (const d of decisions) {
        (d.matched ? matched : skipped).run({ runId, fbId: d.fbId, reason: d.reason });
      }
    });
  }

  /**
   * Atomically take the next post awaiting deletion and mark it in-flight.
   *
   * The read and the status flip happen in one transaction so a crash cannot
   * leave a post that was mid-delete looking like it was never attempted.
   *
   * @param {number} runId
   * @returns {PostRecord|null}
   */
  claimNextPending(runId) {
    return this.#db.transaction(() => {
      const row = this.#stmt(
        'nextPending',
        `SELECT * FROM posts
          WHERE run_id = ? AND status = 'matched'
          ORDER BY posted_at DESC, id ASC
          LIMIT 1`,
      ).get(runId);

      if (!row) return null;

      this.#stmt(
        'markDeleting',
        `UPDATE posts SET status = 'deleting', attempts = attempts + 1 WHERE id = ?`,
      ).run(row.id);

      return mapPost({ ...row, status: PostStatus.DELETING, attempts: row.attempts + 1 });
    });
  }

  /**
   * Claim a batch for bulk deletion.
   *
   * @param {number} runId
   * @param {number} size
   * @returns {PostRecord[]}
   */
  claimBatchPending(runId, size) {
    return this.#db.transaction(() => {
      const rows = this.#stmt(
        'nextPendingBatch',
        `SELECT * FROM posts
          WHERE run_id = ? AND status = 'matched'
          ORDER BY posted_at DESC, id ASC
          LIMIT ?`,
      ).all(runId, size);

      if (rows.length === 0) return [];

      const mark = this.#stmt(
        'markDeletingById',
        `UPDATE posts SET status = 'deleting', attempts = attempts + 1 WHERE id = ?`,
      );
      for (const row of rows) mark.run(row.id);

      return rows.map((r) => mapPost({ ...r, status: PostStatus.DELETING, attempts: r.attempts + 1 }));
    });
  }

  /**
   * Record a successful deletion.
   *
   * @param {number} postId
   * @returns {void}
   */
  markDeleted(postId) {
    this.#stmt(
      'markDeleted',
      `UPDATE posts SET status = 'deleted', deleted_at = ?, error_code = NULL, error_message = NULL WHERE id = ?`,
    ).run(Date.now(), postId);
  }

  /**
   * Record several successful deletions (bulk path).
   *
   * @param {ReadonlyArray<number>} postIds
   * @returns {void}
   */
  markDeletedBatch(postIds) {
    if (postIds.length === 0) return;
    const stmt = this.#stmt(
      'markDeletedById',
      `UPDATE posts SET status = 'deleted', deleted_at = ?, error_code = NULL, error_message = NULL WHERE id = ?`,
    );
    const now = Date.now();
    this.#db.transaction(() => {
      for (const id of postIds) stmt.run(now, id);
    });
  }

  /**
   * Record a failed deletion attempt.
   *
   * @param {number} postId
   * @param {object} options
   * @param {string} options.code
   * @param {string} options.message
   * @param {string|null} [options.screenshot]
   * @param {boolean} [options.retryable] When `true` the post returns to the
   *   `matched` queue for another pass; otherwise it is terminally `failed`.
   * @returns {void}
   */
  markFailed(postId, { code, message, screenshot = null, retryable = false }) {
    this.#stmt(
      'markFailed',
      `UPDATE posts
          SET status = @status, error_code = @code, error_message = @message,
              screenshot = COALESCE(@screenshot, screenshot)
        WHERE id = @postId`,
    ).run({
      postId,
      status: retryable ? PostStatus.MATCHED : PostStatus.FAILED,
      code,
      message: String(message).slice(0, 2000),
      screenshot,
    });
  }

  /**
   * Record a skip.
   *
   * @param {number} postId
   * @param {string} reason
   * @returns {void}
   */
  markSkipped(postId, reason) {
    this.#stmt('markSkipped', `UPDATE posts SET status = 'skipped', skip_reason = ? WHERE id = ?`).run(
      reason,
      postId,
    );
  }

  /**
   * Return posts stranded in `deleting` to the pending queue.
   *
   * Called when resuming an interrupted run: those posts may or may not have
   * been deleted on Facebook's side, and re-attempting is safe (a missing post
   * is treated as already-deleted by the engine) whereas skipping is not.
   *
   * @param {number} runId
   * @returns {number} Rows requeued.
   */
  requeueInFlight(runId) {
    return this.#stmt(
      'requeueInFlight',
      `UPDATE posts SET status = 'matched' WHERE run_id = ? AND status = 'deleting'`,
    ).run(runId).changes;
  }

  /**
   * Return terminally-failed posts to the queue for a manual retry pass.
   *
   * @param {number} runId
   * @returns {number} Rows requeued.
   */
  requeueFailed(runId) {
    return this.#stmt(
      'requeueFailed',
      `UPDATE posts SET status = 'matched', error_code = NULL, error_message = NULL
        WHERE run_id = ? AND status = 'failed'`,
    ).run(runId).changes;
  }

  /**
   * Whether a post id already exists for this run — used by the scanner to skip
   * re-parsing rows it has already ingested.
   *
   * @param {number} runId
   * @param {string} fbId
   * @returns {boolean}
   */
  exists(runId, fbId) {
    const row = this.#stmt(
      'exists',
      'SELECT 1 AS hit FROM posts WHERE run_id = ? AND fb_id = ? LIMIT 1',
    ).get(runId, fbId);
    return Boolean(row);
  }

  /**
   * All Facebook ids seen in a run. Loaded once at scan start so the hot loop
   * does a Set lookup instead of a query per row.
   *
   * @param {number} runId
   * @returns {Set<string>}
   */
  loadKnownIds(runId) {
    const rows = this.#db.handle.prepare('SELECT fb_id FROM posts WHERE run_id = ?').all(runId);
    return new Set(rows.map((r) => r.fb_id));
  }

  /**
   * @param {number} runId
   * @returns {number} Total posts recorded for the run.
   */
  countByRun(runId) {
    return this.#db.handle
      .prepare('SELECT COUNT(*) AS n FROM posts WHERE run_id = ?')
      .get(runId).n;
  }

  /**
   * Status histogram for a run.
   *
   * @param {number} runId
   * @returns {Record<string, number>}
   */
  countsByStatus(runId) {
    const rows = this.#db.handle
      .prepare('SELECT status, COUNT(*) AS n FROM posts WHERE run_id = ? GROUP BY status')
      .all(runId);

    /** @type {Record<string, number>} */
    const out = Object.fromEntries(Object.values(PostStatus).map((s) => [s, 0]));
    for (const row of rows) out[row.status] = row.n;
    return out;
  }

  /**
   * Type histogram for a run, used by the dry-run summary.
   *
   * @param {number} runId
   * @param {string[]} [statuses] Restrict to these statuses.
   * @returns {Array<{type: string, count: number}>}
   */
  countsByType(runId, statuses = []) {
    const clause = statuses.length ? `AND status IN (${statuses.map(() => '?').join(',')})` : '';
    return this.#db.handle
      .prepare(`SELECT type, COUNT(*) AS count FROM posts WHERE run_id = ? ${clause} GROUP BY type ORDER BY count DESC`)
      .all(runId, ...statuses);
  }

  /**
   * Paginated query for the UI tables.
   *
   * @param {object} query Validated by `postQuerySchema`.
   * @param {number|null} query.runId
   * @param {string[]} query.status
   * @param {string[]} query.types
   * @param {string} query.search
   * @param {number} query.limit
   * @param {number} query.offset
   * @param {string} query.orderBy
   * @param {string} query.orderDir
   * @returns {{rows: PostRecord[], total: number}}
   */
  query({ runId, status, types, search, limit, offset, orderBy, orderDir }) {
    const where = [];
    /** @type {unknown[]} */
    const params = [];

    if (runId !== null && runId !== undefined) {
      where.push('run_id = ?');
      params.push(runId);
    }
    if (status?.length) {
      where.push(`status IN (${status.map(() => '?').join(',')})`);
      params.push(...status);
    }
    if (types?.length) {
      where.push(`type IN (${types.map(() => '?').join(',')})`);
      params.push(...types);
    }
    if (search) {
      where.push('(snippet LIKE ? OR raw_text LIKE ?)');
      const like = `%${search}%`;
      params.push(like, like);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    // orderBy/orderDir are constrained to a fixed allow-list by the Joi schema,
    // but re-validate here so this method is safe when called directly.
    const column = ['posted_at', 'discovered_at', 'deleted_at'].includes(orderBy) ? orderBy : 'posted_at';
    const direction = String(orderDir).toLowerCase() === 'asc' ? 'ASC' : 'DESC';

    const total = this.#db.handle
      .prepare(`SELECT COUNT(*) AS n FROM posts ${whereSql}`)
      .get(...params).n;

    const rows = this.#db.handle
      .prepare(
        `SELECT * FROM posts ${whereSql}
          ORDER BY ${column} ${direction} NULLS LAST, id DESC
          LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset)
      .map(mapPost);

    return { rows, total };
  }

  /**
   * Stream every matching row without materialising the whole set — used by CSV
   * export so a 10,000-row export does not spike memory.
   *
   * @param {number|null} runId
   * @param {string[]} statuses
   * @yields {PostRecord}
   * @returns {Generator<PostRecord, void, unknown>}
   */
  *iterate(runId, statuses = []) {
    const where = [];
    /** @type {unknown[]} */
    const params = [];

    if (runId !== null && runId !== undefined) {
      where.push('run_id = ?');
      params.push(runId);
    }
    if (statuses.length) {
      where.push(`status IN (${statuses.map(() => '?').join(',')})`);
      params.push(...statuses);
    }

    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const stmt = this.#db.handle.prepare(
      `SELECT * FROM posts ${whereSql} ORDER BY posted_at DESC NULLS LAST, id DESC`,
    );

    for (const row of stmt.iterate(...params)) {
      yield mapPost(row);
    }
  }

  /**
   * @param {number} postId
   * @returns {PostRecord|null}
   */
  findById(postId) {
    const row = this.#db.handle.prepare('SELECT * FROM posts WHERE id = ?').get(postId);
    return row ? mapPost(row) : null;
  }

  /**
   * Delete every post row for a run. Used by "clear preview" before a re-scan.
   *
   * @param {number} runId
   * @returns {number} Rows removed.
   */
  clearRun(runId) {
    return this.#db.handle.prepare('DELETE FROM posts WHERE run_id = ?').run(runId).changes;
  }
}

/**
 * Map a raw SQLite row to a {@link PostRecord}.
 *
 * @param {Record<string, any>} row
 * @returns {PostRecord}
 */
function mapPost(row) {
  return {
    id: row.id,
    runId: row.run_id,
    fbId: row.fb_id,
    permalink: row.permalink,
    postedAt: row.posted_at,
    snippet: row.snippet,
    rawText: row.raw_text,
    type: row.type,
    status: row.status,
    matchReason: row.match_reason,
    skipReason: row.skip_reason,
    attempts: row.attempts,
    discoveredAt: row.discovered_at,
    deletedAt: row.deleted_at,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    screenshot: row.screenshot,
  };
}
