/**
 * @file End-to-end run orchestration against fake automation collaborators.
 *
 * The real `BrowserManager`/`DeleteEngine` are replaced with fakes, but
 * everything else — SQLite, the filter service, the stats service, the state
 * machine — is the production code. That exercises the wiring that actually
 * breaks (state transitions, resume semantics, counter derivation) without
 * needing a Facebook account.
 *
 * @module tests/integration/run-controller
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RunController } from '../../core/services/run-controller.js';
import { FilterService } from '../../core/services/filter-service.js';
import { StatsService } from '../../core/services/stats-service.js';
import { DatabaseConnection } from '../../core/db/database.js';
import { PostRepository } from '../../core/db/repositories/post-repository.js';
import { RunRepository } from '../../core/db/repositories/run-repository.js';
import { SettingsStore, MemoryStoreAdapter } from '../../core/config/settings-store.js';
import { createNullLogger } from '../../core/services/logger.js';
import { EventBus, Events } from '../../core/utils/event-bus.js';
import { RunState, PostStatus } from '../../core/config/constants.js';
import { CheckpointError, ValidationError } from '../../core/utils/errors.js';
import { sleep } from '../../core/utils/async.js';

/** @type {DatabaseConnection} */
let db;
/** @type {PostRepository} */
let posts;
/** @type {RunRepository} */
let runs;
/** @type {SettingsStore} */
let settings;
/** @type {EventBus} */
let bus;

/**
 * Build a post the fake scanner will "discover".
 *
 * @param {number} index
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function fakePost(index, overrides = {}) {
  return {
    fbId: `fb${index}`,
    permalink: `https://www.facebook.com/x/posts/${index}`,
    postedAt: new Date(2019, index % 12, 1).getTime(),
    snippet: `Discovered post number ${index}`,
    rawText: `Discovered post number ${index}`,
    type: index % 3 === 0 ? 'photo' : 'status',
    discoveredAt: Date.now(),
    ...overrides,
  };
}

/**
 * Assemble a controller with fake automation and real persistence.
 *
 * @param {object} [options]
 * @param {number} [options.postCount]
 * @param {Error} [options.scanError]
 * @param {Error} [options.deleteError]
 * @param {boolean} [options.hasSession]
 * @param {number} [options.deleteDelayMs] Per-post delay, for pause/stop tests.
 * @returns {Record<string, any>}
 */
function buildController({
  postCount = 10,
  scanError = null,
  deleteError = null,
  hasSession = true,
  deleteDelayMs = 0,
} = {}) {
  const logger = createNullLogger();

  const scanner = {
    scan: vi.fn(async ({ runId, signal }) => {
      if (scanError) throw scanError;
      const batch = Array.from({ length: postCount }, (_, i) => fakePost(i));
      posts.insertDiscoveredBatch(runId, batch);
      if (signal?.aborted) throw new Error('aborted');
      return { discovered: batch.length, seen: batch.length, passes: 1, reachedEnd: true, stopReason: 'end' };
    }),
  };

  const deleteEngine = {
    run: vi.fn(async ({ runId, signal, gate, onProgress }) => {
      const outcome = { deleted: 0, failed: 0, skipped: 0, stopped: false, stopReason: 'queue drained' };

      while (true) {
        if (signal?.aborted) {
          outcome.stopped = true;
          outcome.stopReason = 'stopped by operator';
          return outcome;
        }
        await gate.wait(signal);

        const post = posts.claimNextPending(runId);
        if (!post) break;

        if (deleteDelayMs > 0) await sleep(deleteDelayMs, signal);

        if (deleteError) {
          posts.markFailed(post.id, { code: 'X', message: deleteError.message, retryable: false });
          outcome.failed += 1;
          if (deleteError instanceof CheckpointError) throw deleteError;
        } else {
          posts.markDeleted(post.id);
          outcome.deleted += 1;
        }
        onProgress?.({ deleted: outcome.deleted, failed: outcome.failed });
      }

      return outcome;
    }),
  };

  const session = {
    info: { authenticated: true, displayName: 'Test User', accountId: '1', savedAt: Date.now() },
    hasSavedSession: () => hasSession,
    restore: vi.fn(async () => session.info),
    waitForManualLogin: vi.fn(async () => session.info),
    saveStorageState: vi.fn(async () => true),
    loadStorageState: () => ({}),
  };

  const browser = {
    isRunning: true,
    page: /** @type {any} */ ({ isClosed: () => false, url: () => 'https://facebook.com' }),
    launch: vi.fn(async () => browser.page),
    close: vi.fn(async () => {}),
  };

  const controller = new RunController({
    browser,
    session,
    navigator: { recover: vi.fn(async () => {}) },
    scanner,
    deleteEngine,
    selectors: { persist: vi.fn() },
    errors: {
      report: vi.fn(async (thrown) => ({
        error: thrown,
        code: thrown?.code ?? 'UNEXPECTED_ERROR',
        message: thrown?.message ?? 'unknown',
        retryable: false,
        fatal: thrown instanceof CheckpointError,
        screenshot: null,
      })),
    },
    runs,
    posts,
    filters: new FilterService(),
    stats: new StatsService(),
    settings,
    logger,
    bus,
  });

  return { controller, scanner, deleteEngine, session, browser };
}

