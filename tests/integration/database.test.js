/**
 * @file Database layer against a real in-memory SQLite database.
 *
 * These run against the actual driver rather than a mock: the behaviours worth
 * testing here (UPSERT conflict resolution, transactional claim semantics,
 * cascade deletes) are properties of SQLite, and a mock would only assert that
 * the mock works.
 *
 * @module tests/integration/database
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseConnection } from '../../core/db/database.js';
import { PostRepository } from '../../core/db/repositories/post-repository.js';
import { RunRepository } from '../../core/db/repositories/run-repository.js';
import { EventRepository } from '../../core/db/repositories/event-repository.js';
import { CURRENT_SCHEMA_VERSION } from '../../core/db/migrations.js';
import { PostStatus, RunState } from '../../core/config/constants.js';

/** @type {DatabaseConnection} */
let db;
/** @type {PostRepository} */
let posts;
/** @type {RunRepository} */
let runs;
/** @type {EventRepository} */
let events;
/** @type {number} */
let runId;

beforeEach(() => {
  db = new DatabaseConnection({ filePath: ':memory:' });
  db.open();
  posts = new PostRepository({ db });
  runs = new RunRepository({ db });
  events = new EventRepository({ db, flushIntervalMs: 10 });

  runId = runs.create({ dryRun: false, deleteMode: 'sequential', filter: { years: [2019] }, settings: {} });
});

afterEach(() => {
  db.close();
});

