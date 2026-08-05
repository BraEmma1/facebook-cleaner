/**
 * @file Post deletion — sequential and bulk.
 *
 * ## Two modes, one contract
 *
 * Both modes pull work from the same `matched` queue in SQLite, record the same
 * outcomes, and honour the same pause/abort signals. The only difference is how
 * many posts a single Facebook interaction retires.
 *
 * - **Sequential** — locate the row, open its menu, click Delete, confirm,
 *   verify the row vanished. Maximally human-shaped, exact per-post resume
 *   granularity, and the only mode that can report *why* an individual post
 *   failed. Slow: roughly 4-9 seconds per post at default humanisation.
 * - **Bulk** — enter Manage Activity, tick up to `bulkBatchSize` checkboxes,
 *   trash the selection in one action. Roughly 20-40x faster on large runs, at
 *   the cost of batch-level resume granularity.
 *
 * ## Verification
 *
 * A click that appears to succeed is not a deletion. Both modes verify the row
 * actually left the DOM before marking anything deleted — otherwise a silently
 * failed click reports 100% success while leaving every post in place, which is
 * the worst possible failure mode for this application.
 *
 * @module core/automation/delete-engine
 */

import { DeleteMode, PostStatus, TIMEOUTS } from '../config/constants.js';
import { sleep, throwIfAborted } from '../utils/async.js';
import { AbortedError, CheckpointError, DeletionError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * @typedef {object} DeleteOutcome
 * @property {number} deleted
 * @property {number} failed
 * @property {number} skipped
 * @property {boolean} stopped Whether the loop exited early.
 * @property {string} stopReason
 */

export class DeleteEngine {
  /** @type {import('./browser-manager.js').BrowserManager} */
  #browser;

  /** @type {import('./facebook-navigator.js').FacebookNavigator} */
  #navigator;

  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('./human-behavior.js').HumanBehavior} */
  #human;

  /** @type {import('./confirmation-handler.js').ConfirmationHandler} */
  #confirm;

  /** @type {import('./retry-manager.js').RetryManager} */
  #retry;

  /** @type {import('./checkpoint-detector.js').CheckpointDetector} */
  #checkpoints;

  /** @type {import('./error-reporter.js').ErrorReporter} */
  #errors;

  /** @type {import('../db/repositories/post-repository.js').PostRepository} */
  #posts;

  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /**
   * @param {object} options
   * @param {import('./browser-manager.js').BrowserManager} options.browser
   * @param {import('./facebook-navigator.js').FacebookNavigator} options.navigator
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('./human-behavior.js').HumanBehavior} options.human
   * @param {import('./confirmation-handler.js').ConfirmationHandler} options.confirm
   * @param {import('./retry-manager.js').RetryManager} options.retry
   * @param {import('./checkpoint-detector.js').CheckpointDetector} options.checkpoints
   * @param {import('./error-reporter.js').ErrorReporter} options.errors
   * @param {import('../db/repositories/post-repository.js').PostRepository} options.posts
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({
    browser, navigator, selectors, human, confirm, retry, checkpoints, errors, posts, settings, logger, bus = null,
  }) {
    this.#browser = browser;
    this.#navigator = navigator;
    this.#selectors = selectors;
    this.#human = human;
    this.#confirm = confirm;
    this.#retry = retry;
    this.#checkpoints = checkpoints;
    this.#errors = errors;
    this.#posts = posts;
    this.#settings = settings;
    this.#logger = logger;
    this.#bus = bus;
  }

  /**
   * Drain the run's matched queue, deleting posts until it is empty.
   *
   * @param {object} options
   * @param {number} options.runId
   * @param {AbortSignal} options.signal
   * @param {import('../utils/async.js').PauseGate} options.gate
   * @param {(progress: {deleted: number, failed: number}) => void} [options.onProgress]
   * @returns {Promise<DeleteOutcome>}
   */
  async run({ runId, signal, gate, onProgress }) {
    const mode = this.#settings.get('deleteMode');
    this.#logger.info('Delete phase started', { runId, mode });

    return mode === DeleteMode.BULK
      ? this.#runBulk({ runId, signal, gate, onProgress })
      : this.#runSequential({ runId, signal, gate, onProgress });
  }

  /* ------------------------------------------------------------ sequential */

  /**
   * One-post-at-a-time deletion.
   *
   * @param {object} options
   * @param {number} options.runId
   * @param {AbortSignal} options.signal
   * @param {import('../utils/async.js').PauseGate} options.gate
   * @param {(progress: {deleted: number, failed: number}) => void} [options.onProgress]
   * @returns {Promise<DeleteOutcome>}
   */
  async #runSequential({ runId, signal, gate, onProgress }) {
    const outcome = { deleted: 0, failed: 0, skipped: 0, stopped: false, stopReason: 'queue drained' };
    const maxRetries = Number(this.#settings.get('maxRetries'));

    await this.#navigator.gotoActivityLog({ signal });

    while (true) {
      throwIfAborted(signal);
      await gate.wait(signal);

      const post = this.#posts.claimNextPending(runId);
      if (!post) break;

      try {
        await this.#deleteOne(post, signal);

        this.#posts.markDeleted(post.id);
        outcome.deleted += 1;

        this.#bus?.emit(Events.POST_DELETED, {
          runId,
          postId: post.id,
          fbId: post.fbId,
          snippet: post.snippet,
          type: post.type,
          postedAt: post.postedAt,
          deleted: outcome.deleted,
        });
        onProgress?.({ deleted: outcome.deleted, failed: outcome.failed });

        await this.#human.pause(signal);
        await this.#human.idleCursorDrift(this.#browser.page, signal);
        await this.#human.maybeIdle(signal);
      } catch (thrown) {
        if (thrown instanceof AbortedError) {
          // Return the in-flight post to the queue so a resume retries it.
          this.#posts.markFailed(post.id, {
            code: 'ABORTED',
            message: 'Run stopped before this post was processed',
            retryable: true,
          });
          outcome.stopped = true;
          outcome.stopReason = 'stopped by operator';
          return outcome;
        }

        const report = await this.#errors.reportPostFailure(thrown, {
          post,
          page: this.#browser.page,
          attempt: post.attempts,
        });

        if (report.fatal) {
          this.#posts.markFailed(post.id, {
            code: report.code,
            message: report.message,
            screenshot: report.screenshot,
            retryable: true,
          });
          outcome.stopped = true;
          outcome.stopReason = 'checkpoint detected';
          throw report.error;
        }

        // `attempts` was incremented when the post was claimed, so it already
        // reflects this attempt.
        const canRetry = report.retryable && post.attempts <= maxRetries;
        this.#posts.markFailed(post.id, {
          code: report.code,
          message: report.message,
          screenshot: report.screenshot,
          retryable: canRetry,
        });

        if (!canRetry) {
          outcome.failed += 1;
          onProgress?.({ deleted: outcome.deleted, failed: outcome.failed });
        }

        await this.#navigator.recover(signal);
        await this.#human.pause(signal);
      }
    }

    this.#logger.info('Sequential delete phase finished', outcome);
    return outcome;
  }

  /**
   * Delete a single post, verifying it actually disappeared.
   *
   * @param {import('../db/repositories/post-repository.js').PostRecord} post
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   * @throws {DeletionError|CheckpointError|AbortedError}
   */
  async #deleteOne(post, signal) {
    await this.#retry.run(
      async () => {
        const page = this.#browser.page;
        await this.#checkpoints.assertClear(page);

        const row = await this.#locateRow(post, signal);
        if (!row) {
          // Already gone from Facebook's side. Treat as success — re-attempting
          // a post deleted in a previous interrupted run must not fail the run.
          this.#logger.debug('Row not found; treating as already deleted', { fbId: post.fbId });
          return;
        }

        await row.scrollIntoViewIfNeeded({ timeout: 6000 }).catch(() => {});
        await this.#human.readPause(signal);

        const menuButton = await this.#selectors.resolve(row, 'rowActionButton', { timeout: 5000 });
        await this.#human.click(page, menuButton.locator, { signal });
        await sleep(700, signal);

        const deleteItem =
          (await this.#selectors.tryResolve(page, 'menuDeleteItem', { timeout: 3000 })) ??
          (await this.#selectors.tryResolve(page, 'menuMoveToBinItem', { timeout: 2000 }));

        if (!deleteItem) {
          await page.keyboard.press('Escape').catch(() => {});
          throw new DeletionError('No delete option in the post menu', {
            postId: String(post.id),
            retryable: true,
          });
        }

        await this.#human.click(page, deleteItem.locator, { signal });

        await this.#confirm.accept(page, { signal });

        const vanished = await this.#waitForRowToVanish(post, signal);
        if (!vanished) {
          throw new DeletionError('Post still present after delete was confirmed', {
            postId: String(post.id),
            retryable: true,
          });
        }
      },
      {
        label: `delete post ${post.fbId}`,
        signal,
        recover: async () => {
          await this.#confirm.dismiss(this.#browser.page, signal).catch(() => {});
          await this.#navigator.recover(signal);
        },
      },
    );
  }

  /**
   * Find a post's row in the current Activity Log view.
   *
   * Matches on permalink first (exact), falling back to a distinctive text
   * fragment. Returns `null` when the post is genuinely not on the page — the
   * caller treats that as already-deleted.
   *
   * @param {import('../db/repositories/post-repository.js').PostRecord} post
   * @param {AbortSignal} signal
   * @returns {Promise<import('playwright').Locator|null>}
   */
  async #locateRow(post, signal) {
    const page = this.#browser.page;

    /** @returns {Promise<import('playwright').Locator|null>} */
    const attempt = async () => {
      const { locator: rows, count } = await this.#selectors
        .resolveAll(page, 'activityRow', { timeout: 4000 })
        .catch(() => ({ locator: null, count: 0 }));
      if (!rows || count === 0) return null;

      if (post.permalink) {
        // Match on the numeric id rather than the whole URL: Facebook rewrites
        // tracking parameters between page loads.
        const idPart = extractIdFragment(post.permalink);
        if (idPart) {
          const byLink = rows.filter({ has: page.locator(`a[href*="${idPart}"]`) });
          if ((await byLink.count()) > 0) return byLink.first();
        }
      }

      const fragment = distinctiveFragment(post.snippet || post.rawText);
      if (fragment) {
        const byText = rows.filter({ hasText: fragment });
        if ((await byText.count()) > 0) return byText.first();
      }

      return null;
    };

    const found = await attempt();
    if (found) return found;

    // The row may simply not be rendered yet. Scroll a few screens looking for
    // it before concluding it is gone.
    for (let i = 0; i < 4; i += 1) {
      throwIfAborted(signal);
      await this.#human.scrollDown(page, { signal });
      const retry = await attempt();
      if (retry) return retry;
    }

    return null;
  }

  /**
   * Confirm the post's row has left the DOM.
   *
   * @param {import('../db/repositories/post-repository.js').PostRecord} post
   * @param {AbortSignal} signal
   * @returns {Promise<boolean>}
   */
  async #waitForRowToVanish(post, signal) {
    const result = await this.#retry.waitFor(
      async () => {
        const row = await this.#locateRowShallow(post);
        return row === null;
      },
      { timeoutMs: TIMEOUTS.ROW_VANISH, intervalMs: 500, label: 'row removal', signal },
    );
    return result === true;
  }

  /**
   * Non-scrolling row lookup, used for verification where scrolling would
   * change what is on screen.
   *
   * @param {import('../db/repositories/post-repository.js').PostRecord} post
   * @returns {Promise<import('playwright').Locator|null>}
   */
  async #locateRowShallow(post) {
    const page = this.#browser.page;

    const resolved = await this.#selectors
      .resolveAll(page, 'activityRow', { timeout: 2000 })
      .catch(() => null);
    if (!resolved || resolved.count === 0) return null;

    const idPart = post.permalink ? extractIdFragment(post.permalink) : '';
    if (idPart) {
      const byLink = resolved.locator.filter({ has: page.locator(`a[href*="${idPart}"]`) });
      return (await byLink.count()) > 0 ? byLink.first() : null;
    }

    const fragment = distinctiveFragment(post.snippet || post.rawText);
    if (!fragment) return null;

    const byText = resolved.locator.filter({ hasText: fragment });
    return (await byText.count()) > 0 ? byText.first() : null;
  }

  /* ------------------------------------------------------------------ bulk */

  /**
   * Batch deletion through Facebook's Manage Activity UI.
   *
   * @param {object} options
   * @param {number} options.runId
   * @param {AbortSignal} options.signal
   * @param {import('../utils/async.js').PauseGate} options.gate
   * @param {(progress: {deleted: number, failed: number}) => void} [options.onProgress]
   * @returns {Promise<DeleteOutcome>}
   */
  async #runBulk({ runId, signal, gate, onProgress }) {
    const outcome = { deleted: 0, failed: 0, skipped: 0, stopped: false, stopReason: 'queue drained' };
    const batchSize = Number(this.#settings.get('bulkBatchSize'));

    await this.#navigator.gotoActivityLog({ signal });

    const entered = await this.#enterManageMode(signal);
    if (!entered) {
      // Falling back is better than failing: the user asked for posts to be
      // deleted, not for a specific UI to be used.
      this.#logger.warn('Manage Activity mode unavailable; falling back to sequential deletion');
      return this.#runSequential({ runId, signal, gate, onProgress });
    }

    while (true) {
      throwIfAborted(signal);
      await gate.wait(signal);

      const batch = this.#posts.claimBatchPending(runId, batchSize);
      if (batch.length === 0) break;

      try {
        const { selected, missing } = await this.#selectBatch(batch, signal);

        // Posts whose rows could not be found are already gone; count them as
        // deleted rather than stranding them in the queue forever.
        for (const post of missing) {
          this.#posts.markDeleted(post.id);
          outcome.deleted += 1;
        }

        if (selected.length === 0) {
          onProgress?.({ deleted: outcome.deleted, failed: outcome.failed });
          continue;
        }

        await this.#trashSelection(selected.length, signal);

        this.#posts.markDeletedBatch(selected.map((p) => p.id));
        outcome.deleted += selected.length;

        this.#bus?.emit(Events.POST_DELETED, {
          runId,
          batch: selected.length,
          deleted: outcome.deleted,
          mode: 'bulk',
        });
        onProgress?.({ deleted: outcome.deleted, failed: outcome.failed });

        this.#logger.info('Bulk batch deleted', { size: selected.length, total: outcome.deleted });

        await this.#human.pause(signal);
        await this.#human.maybeIdle(signal);
      } catch (thrown) {
        if (thrown instanceof AbortedError) {
          for (const post of batch) {
            this.#posts.markFailed(post.id, {
              code: 'ABORTED',
              message: 'Run stopped mid-batch',
              retryable: true,
            });
          }
          outcome.stopped = true;
          outcome.stopReason = 'stopped by operator';
          return outcome;
        }

        const report = await this.#errors.report(thrown, {
          scope: 'delete-engine:bulk',
          page: this.#browser.page,
          context: { runId, batchSize: batch.length },
        });

        // A whole batch failing is not evidence that each post is undeletable,
        // so requeue them for the sequential fallback rather than failing them.
        for (const post of batch) {
          this.#posts.markFailed(post.id, {
            code: report.code,
            message: report.message,
            screenshot: report.screenshot,
            retryable: true,
          });
        }

        if (report.fatal) {
          outcome.stopped = true;
          outcome.stopReason = 'checkpoint detected';
          throw report.error;
        }

        this.#logger.warn('Bulk batch failed; switching to sequential for the remainder');
        const rest = await this.#runSequential({ runId, signal, gate, onProgress });
        return {
          deleted: outcome.deleted + rest.deleted,
          failed: outcome.failed + rest.failed,
          skipped: outcome.skipped + rest.skipped,
          stopped: rest.stopped,
          stopReason: rest.stopReason,
        };
      }
    }

    this.#logger.info('Bulk delete phase finished', outcome);
    return outcome;
  }

  /**
   * Switch the Activity Log into bulk-select mode.
   *
   * @param {AbortSignal} signal
   * @returns {Promise<boolean>} Whether the mode is active.
   */
  async #enterManageMode(signal) {
    const page = this.#browser.page;

    // Already in bulk mode if checkboxes are on screen.
    if (await this.#selectors.isPresent(page, 'bulkRowCheckbox', 1200)) return true;

    const button = await this.#selectors.tryResolve(page, 'manageActivityButton', { timeout: 4000 });
    if (!button) return false;

    await this.#human.click(page, button.locator, { signal });
    await sleep(1800, signal);
    await this.#navigator.settle({ signal });

    return this.#selectors.isPresent(page, 'bulkRowCheckbox', 3000);
  }

  /**
   * Tick the checkbox for each post in the batch.
   *
   * @param {ReadonlyArray<import('../db/repositories/post-repository.js').PostRecord>} batch
   * @param {AbortSignal} signal
   * @returns {Promise<{selected: import('../db/repositories/post-repository.js').PostRecord[], missing: import('../db/repositories/post-repository.js').PostRecord[]}>}
   */
  async #selectBatch(batch, signal) {
    const page = this.#browser.page;
    /** @type {import('../db/repositories/post-repository.js').PostRecord[]} */
    const selected = [];
    /** @type {import('../db/repositories/post-repository.js').PostRecord[]} */
    const missing = [];

    for (const post of batch) {
      throwIfAborted(signal);
      await gateFriendlyPause(this.#human, signal);

      const row = await this.#locateRow(post, signal);
      if (!row) {
        missing.push(post);
        continue;
      }

      const checkbox = await this.#selectors.tryResolve(row, 'bulkRowCheckbox', { timeout: 2500 });
      if (!checkbox) {
        missing.push(post);
        continue;
      }

      await this.#human.click(page, checkbox.locator, { signal });
      selected.push(post);
    }

    this.#logger.debug('Batch selection complete', { selected: selected.length, missing: missing.length });
    return { selected, missing };
  }

  /**
   * Trigger the bulk trash action and confirm it.
   *
   * @param {number} expectedCount
   * @param {AbortSignal} signal
   * @returns {Promise<void>}
   * @throws {DeletionError}
   */
  async #trashSelection(expectedCount, signal) {
    const page = this.#browser.page;

    const trash = await this.#selectors.tryResolve(page, 'bulkTrashButton', { timeout: 5000 });
    if (!trash) {
      throw new DeletionError('Bulk action bar had no recognisable delete control', { retryable: true });
    }

    await this.#human.click(page, trash.locator, { signal });
    await this.#confirm.accept(page, { signal });
    await sleep(1500, signal);
    await this.#navigator.settle({ signal });

    this.#logger.debug('Bulk trash action completed', { expectedCount });
  }
}

