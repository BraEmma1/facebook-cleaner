/**
 * @file Loading, validating and persisting the selector pack.
 *
 * Precedence: a valid user pack in `userData/` wins; otherwise the shipped
 * default is used. When the user's pack is *older* than the shipped one, any
 * targets it doesn't define are back-filled from the default, so a shipped fix
 * reaches users who once customised an unrelated target.
 *
 * @module core/config/selector-pack-store
 */

import { readFileSync, writeFileSync, existsSync, renameSync } from 'node:fs';
import { cloneDefaultPack, DEFAULT_SELECTOR_PACK } from './default-selector-pack.js';
import { selectorPackSchema, tryValidate, validate } from './schemas.js';

export class SelectorPackStore {
  /** @type {string} */
  #filePath;

  /** @type {import('../services/logger.js').Logger|null} */
  #logger;

  /** @type {Record<string, any>|null} */
  #pack = null;

  /**
   * @param {object} options
   * @param {string} options.filePath Absolute path to the user's pack.
   * @param {import('../services/logger.js').Logger} [options.logger]
   */
  constructor({ filePath, logger = null }) {
    this.#filePath = filePath;
    this.#logger = logger;
  }

  /**
   * The active pack, loading from disk on first access.
   *
   * @returns {Record<string, any>}
   */
  get() {
    if (!this.#pack) this.#pack = this.#load();
    return this.#pack;
  }

  /**
   * Resolve one target definition.
   *
   * @param {string} key
   * @returns {{description: string, strategies: Array<Record<string, any>>}|null}
   */
  getTarget(key) {
    return this.get().targets?.[key] ?? null;
  }

  /**
   * Checkpoint detection signals.
   *
   * @returns {{urlFragments: string[], textFragments: string[]}}
   */
  getCheckpointSignals() {
    return this.get().checkpointSignals ?? { urlFragments: [], textFragments: [] };
  }

  /**
   * A navigation URL override, if the pack defines one.
   *
   * @param {string} key Key from {@link FB_URLS}.
   * @returns {string|null}
   */
  getNavigationOverride(key) {
    return this.get().navigation?.[key] ?? null;
  }

  /**
   * Replace the pack wholesale (used by the Settings UI's import feature).
   *
   * @param {unknown} candidate Untrusted pack object or JSON string.
   * @returns {Record<string, any>} The validated pack.
   * @throws {import('../utils/errors.js').ValidationError}
   */
  save(candidate) {
    const parsed = typeof candidate === 'string' ? JSON.parse(candidate) : candidate;
    const next = validate(selectorPackSchema, parsed, 'selector pack');
    next.updatedAt = new Date().toISOString();
    this.#writeAtomic(next);
    this.#pack = next;
    this.#logger?.info('Selector pack saved', { version: next.version, targets: Object.keys(next.targets).length });
    return next;
  }

  /**
   * Persist in-memory healing results (strategy reordering) without bumping the
   * pack version. Failures are swallowed and logged: losing a reorder is
   * cosmetic, but crashing a delete run over it would not be.
   *
   * @returns {void}
   */
  persistHealing() {
    if (!this.#pack) return;
    try {
      this.#pack.updatedAt = new Date().toISOString();
      this.#writeAtomic(this.#pack);
    } catch (err) {
      this.#logger?.warn('Could not persist selector healing', { error: String(err) });
    }
  }

  /**
   * Discard the user pack and revert to the shipped default.
   *
   * @returns {Record<string, any>}
   */
  reset() {
    const fresh = validate(selectorPackSchema, cloneDefaultPack(), 'selector pack');
    fresh.updatedAt = new Date().toISOString();
    this.#writeAtomic(fresh);
    this.#pack = fresh;
    return fresh;
  }

  /**
   * Force a re-read from disk.
   *
   * @returns {Record<string, any>}
   */
  reload() {
    this.#pack = this.#load();
    return this.#pack;
  }

  /**
   * Read and validate the on-disk pack, falling back to the shipped default.
   *
   * @returns {Record<string, any>}
   */
  #load() {
    const fallback = validate(selectorPackSchema, cloneDefaultPack(), 'selector pack');

    if (!existsSync(this.#filePath)) {
      this.#writeAtomic(fallback);
      return fallback;
    }

    try {
      const raw = JSON.parse(readFileSync(this.#filePath, 'utf8'));
      const result = tryValidate(selectorPackSchema, raw);

      if (!result.ok) {
        this.#logger?.warn('Selector pack failed validation; using shipped default', {
          error: result.error,
        });
        return fallback;
      }

      return this.#mergeWithDefaults(result.value, fallback);
    } catch (err) {
      this.#logger?.warn('Selector pack unreadable; using shipped default', { error: String(err) });
      return fallback;
    }
  }

  /**
   * Back-fill targets the user's pack omits.
   *
   * Only *missing* keys are added. A target the user has customised is left
   * exactly as-is, even if the shipped pack has a newer definition — silently
   * overwriting a hand-tuned fix would defeat the point of a hot-editable pack.
   *
   * @param {Record<string, any>} userPack
   * @param {Record<string, any>} defaults
   * @returns {Record<string, any>}
   */
  #mergeWithDefaults(userPack, defaults) {
    const merged = { ...userPack, targets: { ...userPack.targets } };
    let added = 0;

    for (const [key, target] of Object.entries(defaults.targets)) {
      if (!merged.targets[key]) {
        merged.targets[key] = structuredClone(target);
        added += 1;
      }
    }

    if (added > 0) {
      this.#logger?.info('Back-filled selector targets from shipped pack', { added });
    }

    // Signals and navigation overrides merge shallowly; the user's win.
    merged.checkpointSignals = {
      urlFragments: dedupe([
        ...(defaults.checkpointSignals.urlFragments ?? []),
        ...(userPack.checkpointSignals?.urlFragments ?? []),
      ]),
      textFragments: dedupe([
        ...(defaults.checkpointSignals.textFragments ?? []),
        ...(userPack.checkpointSignals?.textFragments ?? []),
      ]),
    };

    return merged;
  }

  /**
   * Write via a temp file + rename so a crash mid-write cannot leave a
   * truncated pack behind — that would silently disable every selector.
   *
   * @param {Record<string, any>} pack
   * @returns {void}
   */
  #writeAtomic(pack) {
    const tmp = `${this.#filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(pack, null, 2), 'utf8');
    renameSync(tmp, this.#filePath);
  }
}

/**
 * Remove duplicates, preserving order.
 *
 * @template T
 * @param {readonly T[]} items
 * @returns {T[]}
 */
function dedupe(items) {
  return [...new Set(items)];
}

/** The shipped pack version, exposed for the Settings UI's "up to date?" hint. */
export const SHIPPED_PACK_VERSION = DEFAULT_SELECTOR_PACK.version;
