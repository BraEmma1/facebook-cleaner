/**
 * @file Cancellable async primitives.
 *
 * Every wait in the automation layer must be interruptible: when the operator
 * hits Emergency Stop during a 40-second idle pause, the run has to unwind
 * immediately rather than after the timer expires. `sleep()` therefore always
 * takes an {@link AbortSignal} and rejects on abort.
 *
 * @module core/utils/async
 */

import { AbortedError } from './errors.js';

/**
 * Sleep for `ms`, rejecting immediately if `signal` aborts.
 *
 * @param {number} ms Duration in milliseconds; values below 0 are treated as 0.
 * @param {AbortSignal} [signal]
 * @returns {Promise<void>}
 * @throws {AbortedError} If the signal aborts before the timer fires.
 */
export function sleep(ms, signal) {
  const duration = Math.max(0, Math.round(ms));

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, duration);

    /** Reject and clean up when the operator aborts. */
    function onAbort() {
      clearTimeout(timer);
      reject(new AbortedError());
    }

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Throw if the signal has already aborted. Call at loop tops so long-running
 * iterations bail out promptly between steps.
 *
 * @param {AbortSignal} [signal]
 * @returns {void}
 * @throws {AbortedError}
 */
export function throwIfAborted(signal) {
  if (signal?.aborted) throw new AbortedError();
}

/**
 * Race a promise against a deadline.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {number} ms
 * @param {string} [label] Included in the rejection message.
 * @returns {Promise<T>}
 */
export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Timeout ${ms}ms exceeded waiting for ${label}`)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

/**
 * A latch the operator can open (pause) and close (resume). Workers `await
 * gate.wait(signal)` between units of work; when paused, they park there until
 * resumed or aborted.
 *
 * Chosen over polling a boolean because it makes pause instantaneous at the
 * next checkpoint and costs nothing while running.
 */
export class PauseGate {
  /** @type {boolean} */
  #paused = false;

  /** @type {Array<{resolve: () => void, reject: (e: Error) => void}>} */
  #waiters = [];

  /** @returns {boolean} Whether the gate is currently holding workers. */
  get isPaused() {
    return this.#paused;
  }

  /** Close the gate. Subsequent `wait()` calls block. */
  pause() {
    this.#paused = true;
  }

  /** Open the gate and release everyone waiting. */
  resume() {
    this.#paused = false;
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) w.resolve();
  }

  /**
   * Reject all parked waiters — used when the run is aborted while paused.
   *
   * @param {Error} [error]
   */
  cancel(error = new AbortedError()) {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const w of waiters) w.reject(error);
  }

  /**
   * Resolve immediately if running; otherwise park until resumed or aborted.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  wait(signal) {
    if (signal?.aborted) return Promise.reject(new AbortedError());
    if (!this.#paused) return Promise.resolve();

    return new Promise((resolve, reject) => {
      const waiter = { resolve, reject };
      this.#waiters.push(waiter);

      signal?.addEventListener(
        'abort',
        () => {
          this.#waiters = this.#waiters.filter((w) => w !== waiter);
          reject(new AbortedError());
        },
        { once: true },
      );
    });
  }
}

/**
 * Serialise access to a resource. Playwright `Page` objects are not safe for
 * concurrent use; this keeps interleaved callers (UI-triggered screenshot vs.
 * the delete loop) from stepping on each other.
 */
export class Mutex {
  /** @type {Promise<void>} */
  #tail = Promise.resolve();

  /**
   * Run `fn` once all previously queued work has settled.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T>}
   */
  runExclusive(fn) {
    const result = this.#tail.then(fn, fn);
    // Swallow rejection on the chain itself so one failure doesn't poison the
    // queue; the caller still sees it through `result`.
    this.#tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}
