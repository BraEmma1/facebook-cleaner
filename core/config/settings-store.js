/**
 * @file Persisted operator settings.
 *
 * Wraps `electron-store` behind a narrow interface and runs every read *and*
 * write through Joi. Validating on read matters as much as on write: the JSON
 * file is user-editable and a hand-edited `maxDelayMs: 0` would otherwise turn
 * the humaniser into a rate-limit magnet.
 *
 * @module core/config/settings-store
 */

import { DEFAULT_SETTINGS } from './constants.js';
import { settingsSchema, validate, tryValidate } from './schemas.js';

/**
 * @typedef {object} StoreAdapter Minimal persistence contract, so tests can
 *   substitute an in-memory map for `electron-store`.
 * @property {(key: string) => unknown} get
 * @property {(key: string, value: unknown) => void} set
 * @property {() => void} clear
 */

/** In-memory {@link StoreAdapter}, used by tests and as a fallback. */
export class MemoryStoreAdapter {
  /** @type {Map<string, unknown>} */
  #data = new Map();

  /**
   * @param {string} key
   * @returns {unknown}
   */
  get(key) {
    return this.#data.get(key);
  }

  /**
   * @param {string} key
   * @param {unknown} value
   * @returns {void}
   */
  set(key, value) {
    this.#data.set(key, value);
  }

  /** @returns {void} */
  clear() {
    this.#data.clear();
  }
}

export class SettingsStore {
  /** @type {StoreAdapter} */
  #store;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /** @type {Record<string, unknown>|null} Memoised validated snapshot. */
  #cache = null;

  /**
   * @param {object} options
   * @param {StoreAdapter} options.store Persistence adapter.
   * @param {import('../utils/event-bus.js').EventBus} [options.bus] Emits
   *   `settings:changed` after successful writes.
   */
  constructor({ store, bus = null }) {
    this.#store = store;
    this.#bus = bus;
  }

  /**
   * Current settings, with defaults applied and invalid values repaired.
   *
   * @returns {Record<string, unknown>} A defensive copy.
   */
  getAll() {
    if (this.#cache) return { ...this.#cache };

    const raw = this.#store.get('settings') ?? {};
    const result = tryValidate(settingsSchema, raw);

    if (result.ok) {
      this.#cache = result.value;
    } else {
      // A corrupt file must not brick the app. Fall back to defaults and
      // rewrite so the user's next edit starts from something valid.
      this.#cache = validate(settingsSchema, {}, 'settings');
      this.#store.set('settings', this.#cache);
      this.#bus?.emit('settings:repaired', { error: result.error, details: result.details });
    }

    return { ...this.#cache };
  }

  /**
   * Read a single setting.
   *
   * @param {string} key
   * @returns {unknown}
   */
  get(key) {
    return this.getAll()[key];
  }

  /**
   * Merge a partial update. The merged object is validated as a whole, so
   * cross-field rules (e.g. `maxDelayMs >= minDelayMs`) are enforced even when
   * only one side is being changed.
   *
   * @param {Record<string, unknown>} patch
   * @returns {Record<string, unknown>} The full, validated settings object.
   * @throws {import('../utils/errors.js').ValidationError}
   */
  update(patch) {
    const merged = { ...this.getAll(), ...patch };
    const next = validate(settingsSchema, merged, 'settings');

    this.#store.set('settings', next);
    this.#cache = next;
    this.#bus?.emit('settings:changed', { settings: { ...next }, changed: Object.keys(patch) });

    return { ...next };
  }

  /**
   * Restore factory defaults.
   *
   * @returns {Record<string, unknown>}
   */
  reset() {
    const next = validate(settingsSchema, {}, 'settings');
    this.#store.set('settings', next);
    this.#cache = next;
    this.#bus?.emit('settings:changed', { settings: { ...next }, changed: Object.keys(DEFAULT_SETTINGS) });
    return { ...next };
  }

  /**
   * Drop the memoised snapshot, forcing a re-read on next access.
   *
   * @returns {void}
   */
  invalidate() {
    this.#cache = null;
  }
}