beforeEach(() => {
  db = new DatabaseConnection({ filePath: ':memory:' });
  db.open();
  posts = new PostRepository({ db });
  runs = new RunRepository({ db });
  bus = new EventBus();
  settings = new SettingsStore({ store: new MemoryStoreAdapter(), bus });
  settings.update({ confirmBeforeDelete: false, minDelayMs: 250, maxDelayMs: 300 });
});

afterEach(() => {
  db.close();
});

describe('RunController — happy path', () => {
  it('runs discover → filter → delete to completion', async () => {
    const { controller, scanner, deleteEngine } = buildController({ postCount: 10 });

    const result = await controller.start({ filter: {} });

    expect(scanner.scan).toHaveBeenCalledTimes(1);
    expect(deleteEngine.run).toHaveBeenCalledTimes(1);
    expect(result.state).toBe(RunState.COMPLETED);

    const run = runs.findById(result.runId);
    expect(run.state).toBe(RunState.COMPLETED);
    expect(run.deletedCount).toBe(10);
  });

  it('applies the filter before deleting', async () => {
    const { controller } = buildController({ postCount: 12 });

    // Every third fixture post is a photo: 0, 3, 6, 9 of 0-11.
    const result = await controller.start({ filter: { types: ['photo'] } });

    const counts = posts.countsByStatus(result.runId);
    expect(counts.deleted).toBe(4);
    expect(counts.skipped).toBe(8);
  });

  it('honours a filter limit', async () => {
    const { controller } = buildController({ postCount: 20 });
    const result = await controller.start({ filter: { limit: 5 } });
    expect(posts.countsByStatus(result.runId).deleted).toBe(5);
  });

  it('emits progress and completion events', async () => {
    const { controller } = buildController({ postCount: 5 });
    /** @type {string[]} */
    const seen = [];
    bus.onAny((_payload, envelope) => seen.push(envelope.type));

    await controller.start({ filter: {} });

    expect(seen).toContain(Events.RUN_STATE_CHANGED);
    expect(seen).toContain(Events.RUN_COMPLETED);
  });

  it('completes immediately when nothing matches', async () => {
    const { controller, deleteEngine } = buildController({ postCount: 5 });

    // Fixtures are all 2019; 2005 is a valid year that matches nothing.
    const result = await controller.start({ filter: { years: [2005] } });

    expect(result.state).toBe(RunState.COMPLETED);
    expect(deleteEngine.run).not.toHaveBeenCalled();
  });
});