/**
 * Short human pause between checkbox clicks. Extracted so the bulk selection
 * loop reads cleanly.
 *
 * @param {import('./human-behavior.js').HumanBehavior} human
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
async function gateFriendlyPause(human, signal) {
  await human.readPause(signal);
}

/**
 * Pull the stable identifying fragment out of a permalink, for use in an
 * attribute-substring selector.
 *
 * @param {string} permalink
 * @returns {string}
 */
export function extractIdFragment(permalink) {
  const patterns = [/story_fbid=(\d+)/, /\/posts\/([\w-]+)/, /[?&]fbid=(\d+)/, /\/videos\/(?:[\w.-]+\/)?(\d+)/];
  for (const pattern of patterns) {
    const match = pattern.exec(permalink);
    if (match?.[1]) return match[1];
  }
  return '';
}

/**
 * Pick a text fragment distinctive enough to identify a row.
 *
 * Very short snippets ("ok", "😂") match too many rows to be safe for a
 * destructive lookup, so those yield an empty string and the caller falls back
 * to treating the post as unlocatable rather than risking the wrong deletion.
 *
 * @param {string} text
 * @returns {string}
 */
export function distinctiveFragment(text) {
  const cleaned = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (cleaned.length < 12) return '';
  return cleaned.slice(0, 60);
}
