/**
 * @file Centralised error handling for the automation layer.
 *
 * One place decides, for any thrown value: what kind of failure is this, does it
 * warrant a screenshot, does it get persisted against the post, and should the
 * run continue? Scattering those decisions across the engine is how "one bad
 * post kills the whole run" bugs happen.
 *
 * @module core/automation/error-reporter
 */

import { AbortedError, CheckpointError, toAppError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * @typedef {object} ErrorReport
 * @property {import('../utils/errors.js').AppError} error
 * @property {string} code
 * @property {string} message
 * @property {boolean} retryable
 * @property {boolean} fatal Whether the run must stop.
 * @property {string|null} screenshot
 */

export class ErrorReporter {
  /** @type {import('./screenshot-service.js').ScreenshotService} */
  #screenshots;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /**
   * @param {object} options
   * @param {import('./screenshot-service.js').ScreenshotService} options.screenshots
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({ screenshots, logger, bus = null }) {
    this.#screenshots = screenshots;
    this.#logger = logger;
    this.#bus = bus;
  }

  /**
   * Normalise, log, and optionally screenshot a failure.
   *
   * @param {unknown} thrown
   * @param {object} options
   * @param {string} options.scope Where it happened, e.g. `'delete-engine'`.
   * @param {import('playwright').Page} [options.page] Captured when present.
   * @param {Record<string, unknown>} [options.context]
   * @param {boolean} [options.screenshot] Force capture on/off.
   * @returns {Promise<ErrorReport>}
   */
  async report(thrown, { scope, page = null, context = {}, screenshot = undefined }) {
    const error = toAppError(thrown, `Failure in ${scope}`);

    // An operator-initiated stop is a normal control-flow signal, not a fault.
    // Reporting it as an error floods the log with noise on every stop.
    if (error instanceof AbortedError) {
      this.#logger.info('Run aborted by operator', { scope });
      return { error, code: error.code, message: error.message, retryable: false, fatal: true, screenshot: null };
    }

    const isCheckpoint = error instanceof CheckpointError;
    const shouldCapture = screenshot ?? (page !== null);

    /** @type {string|null} */
    let shotPath = null;
    if (shouldCapture && page) {
      shotPath = isCheckpoint
        ? await this.#screenshots.captureCheckpoint(page, { scope, ...context })
        : await this.#screenshots.captureFailure(page, `${scope}-${error.code}`, context);
    }

    this.#logger.error(
      `${scope}: ${error.message}`,
      { code: error.code, retryable: error.retryable, ...error.context, ...context },
      shotPath,
    );

    this.#bus?.emit(isCheckpoint ? Events.CHECKPOINT_DETECTED : Events.RUN_FAILED, {
      scope,
      code: error.code,
      message: error.message,
      screenshot: shotPath,
      ...context,
    });

    return {
      error,
      code: error.code,
      message: error.message,
      retryable: error.retryable,
      fatal: isCheckpoint,
      screenshot: shotPath,
    };
  }

  /**
   * Report a per-post failure. Distinguished from {@link ErrorReporter#report}
   * because these are expected in normal operation — a handful of posts in a
   * 10,000-post run will always resist deletion — and must never be fatal
   * unless the underlying error is a checkpoint.
   *
   * @param {unknown} thrown
   * @param {object} options
   * @param {import('../db/repositories/post-repository.js').PostRecord} options.post
   * @param {import('playwright').Page} [options.page]
   * @param {number} [options.attempt]
   * @returns {Promise<ErrorReport>}
   */
  async reportPostFailure(thrown, { post, page = null, attempt = 1 }) {
    const report = await this.report(thrown, {
      scope: 'delete-engine',
      page,
      context: { postId: post.id, fbId: post.fbId, permalink: post.permalink, attempt },
    });

    if (!(report.error instanceof AbortedError)) {
      this.#bus?.emit(Events.POST_FAILED, {
        postId: post.id,
        fbId: post.fbId,
        snippet: post.snippet,
        code: report.code,
        message: report.message,
        screenshot: report.screenshot,
        attempt,
      });
    }

    return report;
  }
}
