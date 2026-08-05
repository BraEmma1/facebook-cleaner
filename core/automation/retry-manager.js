/**
 * @file Retry with exponential backoff and error-aware recovery.
 *
 * Two rules shape this module:
 *
 * 1. **Never retry a terminal condition.** A CAPTCHA, an aborted run, or a
 *    validation failure will not be fixed by trying again — retrying a
 *    checkpoint in particular actively worsens the account's standing.
 * 2. **Recovery runs between attempts.** Most Playwright failures against
 *    Facebook are caused by something sitting *on top of* the element: a modal,
 *    a toast, a lazy-loaded overlay. Retrying the same click without clearing
 *    that will fail identically. The optional `recover` hook gets a chance
 *    before each subsequent attempt.
 *
 * @module core/automation/retry-manager
 */

import { sleep, throwIfAborted } from '../utils/async.js';
import { AbortedError, CheckpointError, ValidationError, toAppError } from '../utils/errors.js';
import { jitter } from '../utils/random.js';

/**
 * @typedef {object} RetryOptions
 * @property {string} [label] Operation name for logs.
 * @property {number} [maxRetries] Overrides the configured setting.
 * @property {number} [baseDelayMs] Overrides the configured setting.
 * @property {number} [backoffFactor] Overrides the configured setting.
 * @property {AbortSignal} [signal]
 * @property {(error: import('../utils/errors.js').AppError, attempt: number) => Promise<void>|void} [recover]
 *   Invoked before each retry.
 * @property {(error: import('../utils/errors.js').AppError) => boolean} [isRetryable]
 *   Overrides the default retryability decision.
 */

export class RetryManager {
  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /**
   * @param {object} options
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   */
  constructor({ settings, logger }) {
    this.#settings = settings;
    this.#logger = logger;
  }

  /**
   * Run `fn`, retrying on transient failures.
   *
   * @template T
   * @param {(attempt: number) => Promise<T>} fn Receives the 1-based attempt number.
   * @param {RetryOptions} [options]
   * @returns {Promise<T>}
   * @throws {import('../utils/errors.js').AppError} The final failure.
   */
  async run(fn, options = {}) {
    const {
      label = 'operation',
      maxRetries = Number(this.#settings.get('maxRetries')),
      baseDelayMs = Number(this.#settings.get('retryDelayMs')),
      backoffFactor = Number(this.#settings.get('retryBackoffFactor')),
      signal,
      recover,
      isRetryable,
    } = options;

    /** @type {import('../utils/errors.js').AppError|null} */
    let lastError = null;

    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      throwIfAborted(signal);

      try {
        return await fn(attempt);
      } catch (thrown) {
        const error = toAppError(thrown, `${label} failed`);
        lastError = error;

        if (!this.#shouldRetry(error, isRetryable)) {
          this.#logger.debug(`${label}: not retryable`, { code: error.code, attempt });
          throw error;
        }

        if (attempt > maxRetries) break;

        // Exponential backoff with jitter. Jitter matters even for a single
        // client: fixed backoff produces a regular retry cadence that is itself
        // a machine signature.
        const delay = Math.round(jitter(baseDelayMs * backoffFactor ** (attempt - 1), 0.3));

        this.#logger.warn(`${label} failed; retrying`, {
          attempt,
          of: maxRetries + 1,
          code: error.code,
          message: error.message.slice(0, 200),
          retryInMs: delay,
        });

        if (recover) {
          try {
            await recover(error, attempt);
          } catch (recoveryError) {
            // A failed recovery is informative but must not replace the
            // original error, which is the one worth reporting.
            this.#logger.debug(`${label}: recovery hook failed`, { error: String(recoveryError) });
          }
        }

        await sleep(delay, signal);
      }
    }

    this.#logger.error(`${label} exhausted retries`, {
      attempts: maxRetries + 1,
      code: lastError?.code,
      message: lastError?.message,
    });
    throw lastError ?? new Error(`${label} failed`);
  }

  /**
   * Decide whether an error is worth another attempt.
   *
   * @param {import('../utils/errors.js').AppError} error
   * @param {((error: import('../utils/errors.js').AppError) => boolean)} [override]
   * @returns {boolean}
   */
  #shouldRetry(error, override) {
    // Terminal regardless of any override: retrying these is either pointless
    // or harmful.
    if (error instanceof AbortedError) return false;
    if (error instanceof CheckpointError) return false;
    if (error instanceof ValidationError) return false;

    if (override) return override(error);
    return Boolean(error.retryable);
  }

  /**
   * Poll until `predicate` returns truthy.
   *
   * Used where an event-based wait is unavailable — e.g. confirming a row has
   * actually left the DOM after a delete, where Facebook animates the removal
   * and there is no reliable completion event to hook.
   *
   * @template T
   * @param {() => Promise<T>} predicate
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.intervalMs]
   * @param {string} [options.label]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<T|null>} The truthy value, or `null` on timeout.
   */
  async waitFor(predicate, { timeoutMs = 10_000, intervalMs = 400, label = 'condition', signal } = {}) {
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      throwIfAborted(signal);
      try {
        const result = await predicate();
        if (result) return result;
      } catch (err) {
        this.#logger.debug(`waitFor(${label}) predicate threw`, { error: String(err) });
      }
      await sleep(intervalMs, signal);
    }

    this.#logger.debug(`waitFor(${label}) timed out`, { timeoutMs });
    return null;
  }
}
