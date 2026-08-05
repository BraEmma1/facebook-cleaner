/**
 * @file Run orchestration.
 *
 * The single entry point for everything the UI can ask the engine to do, and
 * the only place that knows the order of operations:
 *
 * ```
 *   launch → authenticate → discover → filter → preview → [confirm] → delete
 * ```
 *
 * ## Why a state machine
 *
 * Pause, Emergency Stop, checkpoint interruption, and resume-after-crash can
 * all arrive at any moment, from a different thread of control than the one
 * doing the work. Encoding the legal transitions in one table — and refusing
 * illegal ones loudly — is what stops "stop pressed during the confirm dialog"
 * from becoming an unreproducible bug.
 *
 * ## Cancellation model
 *
 * - **Emergency Stop** aborts an `AbortController`; every `sleep` and loop
 *   checkpoint in the engine observes it and unwinds immediately.
 * - **Pause** closes a {@link PauseGate}; workers park at the next post
 *   boundary, mid-post work always finishes so no post is left half-deleted.
 *
 * @module core/services/run-controller
 */

import { RunState, TERMINAL_RUN_STATES } from '../config/constants.js';
import { PauseGate } from '../utils/async.js';
import { AbortedError, AppError, CheckpointError, ValidationError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';
import { filterSchema, validate } from '../config/schemas.js';

/**
 * Legal state transitions. Anything not listed is rejected.
 *
 * @type {Readonly<Record<string, ReadonlyArray<string>>>}
 */
const TRANSITIONS = Object.freeze({
  [RunState.IDLE]: [RunState.LAUNCHING],
  [RunState.LAUNCHING]: [RunState.AUTHENTICATING, RunState.FAILED, RunState.IDLE],
  [RunState.AUTHENTICATING]: [RunState.DISCOVERING, RunState.FAILED, RunState.CHECKPOINT, RunState.IDLE],
  [RunState.DISCOVERING]: [
    RunState.PREVIEW_READY, RunState.DELETING, RunState.PAUSED,
    RunState.STOPPING, RunState.FAILED, RunState.CHECKPOINT, RunState.COMPLETED,
  ],
  [RunState.PREVIEW_READY]: [RunState.DELETING, RunState.COMPLETED, RunState.STOPPING, RunState.IDLE, RunState.FAILED],
  [RunState.DELETING]: [
    RunState.PAUSED, RunState.STOPPING, RunState.COMPLETED,
    RunState.FAILED, RunState.CHECKPOINT,
  ],
  [RunState.PAUSED]: [RunState.DELETING, RunState.DISCOVERING, RunState.STOPPING, RunState.FAILED],
  [RunState.STOPPING]: [RunState.COMPLETED, RunState.FAILED, RunState.IDLE],
  [RunState.COMPLETED]: [RunState.IDLE],
  [RunState.FAILED]: [RunState.IDLE],
  [RunState.CHECKPOINT]: [RunState.IDLE],
});

/** How often a progress snapshot is published while working. */
const PROGRESS_INTERVAL_MS = 800;

export class RunController {
  /** @type {string} */
  #state = RunState.IDLE;

  /** @type {number|null} */
  #runId = null;

  /** @type {AbortController|null} */
  #abort = null;

  /** @type {PauseGate} */
  #gate = new PauseGate();

  /** @type {NodeJS.Timeout|null} */
  #progressTimer = null;

  /** @type {Promise<void>|null} Guards against concurrent runs. */
  #active = null;

  /** @type {Record<string, any>} */
  #deps;

  /**
   * @param {object} deps
   * @param {import('../automation/browser-manager.js').BrowserManager} deps.browser
   * @param {import('../automation/session-manager.js').SessionManager} deps.session
   * @param {import('../automation/facebook-navigator.js').FacebookNavigator} deps.navigator
   * @param {import('../automation/activity-log-scanner.js').ActivityLogScanner} deps.scanner
   * @param {import('../automation/delete-engine.js').DeleteEngine} deps.deleteEngine
   * @param {import('../automation/selector-resolver.js').SelectorResolver} deps.selectors
   * @param {import('../automation/error-reporter.js').ErrorReporter} deps.errors
   * @param {import('../db/repositories/run-repository.js').RunRepository} deps.runs
   * @param {import('../db/repositories/post-repository.js').PostRepository} deps.posts
   * @param {FilterServiceLike} deps.filters
   * @param {import('./stats-service.js').StatsService} deps.stats
   * @param {import('../config/settings-store.js').SettingsStore} deps.settings
   * @param {import('./logger.js').Logger} deps.logger
   * @param {import('../utils/event-bus.js').EventBus} deps.bus
   */
  constructor(deps) {
    this.#deps = deps;
  }

  /** @returns {string} The current run state. */
  get state() {
    return this.#state;
  }

  /** @returns {number|null} The active run's id. */
  get runId() {
    return this.#runId;
  }

  /** @returns {boolean} Whether a run is in flight. */
  get isBusy() {
    return this.#active !== null;
  }

  /**
   * Start a run.
   *
   * Resolves when the run reaches a terminal state or parks at
   * `PREVIEW_READY` awaiting confirmation.
   *
   * @param {object} options
   * @param {Record<string, any>} options.filter
   * @param {boolean} [options.dryRun]
   * @param {number|null} [options.resumeRunId]
   * @returns {Promise<{runId: number, state: string}>}
   * @throws {ValidationError} If a run is already active.
   */
  async start({ filter, dryRun = false, resumeRunId = null }) {
    if (this.isBusy) {
      throw new ValidationError('A run is already in progress', { state: this.#state });
    }

    const validated = validate(filterSchema, filter, 'filter');
    const promise = this.#execute({ filter: validated, dryRun, resumeRunId });

    this.#active = promise.then(
      () => undefined,
      () => undefined,
    );

    try {
      await promise;
    } finally {
      this.#active = null;
    }

    return { runId: /** @type {number} */ (this.#runId), state: this.#state };
  }

  /**
   * Proceed from a preview into actual deletion.
   *
   * @returns {Promise<{runId: number, state: string}>}
   * @throws {ValidationError} If no preview is awaiting confirmation.
   */
  async confirmAndDelete() {
    if (this.#state !== RunState.PREVIEW_READY) {
      throw new ValidationError('No preview is awaiting confirmation', { state: this.#state });
    }
    if (this.isBusy) {
      throw new ValidationError('A run is already in progress', { state: this.#state });
    }

    const runId = /** @type {number} */ (this.#runId);
    const run = this.#deps.runs.findById(runId);
    if (!run) throw new ValidationError('Run not found', { runId });
    if (run.dryRun) throw new ValidationError('Dry runs cannot delete posts', { runId });

    const promise = this.#executeDeletePhase(runId);
    this.#active = promise.then(
      () => undefined,
      () => undefined,
    );

    try {
      await promise;
    } finally {
      this.#active = null;
    }

    return { runId, state: this.#state };
  }

  /**
   * Park workers at the next safe boundary.
   *
   * @returns {{state: string}}
   */
  pause() {
    if (![RunState.DELETING, RunState.DISCOVERING].includes(this.#state)) {
      throw new ValidationError('Nothing to pause', { state: this.#state });
    }
    this.#gate.pause();
    this.#deps.stats.pause();
    this.#transition(RunState.PAUSED);
    this.#deps.logger.info('Run paused', { runId: this.#runId });
    return { state: this.#state };
  }

  /**
   * Release paused workers.
   *
   * @returns {{state: string}}
   */
  resume() {
    if (this.#state !== RunState.PAUSED) {
      throw new ValidationError('Run is not paused', { state: this.#state });
    }
    // Return to whichever phase was interrupted. `DELETING` is the only phase
    // that can be paused for a meaningful length of time in practice, but
    // discovery is pausable too.
    this.#transition(RunState.DELETING);
    this.#deps.stats.resume();
    this.#gate.resume();
    this.#deps.logger.info('Run resumed', { runId: this.#runId });
    return { state: this.#state };
  }

  /**
   * Emergency Stop: abort every in-flight wait and unwind.
   *
   * @returns {Promise<{state: string}>}
   */
  async stop() {
    if (TERMINAL_RUN_STATES.includes(this.#state) || this.#state === RunState.IDLE) {
      return { state: this.#state };
    }

    this.#deps.logger.warn('Emergency stop requested', { runId: this.#runId });

    if (this.#state !== RunState.STOPPING) this.#transition(RunState.STOPPING);

    // Release parked workers first, otherwise a run paused mid-loop would sit
    // on the gate and never observe the abort.
    this.#gate.cancel(new AbortedError());
    this.#abort?.abort();

    if (this.#active) await this.#active;

    await this.#teardown();
    this.#transition(RunState.COMPLETED);

    return { state: this.#state };
  }

  /**
   * Current progress snapshot.
   *
   * @returns {import('./stats-service.js').ProgressSnapshot & {state: string, runId: number|null}}
   */
  getProgress() {
    const counts = this.#runId === null
      ? { discovered: 0, matched: 0, deleted: 0, skipped: 0, failed: 0 }
      : this.#currentCounts();

    return { ...this.#deps.stats.snapshot(counts), state: this.#state, runId: this.#runId };
  }

  /* --------------------------------------------------------------- internal */

  /**
   * Full run pipeline.
   *
   * @param {object} options
   * @param {Record<string, any>} options.filter
   * @param {boolean} options.dryRun
   * @param {number|null} options.resumeRunId
   * @returns {Promise<void>}
   */
  async #execute({ filter, dryRun, resumeRunId }) {
    const { runs, posts, settings, logger, bus, session, browser, scanner, stats } = this.#deps;

    this.#abort = new AbortController();
    this.#gate = new PauseGate();
    const signal = this.#abort.signal;

    this.#transition(RunState.LAUNCHING);
    stats.start();

    try {
      const resuming = resumeRunId !== null;
      this.#runId = resuming
        ? resumeRunId
        : runs.create({
            dryRun,
            deleteMode: String(settings.get('deleteMode')),
            filter,
            settings: settings.getAll(),
          });

      logger.bindRun(this.#runId);
      logger.info(resuming ? 'Resuming run' : 'Starting run', { runId: this.#runId, dryRun, filter });

      if (resuming) {
        const requeued = posts.requeueInFlight(this.#runId);
        if (requeued > 0) logger.info('Requeued interrupted posts', { requeued });
      }

      this.#startProgressTimer();

      /* --- authenticate ------------------------------------------------- */
      this.#transition(RunState.AUTHENTICATING);
      await this.#authenticate(signal);

      const info = session.info;
      runs.setState(this.#runId, RunState.AUTHENTICATING);
      bus.emit(Events.SESSION_CHANGED, info);

      /* --- discover ----------------------------------------------------- */
      this.#transition(RunState.DISCOVERING);
      runs.setState(this.#runId, RunState.DISCOVERING);

      await scanner.scan({
        runId: this.#runId,
        signal,
        gate: this.#gate,
        maxPosts: Number(settings.get('maxPostsPerRun')),
        maxScrolls: Number(settings.get('scanScrollLimit')),
      });

      /* --- filter ------------------------------------------------------- */
      const matched = this.#applyFilter(this.#runId, filter);
      runs.refreshCounters(this.#runId);

      logger.info('Filtering complete', { matched });

      if (dryRun) {
        this.#finish(RunState.COMPLETED, 'Dry run complete');
        return;
      }

      if (matched === 0) {
        this.#finish(RunState.COMPLETED, 'No posts matched the filter');
        return;
      }

      /* --- confirm or delete -------------------------------------------- */
      if (settings.get('confirmBeforeDelete')) {
        this.#transition(RunState.PREVIEW_READY);
        runs.setState(this.#runId, RunState.PREVIEW_READY);
        this.#stopProgressTimer();
        logger.info('Preview ready; awaiting confirmation', { runId: this.#runId, matched });
        bus.emit(Events.RUN_PROGRESS, this.getProgress());
        return;
      }

      await this.#deletePhase(this.#runId, signal);
    } catch (thrown) {
      await this.#handleRunFailure(thrown, browser);
    } finally {
      this.#stopProgressTimer();
      this.#deps.selectors.persist();
    }
  }

  /**
   * Delete phase entered from an already-confirmed preview.
   *
   * @param {number} runId
   * @returns {Promise<void>}
   */
  async #executeDeletePhase(runId) {
    this.#abort = new AbortController();
    this.#gate = new PauseGate();

    try {
      this.#deps.stats.start();
      this.#startProgressTimer();
      await this.#deletePhase(runId, this.#abort.signal);
    } catch (thrown) {
      await this.#handleRunFailure(thrown, this.#deps.browser);
    } finally {
      this.#stopProgressTimer();
      this.#deps.selectors.persist();
    }
  }

  /**
   * Run the delete engine and settle the run.
   *
   * @param {number} runId
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async #deletePhase(runId, signal) {
    const { runs, deleteEngine, session, logger, stats } = this.#deps;

    this.#transition(RunState.DELETING);
    runs.setState(runId, RunState.DELETING);

    const outcome = await deleteEngine.run({
      runId,
      signal,
      gate: this.#gate,
      onProgress: ({ deleted }) => {
        stats.recordCompletion(Math.max(1, deleted - stats.sampleCount));
      },
    });

    runs.refreshCounters(runId);
    await session.saveStorageState();

    logger.info('Delete phase complete', outcome);
    this.#finish(RunState.COMPLETED, outcome.stopReason);
  }

  /**
   * Restore a saved session, or wait for the user to log in.
   *
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   */
  async #authenticate(signal) {
    const { session, browser, logger } = this.#deps;

    if (session.hasSavedSession()) {
      try {
        await session.restore({ signal });
        return;
      } catch (err) {
        logger.warn('Saved session unusable; manual login required', { error: String(err) });
      }
    }

    if (!browser.isRunning) await browser.launch();
    await session.waitForManualLogin({ signal });
  }

  /**
   * Evaluate every discovered post against the filter and persist the results.
   *
   * Processed in pages so a 10,000-post run does not load every record at once.
   *
   * @param {number} runId
   * @param {Record<string, any>} filter
   * @returns {number} Count matched.
   */
  #applyFilter(runId, filter) {
    const { posts, filters } = this.#deps;
    const pageSize = 500;
    let offset = 0;
    let matched = 0;
    let remainingLimit = Number(filter.limit) || 0;

    while (true) {
      const { rows } = posts.query({
        runId,
        status: ['discovered', 'matched', 'skipped'],
        types: [],
        search: '',
        limit: pageSize,
        offset,
        orderBy: 'posted_at',
        orderDir: 'desc',
      });

      if (rows.length === 0) break;

      // The limit spans pages, so each page is told how much budget is left.
      const pageFilter = remainingLimit > 0 ? { ...filter, limit: remainingLimit } : filter;
      const decisions = filters.matchAll(rows, pageFilter);
      posts.applyMatchDecisions(runId, decisions);

      const pageMatched = decisions.filter((d) => d.matched).length;
      matched += pageMatched;
      if (remainingLimit > 0) remainingLimit = Math.max(0, remainingLimit - pageMatched);

      offset += rows.length;
      if (rows.length < pageSize) break;
    }

    return matched;
  }

  /**
   * Convert a thrown value into a terminal run state.
   *
   * @param {unknown} thrown
   * @param {import('../automation/browser-manager.js').BrowserManager} browser
   * @returns {Promise<void>}
   */
  async #handleRunFailure(thrown, browser) {
    const { runs, logger, errors, bus } = this.#deps;

    if (thrown instanceof AbortedError) {
      logger.info('Run stopped by operator', { runId: this.#runId });
      if (this.#runId !== null) {
        runs.refreshCounters(this.#runId);
        runs.setState(this.#runId, RunState.COMPLETED, {
          errorCode: 'ABORTED',
          errorMessage: 'Stopped by operator',
        });
      }
      this.#transitionForce(RunState.COMPLETED);
      bus.emit(Events.RUN_COMPLETED, { runId: this.#runId, reason: 'stopped by operator' });
      return;
    }

    const report = await errors.report(thrown, {
      scope: 'run-controller',
      page: browser.isRunning ? browser.page : null,
      context: { runId: this.#runId },
    });

    const nextState = thrown instanceof CheckpointError ? RunState.CHECKPOINT : RunState.FAILED;

    if (this.#runId !== null) {
      runs.refreshCounters(this.#runId);
      runs.setState(this.#runId, nextState, { errorCode: report.code, errorMessage: report.message });
    }

    this.#transitionForce(nextState);

    bus.emit(Events.RUN_FAILED, {
      runId: this.#runId,
      state: nextState,
      code: report.code,
      message: report.message,
      screenshot: report.screenshot,
    });
  }

  /**
   * Settle the run into a terminal state and publish the outcome.
   *
   * @param {string} state
   * @param {string} reason
   * @returns {void}
   */
  #finish(state, reason) {
    const { runs, bus, logger } = this.#deps;

    if (this.#runId !== null) {
      runs.refreshCounters(this.#runId);
      runs.setState(this.#runId, state);
    }

    this.#transition(state);
    this.#stopProgressTimer();

    const progress = this.getProgress();
    logger.info('Run finished', { runId: this.#runId, state, reason, ...progress });
    bus.emit(Events.RUN_COMPLETED, { runId: this.#runId, state, reason, ...progress });
  }

  /**
   * Live counts for the active run.
   *
   * @returns {{discovered: number, matched: number, deleted: number, skipped: number, failed: number}}
   */
  #currentCounts() {
    const byStatus = this.#deps.posts.countsByStatus(/** @type {number} */ (this.#runId));
    return {
      discovered: Object.values(byStatus).reduce((a, b) => a + b, 0),
      matched: byStatus.matched + byStatus.deleting + byStatus.deleted + byStatus.failed,
      deleted: byStatus.deleted,
      skipped: byStatus.skipped,
      failed: byStatus.failed,
    };
  }

  /**
   * Apply a state transition, rejecting illegal ones.
   *
   * @param {string} next
   * @returns {void}
   * @throws {AppError} On an illegal transition.
   */
  #transition(next) {
    if (this.#state === next) return;

    const allowed = TRANSITIONS[this.#state] ?? [];
    if (!allowed.includes(next)) {
      throw new AppError(`Illegal state transition ${this.#state} → ${next}`, {
        code: 'ILLEGAL_TRANSITION',
        context: { from: this.#state, to: next, allowed },
      });
    }

    this.#transitionForce(next);
  }

  /**
   * Transition without validation.
   *
   * Used only on failure paths, where refusing to record that the run failed
   * because the transition table disallows it would be strictly worse than
   * recording it.
   *
   * @param {string} next
   * @returns {void}
   */
  #transitionForce(next) {
    const previous = this.#state;
    this.#state = next;
    this.#deps.logger.debug('Run state changed', { from: previous, to: next });
    this.#deps.bus.emit(Events.RUN_STATE_CHANGED, { from: previous, to: next, runId: this.#runId });
  }

  /** @returns {void} */
  #startProgressTimer() {
    this.#stopProgressTimer();
    this.#progressTimer = setInterval(() => {
      try {
        this.#deps.bus.emit(Events.RUN_PROGRESS, this.getProgress());
      } catch (err) {
        this.#deps.logger.debug('Progress publish failed', { error: String(err) });
      }
    }, PROGRESS_INTERVAL_MS);
    this.#progressTimer.unref?.();
  }

  /** @returns {void} */
  #stopProgressTimer() {
    if (!this.#progressTimer) return;
    clearInterval(this.#progressTimer);
    this.#progressTimer = null;
  }

  /**
   * Release browser resources.
   *
   * @returns {Promise<void>}
   */
  async #teardown() {
    try {
      await this.#deps.session.saveStorageState();
    } catch {
      /* best effort */
    }
    await this.#deps.browser.close();
  }

  /**
   * Return the controller to `IDLE` so a new run can start.
   *
   * @returns {Promise<{state: string}>}
   */
  async reset() {
    if (this.isBusy) await this.stop();
    this.#runId = null;
    this.#deps.logger.bindRun(null);
    this.#transitionForce(RunState.IDLE);
    return { state: this.#state };
  }

  /**
   * Close the browser and release the run, without deleting anything further.
   *
   * @returns {Promise<void>}
   */
  async shutdown() {
    if (this.isBusy) await this.stop();
    else await this.#teardown();
    this.#stopProgressTimer();
  }
}

/**
 * @typedef {object} FilterServiceLike
 * @property {(posts: ReadonlyArray<any>, filter: Record<string, any>) => Array<{fbId: string, matched: boolean, reason: string}>} matchAll
 * @property {(post: any, filter: Record<string, any>) => {matched: boolean, reason: string}} match
 */

/** Re-exported so consumers can reason about legal transitions. */
export { TRANSITIONS as RUN_TRANSITIONS };