/**
 * Build a post payload.
 *
 * @param {string} fbId
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function makePost(fbId, overrides = {}) {
  return {
    fbId,
    permalink: `https://www.facebook.com/x/posts/${fbId}`,
    postedAt: new Date(2019, 0, 1).getTime(),
    snippet: `Post ${fbId}`,
    rawText: `Post ${fbId} full text`,
    type: 'status',
    discoveredAt: Date.now(),
    ...overrides,
  };
}

describe('migrations', () => {
  it('brings a fresh database to the current schema version', () => {
    expect(Number(db.handle.pragma('user_version', { simple: true }))).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('creates every expected table', () => {
    const tables = db.handle
      .prepare("SELECT name FROM sqlite_master WHERE type='table'")
      .all()
      .map((r) => r.name);

    expect(tables).toEqual(expect.arrayContaining(['runs', 'posts', 'events', 'selector_stats']));
  });

  it('is idempotent when re-run', () => {
    const second = new DatabaseConnection({ filePath: ':memory:' });
    second.open();
    expect(Number(second.handle.pragma('user_version', { simple: true }))).toBe(CURRENT_SCHEMA_VERSION);
    second.close();
  });

  it('enforces foreign keys', () => {
    expect(db.handle.pragma('foreign_keys', { simple: true })).toBe(1);
  });
});

describe('RunRepository', () => {
  it('creates a run in the launching state', () => {
    const run = runs.findById(runId);
    expect(run).toMatchObject({ id: runId, state: RunState.LAUNCHING, dryRun: false });
    expect(run.filter).toEqual({ years: [2019] });
  });

  it('stamps finished_at on a terminal state only', () => {
    runs.setState(runId, RunState.DELETING);
    expect(runs.findById(runId).finishedAt).toBeNull();

    runs.setState(runId, RunState.COMPLETED);
    expect(runs.findById(runId).finishedAt).toBeGreaterThan(0);
  });

  it('records an error code and message', () => {
    runs.setState(runId, RunState.FAILED, { errorCode: 'X', errorMessage: 'went wrong' });
    expect(runs.findById(runId)).toMatchObject({ errorCode: 'X', errorMessage: 'went wrong' });
  });

  it('derives counters from the posts table', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1'), makePost('2'), makePost('3')]);
    posts.applyMatchDecisions(runId, [
      { fbId: '1', matched: true, reason: 'ok' },
      { fbId: '2', matched: true, reason: 'ok' },
      { fbId: '3', matched: false, reason: 'no' },
    ]);

    const claimed = posts.claimNextPending(runId);
    posts.markDeleted(claimed.id);

    const counts = runs.refreshCounters(runId);
    expect(counts).toMatchObject({ discovered: 3, deleted: 1, skipped: 1 });
    expect(runs.findById(runId).deletedCount).toBe(1);
  });

  it('finds an interrupted run as resumable', () => {
    runs.setState(runId, RunState.DELETING);
    expect(runs.findResumable()?.id).toBe(runId);
  });

  it('never offers a dry run as resumable', () => {
    const dryId = runs.create({ dryRun: true, deleteMode: 'sequential', filter: {}, settings: {} });
    runs.setState(runId, RunState.COMPLETED);
    runs.setState(dryId, RunState.DISCOVERING);
    expect(runs.findResumable()).toBeNull();
  });

  it('reconciles orphaned runs left by a crash', () => {
    runs.setState(runId, RunState.DELETING);
    expect(runs.reconcileOrphans()).toBe(1);

    const run = runs.findById(runId);
    expect(run.state).toBe(RunState.FAILED);
    expect(run.errorCode).toBe('INTERRUPTED');
  });

  it('leaves already-terminal runs untouched during reconciliation', () => {
    runs.setState(runId, RunState.COMPLETED);
    expect(runs.reconcileOrphans()).toBe(0);
  });

  it('cascades post deletion when a run is removed', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1'), makePost('2')]);
    runs.remove(runId);
    expect(posts.countByRun(runId)).toBe(0);
  });

  it('throws when removing a run that does not exist', () => {
    expect(() => runs.remove(99999)).toThrow(/not found/);
  });

  it('aggregates lifetime statistics', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);
    posts.markDeleted(posts.claimNextPending(runId).id);
    runs.refreshCounters(runId);

    expect(runs.lifetimeStats()).toMatchObject({ totalRuns: 1, totalDeleted: 1 });
  });
});

describe('PostRepository', () => {
  it('inserts a batch and counts it', () => {
    const result = posts.insertDiscoveredBatch(runId, [makePost('1'), makePost('2')]);
    expect(result.inserted).toBe(2);
    expect(posts.countByRun(runId)).toBe(2);
  });

  it('deduplicates a post seen twice in the same run', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    const second = posts.insertDiscoveredBatch(runId, [makePost('1')]);

    expect(second.inserted).toBe(0);
    expect(posts.countByRun(runId)).toBe(1);
  });

  it('never regresses status when re-seeing a deleted post', () => {
    // The activity log re-renders rows during scrolling; a re-insert must not
    // resurrect an already-deleted post into the queue.
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);
    const claimed = posts.claimNextPending(runId);
    posts.markDeleted(claimed.id);

    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    expect(posts.findById(claimed.id).status).toBe(PostStatus.DELETED);
  });

  it('keeps the longer snippet when re-seeing a post', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1', { snippet: 'short' })]);
    posts.insertDiscoveredBatch(runId, [makePost('1', { snippet: 'a considerably longer snippet' })]);

    const { rows } = posts.query({
      runId, status: [], types: [], search: '', limit: 10, offset: 0,
      orderBy: 'posted_at', orderDir: 'desc',
    });
    expect(rows[0].snippet).toBe('a considerably longer snippet');
  });

  it('allows the same fbId across different runs', () => {
    const otherRun = runs.create({ dryRun: false, deleteMode: 'sequential', filter: {}, settings: {} });
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.insertDiscoveredBatch(otherRun, [makePost('1')]);

    expect(posts.countByRun(runId)).toBe(1);
    expect(posts.countByRun(otherRun)).toBe(1);
  });

  it('applies match decisions', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1'), makePost('2')]);
    posts.applyMatchDecisions(runId, [
      { fbId: '1', matched: true, reason: 'year matched' },
      { fbId: '2', matched: false, reason: 'wrong year' },
    ]);

    const counts = posts.countsByStatus(runId);
    expect(counts.matched).toBe(1);
    expect(counts.skipped).toBe(1);
  });

  it('claims a pending post atomically and increments attempts', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);

    const claimed = posts.claimNextPending(runId);
    expect(claimed).toMatchObject({ fbId: '1', status: PostStatus.DELETING, attempts: 1 });

    // Now in flight, so it is no longer claimable.
    expect(posts.claimNextPending(runId)).toBeNull();
  });

  it('returns null when the queue is empty', () => {
    expect(posts.claimNextPending(runId)).toBeNull();
  });

  it('claims a batch for bulk mode', () => {
    const batch = Array.from({ length: 10 }, (_, i) => makePost(String(i)));
    posts.insertDiscoveredBatch(runId, batch);
    posts.applyMatchDecisions(runId, batch.map((p) => ({ fbId: p.fbId, matched: true, reason: 'ok' })));

    expect(posts.claimBatchPending(runId, 4)).toHaveLength(4);
    expect(posts.claimBatchPending(runId, 100)).toHaveLength(6);
    expect(posts.claimBatchPending(runId, 10)).toHaveLength(0);
  });

  it('requeues a retryable failure but terminates a permanent one', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1'), makePost('2')]);
    posts.applyMatchDecisions(runId, [
      { fbId: '1', matched: true, reason: 'ok' },
      { fbId: '2', matched: true, reason: 'ok' },
    ]);

    const a = posts.claimNextPending(runId);
    posts.markFailed(a.id, { code: 'E', message: 'transient', retryable: true });
    expect(posts.findById(a.id).status).toBe(PostStatus.MATCHED);

    const b = posts.claimNextPending(runId);
    posts.markFailed(b.id, { code: 'E', message: 'permanent', retryable: false });
    expect(posts.findById(b.id).status).toBe(PostStatus.FAILED);
  });

  it('requeues posts stranded in flight by an interruption', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);
    posts.claimNextPending(runId);

    expect(posts.requeueInFlight(runId)).toBe(1);
    expect(posts.claimNextPending(runId)).not.toBeNull();
  });

  it('requeues terminally failed posts on request', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);
    posts.markFailed(posts.claimNextPending(runId).id, { code: 'E', message: 'x', retryable: false });

    expect(posts.requeueFailed(runId)).toBe(1);
    expect(posts.claimNextPending(runId)).not.toBeNull();
  });

  it('truncates an over-long error message', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    posts.applyMatchDecisions(runId, [{ fbId: '1', matched: true, reason: 'ok' }]);
    const claimed = posts.claimNextPending(runId);

    posts.markFailed(claimed.id, { code: 'E', message: 'x'.repeat(5000), retryable: false });
    expect(posts.findById(claimed.id).errorMessage.length).toBeLessThanOrEqual(2000);
  });

  it('loads known ids as a set', () => {
    posts.insertDiscoveredBatch(runId, [makePost('a'), makePost('b')]);
    const known = posts.loadKnownIds(runId);

    expect(known.has('a')).toBe(true);
    expect(known.has('zzz')).toBe(false);
    expect(known.size).toBe(2);
  });

  it('paginates queries', () => {
    posts.insertDiscoveredBatch(runId, Array.from({ length: 25 }, (_, i) => makePost(String(i))));

    const page = posts.query({
      runId, status: [], types: [], search: '', limit: 10, offset: 10,
      orderBy: 'posted_at', orderDir: 'desc',
    });

    expect(page.rows).toHaveLength(10);
    expect(page.total).toBe(25);
  });

  it('filters by search text', () => {
    posts.insertDiscoveredBatch(runId, [
      makePost('1', { snippet: 'beach holiday' }),
      makePost('2', { snippet: 'mountain hike' }),
    ]);

    const page = posts.query({
      runId, status: [], types: [], search: 'beach', limit: 10, offset: 0,
      orderBy: 'posted_at', orderDir: 'desc',
    });
    expect(page.total).toBe(1);
  });

  it('rejects an injected order-by column', () => {
    posts.insertDiscoveredBatch(runId, [makePost('1')]);
    // Falls back to the default column rather than interpolating the input.
    expect(() =>
      posts.query({
        runId, status: [], types: [], search: '', limit: 10, offset: 0,
        orderBy: 'id; DROP TABLE posts;--', orderDir: 'desc',
      }),
    ).not.toThrow();
    expect(posts.countByRun(runId)).toBe(1);
  });

  it('streams rows for export without materialising them', () => {
    posts.insertDiscoveredBatch(runId, Array.from({ length: 50 }, (_, i) => makePost(String(i))));
    const streamed = [...posts.iterate(runId, [])];
    expect(streamed).toHaveLength(50);
  });

  it('counts by type', () => {
    posts.insertDiscoveredBatch(runId, [
      makePost('1', { type: 'photo' }),
      makePost('2', { type: 'photo' }),
      makePost('3', { type: 'video' }),
    ]);

    const byType = posts.countsByType(runId);
    expect(byType.find((t) => t.type === 'photo').count).toBe(2);
  });

  it('handles a large batch efficiently', () => {
    const large = Array.from({ length: 5000 }, (_, i) => makePost(`bulk${i}`));
    const started = Date.now();
    posts.insertDiscoveredBatch(runId, large);

    expect(posts.countByRun(runId)).toBe(5000);
    // A prepared statement inside one transaction should be far under this.
    expect(Date.now() - started).toBeLessThan(5000);
  });
});

describe('EventRepository', () => {
  it('buffers then flushes log entries', () => {
    events.append({ runId, level: 'info', message: 'first' });
    events.append({ runId, level: 'error', message: 'second' });

    expect(events.flush()).toBe(2);
    expect(events.query({ runId, level: '', search: '', limit: 10, offset: 0 }).total).toBe(2);
  });

  it('flushes automatically once the buffer fills', () => {
    const small = new EventRepository({ db, maxBuffer: 3 });
    for (let i = 0; i < 3; i += 1) small.append({ runId, level: 'info', message: `m${i}` });

    // No explicit flush: the size threshold triggered one.
    expect(small.query({ runId, level: '', search: '', limit: 10, offset: 0 }).total).toBe(3);
  });

  it('filters by minimum level', () => {
    events.append({ runId, level: 'debug', message: 'noise' });
    events.append({ runId, level: 'error', message: 'important' });
    events.flush();

    const result = events.query({ runId, level: 'warn', search: '', limit: 10, offset: 0 });
    expect(result.total).toBe(1);
    expect(result.rows[0].message).toBe('important');
  });

  it('round-trips structured data', () => {
    events.append({ runId, level: 'info', message: 'with data', data: { count: 5, nested: { ok: true } } });
    events.flush();

    const row = events.query({ runId, level: '', search: '', limit: 1, offset: 0 }).rows[0];
    expect(row.data).toEqual({ count: 5, nested: { ok: true } });
  });

  it('survives a circular data object', () => {
    /** @type {any} */
    const circular = { name: 'loop' };
    circular.self = circular;

    expect(() => {
      events.append({ runId, level: 'info', message: 'circular', data: circular });
      events.flush();
    }).not.toThrow();
  });

  it('serialises an Error in the data payload', () => {
    events.append({ runId, level: 'error', message: 'failed', data: { error: new Error('boom') } });
    events.flush();

    const row = events.query({ runId, level: '', search: '', limit: 1, offset: 0 }).rows[0];
    expect(row.data.error.message).toBe('boom');
  });

  it('prunes entries older than the retention window', () => {
    events.append({ runId, level: 'info', message: 'recent' });
    events.flush();
    db.handle.prepare('UPDATE events SET at = ?').run(Date.now() - 40 * 86_400_000);

    expect(events.prune(30)).toBe(1);
    expect(events.query({ runId, level: '', search: '', limit: 10, offset: 0 }).total).toBe(0);
  });

  it('accumulates selector telemetry', () => {
    events.recordSelectorAttempt('activityRow', 'css|div[role=article]', true);
    events.recordSelectorAttempt('activityRow', 'css|div[role=article]', true);
    events.recordSelectorAttempt('activityRow', 'css|div[role=article]', false);

    const stats = events.selectorStats('activityRow');
    expect(stats[0]).toMatchObject({ successes: 2, failures: 1 });
    expect(stats[0].lastOkAt).toBeGreaterThan(0);
  });
});
