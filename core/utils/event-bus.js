/**
 * @file Typed, synchronous event bus.
 *
 * This is the seam that keeps automation logic independent of the UI: the
 * engine emits domain events and never imports Electron. The IPC layer
 * subscribes and forwards to the renderer; tests subscribe and assert.
 *
 * Deliberately not Node's `EventEmitter`: that treats `'error'` specially by
 * rethrowing when unhandled, which would kill the main process on a routine
 * per-post failure.
 *
 * @module core/utils/event-bus
 */

/**
 * @typedef {object} EventEnvelope
 * @property {string} type Event name.
 * @property {unknown} payload Event data (must be structured-cloneable).
 * @property {number} at Epoch milliseconds when emitted.
 */

/**
 * @callback EventListener
 * @param {unknown} payload
 * @param {EventEnvelope} envelope
 * @returns {void}
 */

export class EventBus {
  /** @type {Map<string, Set<EventListener>>} */
  #listeners = new Map();

  /** @type {Set<EventListener>} */
  #wildcards = new Set();

  /** @type {(scope: string, err: Error) => void} */
  #onListenerError;

  /**
   * @param {object} [options]
   * @param {(scope: string, err: Error) => void} [options.onListenerError]
   *   Invoked when a subscriber throws. Defaults to `console.error`. A throwing
   *   listener must never abort delivery to the others.
   */
  constructor({ onListenerError } = {}) {
    this.#onListenerError = onListenerError ?? ((scope, err) => {
      console.error(`[EventBus] listener for "${scope}" threw:`, err);
    });
  }

  /**
   * Subscribe to one event type.
   *
   * @param {string} type
   * @param {EventListener} listener
   * @returns {() => void} Unsubscribe function.
   */
  on(type, listener) {
    if (!this.#listeners.has(type)) this.#listeners.set(type, new Set());
    this.#listeners.get(type).add(listener);
    return () => this.off(type, listener);
  }

  /**
   * Subscribe to a single occurrence.
   *
   * @param {string} type
   * @param {EventListener} listener
   * @returns {() => void} Unsubscribe function.
   */
  once(type, listener) {
    const wrapped = (payload, envelope) => {
      this.off(type, wrapped);
      listener(payload, envelope);
    };
    return this.on(type, wrapped);
  }

  /**
   * Subscribe to every event. Used by the IPC forwarder and the log recorder.
   *
   * @param {EventListener} listener
   * @returns {() => void} Unsubscribe function.
   */
  onAny(listener) {
    this.#wildcards.add(listener);
    return () => this.#wildcards.delete(listener);
  }

  /**
   * Remove a specific subscription.
   *
   * @param {string} type
   * @param {EventListener} listener
   * @returns {void}
   */
  off(type, listener) {
    const set = this.#listeners.get(type);
    if (!set) return;
    set.delete(listener);
    if (set.size === 0) this.#listeners.delete(type);
  }

  /**
   * Publish an event. Delivery is synchronous and exception-isolated.
   *
   * @param {string} type
   * @param {unknown} [payload]
   * @returns {void}
   */
  emit(type, payload = undefined) {
    /** @type {EventEnvelope} */
    const envelope = { type, payload, at: Date.now() };

    for (const listener of this.#listeners.get(type) ?? []) {
      try {
        listener(payload, envelope);
      } catch (err) {
        this.#onListenerError(type, /** @type {Error} */ (err));
      }
    }

    for (const listener of this.#wildcards) {
      try {
        listener(payload, envelope);
      } catch (err) {
        this.#onListenerError('*', /** @type {Error} */ (err));
      }
    }
  }

  /**
   * Drop every subscription. Called during shutdown.
   *
   * @returns {void}
   */
  removeAll() {
    this.#listeners.clear();
    this.#wildcards.clear();
  }

  /**
   * @param {string} type
   * @returns {number} Listener count, excluding wildcards.
   */
  listenerCount(type) {
    return this.#listeners.get(type)?.size ?? 0;
  }
}

/**
 * Canonical event names. Kept as a frozen map so a typo in an emit site becomes
 * an undefined lookup instead of a silently dead channel.
 *
 * @readonly
 * @enum {string}
 */
export const Events = Object.freeze({
  RUN_STATE_CHANGED: 'run:state-changed',
  RUN_PROGRESS: 'run:progress',
  RUN_COMPLETED: 'run:completed',
  RUN_FAILED: 'run:failed',

  DISCOVERY_STARTED: 'discovery:started',
  DISCOVERY_BATCH: 'discovery:batch',
  DISCOVERY_COMPLETED: 'discovery:completed',

  POST_DELETED: 'post:deleted',
  POST_SKIPPED: 'post:skipped',
  POST_FAILED: 'post:failed',

  SESSION_CHANGED: 'session:changed',
  CHECKPOINT_DETECTED: 'checkpoint:detected',

  BROWSER_LAUNCHED: 'browser:launched',
  BROWSER_CLOSED: 'browser:closed',

  SELECTOR_HEALED: 'selector:healed',
  SELECTOR_FAILED: 'selector:failed',

  LOG: 'log:entry',
  SCREENSHOT_CAPTURED: 'screenshot:captured',
});