describe('RunController — dry run', () => {
  it('discovers and filters but never deletes', async () => {
    const { controller, deleteEngine } = buildController({ postCount: 8 });

    const result = await controller.start({ filter: {}, dryRun: true });

    expect(deleteEngine.run).not.toHaveBeenCalled();
    expect(result.state).toBe(RunState.COMPLETED);
    expect(posts.countsByStatus(result.runId).matched).toBe(8);
    expect(posts.countsByStatus(result.runId).deleted).toBe(0);
  });

  it('refuses to promote a dry run into a deletion', async () => {
    const { controller } = buildController({ postCount: 5 });
    await controller.start({ filter: {}, dryRun: true });
    await expect(controller.confirmAndDelete()).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('RunController — confirmation gate', () => {
  it('parks at preview_ready when confirmation is required', async () => {
    settings.update({ confirmBeforeDelete: true });
    const { controller, deleteEngine } = buildController({ postCount: 6 });

    const result = await controller.start({ filter: {} });

    expect(result.state).toBe(RunState.PREVIEW_READY);
    expect(deleteEngine.run).not.toHaveBeenCalled();
    expect(posts.countsByStatus(result.runId).matched).toBe(6);
  });

  it('deletes only after explicit confirmation', async () => {
    settings.update({ confirmBeforeDelete: true });
    const { controller, deleteEngine } = buildController({ postCount: 6 });

    await controller.start({ filter: {} });
    const result = await controller.confirmAndDelete();

    expect(deleteEngine.run).toHaveBeenCalledTimes(1);
    expect(result.state).toBe(RunState.COMPLETED);
    expect(posts.countsByStatus(result.runId).deleted).toBe(6);
  });

  it('rejects confirmation when no preview is pending', async () => {
    const { controller } = buildController();
    await expect(controller.confirmAndDelete()).rejects.toBeInstanceOf(ValidationError);
  });
});

describe('RunController — pause, resume and stop', () => {
  it('pauses and resumes mid-deletion', async () => {
    const { controller } = buildController({ postCount: 12, deleteDelayMs: 30 });

    const running = controller.start({ filter: {} });
    await sleep(120);

    controller.pause();
    expect(controller.state).toBe(RunState.PAUSED);

    // Pause parks workers at the next post boundary; a post already in flight
    // finishes first, by design, so the count settles one step later.
    await sleep(80);
    const settled = posts.countsByStatus(controller.runId).deleted;

    await sleep(150);
    expect(posts.countsByStatus(controller.runId).deleted).toBe(settled);
    expect(settled).toBeLessThan(12);

    controller.resume();
    await running;

    expect(controller.state).toBe(RunState.COMPLETED);
    expect(posts.countsByStatus(controller.runId).deleted).toBe(12);
  });

  it('rejects pausing when nothing is running', () => {
    const { controller } = buildController();
    expect(() => controller.pause()).toThrow(ValidationError);
  });

  it('rejects resuming when not paused', () => {
    const { controller } = buildController();
    expect(() => controller.resume()).toThrow(ValidationError);
  });

  it('stops mid-run and leaves the rest of the queue intact', async () => {
    const { controller, browser } = buildController({ postCount: 40, deleteDelayMs: 20 });

    const running = controller.start({ filter: {} });
    await sleep(120);
    await controller.stop();
    await running;

    const counts = posts.countsByStatus(controller.runId);
    expect(counts.deleted).toBeGreaterThan(0);
    expect(counts.deleted).toBeLessThan(40);
    expect(browser.close).toHaveBeenCalled();
  });

  it('releases a paused run when stopped', async () => {
    const { controller } = buildController({ postCount: 40, deleteDelayMs: 20 });

    const running = controller.start({ filter: {} });
    await sleep(80);
    controller.pause();
    await sleep(40);

    // Without releasing the gate first, this would hang forever.
    await controller.stop();
    await running;

    expect(controller.state).toBe(RunState.COMPLETED);
  });

  it('is a no-op when stopping an idle controller', async () => {
    const { controller } = buildController();
    await expect(controller.stop()).resolves.toMatchObject({ state: RunState.IDLE });
  });
});

describe('RunController — failure handling', () => {
  it('records a scan failure as a failed run', async () => {
    const { controller } = buildController({ scanError: new Error('activity log unavailable') });

    await controller.start({ filter: {} });

    expect(controller.state).toBe(RunState.FAILED);
    expect(runs.findById(controller.runId).state).toBe(RunState.FAILED);
  });

  it('enters the checkpoint state when Facebook demands verification', async () => {
    const { controller } = buildController({
      postCount: 5,
      deleteError: new CheckpointError('captcha', { kind: 'captcha' }),
    });

    await controller.start({ filter: {} });

    expect(controller.state).toBe(RunState.CHECKPOINT);
    expect(runs.findById(controller.runId).state).toBe(RunState.CHECKPOINT);
  });

  it('publishes a failure event with the error code', async () => {
    /** @type {any[]} */
    const failures = [];
    bus.on(Events.RUN_FAILED, (payload) => failures.push(payload));

    const { controller } = buildController({ scanError: new Error('boom') });
    await controller.start({ filter: {} });

    expect(failures.length).toBeGreaterThan(0);
    expect(failures.at(-1).message).toContain('boom');
  });

  it('refuses to start a second concurrent run', async () => {
    const { controller } = buildController({ postCount: 30, deleteDelayMs: 20 });

    const running = controller.start({ filter: {} });
    await sleep(50);

    await expect(controller.start({ filter: {} })).rejects.toBeInstanceOf(ValidationError);

    await controller.stop();
    await running;
  });

  it('rejects an invalid filter before creating a run', async () => {
    const { controller, scanner } = buildController();
    await expect(controller.start({ filter: { keyword: '([', keywordMode: 'regex' } })).rejects.toBeInstanceOf(
      ValidationError,
    );
    expect(scanner.scan).not.toHaveBeenCalled();
  });
});

describe('RunController — resume', () => {
  it('requeues in-flight posts and finishes the remainder', async () => {
    const { controller } = buildController({ postCount: 10 });

    // Simulate a crash: a run left with some deleted and one stuck in flight.
    const runId = runs.create({ dryRun: false, deleteMode: 'sequential', filter: {}, settings: {} });
    posts.insertDiscoveredBatch(runId, Array.from({ length: 10 }, (_, i) => fakePost(i)));
    posts.applyMatchDecisions(
      runId,
      Array.from({ length: 10 }, (_, i) => ({ fbId: `fb${i}`, matched: true, reason: 'ok' })),
    );
    posts.markDeleted(posts.claimNextPending(runId).id);
    posts.claimNextPending(runId); // left in `deleting`

    expect(posts.countsByStatus(runId).deleting).toBe(1);

    await controller.start({ filter: {}, resumeRunId: runId });

    const counts = posts.countsByStatus(runId);
    expect(counts.deleting).toBe(0);
    expect(counts.deleted).toBe(10);
  });

  it('does not create a new run row when resuming', async () => {
    const { controller } = buildController({ postCount: 3 });
    const runId = runs.create({ dryRun: false, deleteMode: 'sequential', filter: {}, settings: {} });

    const before = runs.findRecent(100).length;
    await controller.start({ filter: {}, resumeRunId: runId });

    expect(runs.findRecent(100)).toHaveLength(before);
    expect(controller.runId).toBe(runId);
  });
});

describe('RunController — authentication', () => {
  it('restores a saved session when one exists', async () => {
    const { controller, session } = buildController({ postCount: 2, hasSession: true });
    await controller.start({ filter: {} });

    expect(session.restore).toHaveBeenCalled();
    expect(session.waitForManualLogin).not.toHaveBeenCalled();
  });

  it('waits for manual login when there is no saved session', async () => {
    const { controller, session } = buildController({ postCount: 2, hasSession: false });
    await controller.start({ filter: {} });

    expect(session.waitForManualLogin).toHaveBeenCalled();
  });

  it('falls back to manual login when the saved session is stale', async () => {
    const { controller, session } = buildController({ postCount: 2, hasSession: true });
    session.restore.mockRejectedValueOnce(new Error('session expired'));

    await controller.start({ filter: {} });

    expect(session.waitForManualLogin).toHaveBeenCalled();
    expect(controller.state).toBe(RunState.COMPLETED);
  });
});

describe('RunController — state machine', () => {
  it('starts idle', () => {
    expect(buildController().controller.state).toBe(RunState.IDLE);
  });

  it('returns to idle on reset', async () => {
    const { controller } = buildController({ postCount: 2 });
    await controller.start({ filter: {} });
    await controller.reset();

    expect(controller.state).toBe(RunState.IDLE);
    expect(controller.runId).toBeNull();
  });

  it('allows a new run after reset', async () => {
    const { controller } = buildController({ postCount: 2 });
    await controller.start({ filter: {} });
    await controller.reset();

    await expect(controller.start({ filter: {} })).resolves.toMatchObject({ state: RunState.COMPLETED });
  });

  it('reports a coherent progress snapshot', async () => {
    const { controller } = buildController({ postCount: 6 });
    await controller.start({ filter: {} });

    const progress = controller.getProgress();
    expect(progress).toMatchObject({ state: RunState.COMPLETED, deleted: 6, remaining: 0 });
    expect(progress.percent).toBe(100);
  });

  it('shuts down cleanly', async () => {
    const { controller, browser } = buildController({ postCount: 2 });
    await controller.start({ filter: {} });
    await controller.shutdown();

    expect(browser.close).toHaveBeenCalled();
  });
});
