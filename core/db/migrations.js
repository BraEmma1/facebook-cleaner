/**
 * @file Versioned schema migrations.
 *
 * Migrations are an append-only list keyed by `user_version`. Each runs inside
 * a transaction, so a failure leaves the database at its previous version
 * rather than half-migrated.
 *
 * To evolve the schema: append a new entry. Never edit an existing one — a
 * shipped migration has already run on users' machines.
 *
 * @module core/db/migrations
 */

/**
 * @typedef {object} Migration
 * @property {number} version Target `user_version` after this migration.
 * @property {string} name Human-readable label for logs.
 * @property {(db: import('better-sqlite3').Database) => void} up
 */

/** @type {ReadonlyArray<Migration>} */
export const MIGRATIONS = Object.freeze([
  {
    version: 1,
    name: 'initial-schema',
    up(db) {
      db.exec(`
        -- One row per invocation of the engine (dry run or real).
        CREATE TABLE runs (
          id                INTEGER PRIMARY KEY AUTOINCREMENT,
          started_at        INTEGER NOT NULL,
          finished_at       INTEGER,
          state             TEXT    NOT NULL,
          dry_run           INTEGER NOT NULL DEFAULT 0,
          delete_mode       TEXT    NOT NULL DEFAULT 'sequential',
          filter_json       TEXT    NOT NULL DEFAULT '{}',
          settings_json     TEXT    NOT NULL DEFAULT '{}',
          account_name      TEXT,
          account_id        TEXT,
          discovered_count  INTEGER NOT NULL DEFAULT 0,
          matched_count     INTEGER NOT NULL DEFAULT 0,
          deleted_count     INTEGER NOT NULL DEFAULT 0,
          skipped_count     INTEGER NOT NULL DEFAULT 0,
          failed_count      INTEGER NOT NULL DEFAULT 0,
          error_code        TEXT,
          error_message     TEXT,
          -- Scanner resume point: how far the Activity Log had been scrolled.
          scan_cursor       TEXT
        );

        -- One row per post the scanner has ever seen, scoped to a run.
        CREATE TABLE posts (
          id            INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id        INTEGER NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          fb_id         TEXT    NOT NULL,
          permalink     TEXT,
          posted_at     INTEGER,
          snippet       TEXT    NOT NULL DEFAULT '',
          raw_text      TEXT    NOT NULL DEFAULT '',
          type          TEXT    NOT NULL DEFAULT 'unknown',
          status        TEXT    NOT NULL DEFAULT 'discovered',
          match_reason  TEXT,
          skip_reason   TEXT,
          attempts      INTEGER NOT NULL DEFAULT 0,
          discovered_at INTEGER NOT NULL,
          deleted_at    INTEGER,
          error_code    TEXT,
          error_message TEXT,
          screenshot    TEXT,
          UNIQUE (run_id, fb_id)
        );

        CREATE INDEX idx_posts_run_status  ON posts (run_id, status);
        CREATE INDEX idx_posts_posted_at   ON posts (posted_at);
        CREATE INDEX idx_posts_type        ON posts (type);
        CREATE INDEX idx_posts_fb_id       ON posts (fb_id);
        CREATE INDEX idx_posts_deleted_at  ON posts (deleted_at);

        -- Structured log / audit trail.
        CREATE TABLE events (
          id          INTEGER PRIMARY KEY AUTOINCREMENT,
          run_id      INTEGER REFERENCES runs(id) ON DELETE CASCADE,
          post_id     INTEGER REFERENCES posts(id) ON DELETE SET NULL,
          at          INTEGER NOT NULL,
          level       TEXT    NOT NULL,
          scope       TEXT    NOT NULL DEFAULT 'app',
          message     TEXT    NOT NULL,
          data_json   TEXT,
          screenshot  TEXT
        );

        CREATE INDEX idx_events_run   ON events (run_id, id DESC);
        CREATE INDEX idx_events_level ON events (level);
        CREATE INDEX idx_events_at    ON events (at DESC);

        -- Per-strategy success telemetry backing selector self-healing.
        CREATE TABLE selector_stats (
          target      TEXT    NOT NULL,
          strategy    TEXT    NOT NULL,
          successes   INTEGER NOT NULL DEFAULT 0,
          failures    INTEGER NOT NULL DEFAULT 0,
          last_ok_at  INTEGER,
          PRIMARY KEY (target, strategy)
        );
      `);
    },
  },
]);

/** Highest schema version this build understands. */
export const CURRENT_SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

/**
 * Apply every migration newer than the database's current `user_version`.
 *
 * @param {import('better-sqlite3').Database} db
 * @param {import('../services/logger.js').Logger} [logger]
 * @returns {number} Count of migrations applied.
 */
export function runMigrations(db, logger = null) {
  const current = Number(db.pragma('user_version', { simple: true })) || 0;

  if (current > CURRENT_SCHEMA_VERSION) {
    // Downgrade: the file was written by a newer build. Refusing is safer than
    // guessing at forward-compatibility.
    throw new Error(
      `Database schema v${current} is newer than this build supports (v${CURRENT_SCHEMA_VERSION}). ` +
        'Update FB Cleaner or remove the existing database.',
    );
  }

  const pending = MIGRATIONS.filter((m) => m.version > current);
  if (pending.length === 0) return 0;

  for (const migration of pending) {
    logger?.info(`Applying migration v${migration.version}: ${migration.name}`);
    const apply = db.transaction(() => {
      migration.up(db);
      db.pragma(`user_version = ${migration.version}`);
    });
    apply();
  }

  return pending.length;
}
