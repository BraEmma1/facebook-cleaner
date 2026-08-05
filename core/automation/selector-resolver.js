/**
 * @file Self-healing selector resolution.
 *
 * ## The problem
 *
 * Facebook's markup carries no stable hooks. Class names are generated
 * (`x1i10hfl`), `data-testid` attributes are sparse, and the DOM shape changes
 * between A/B cohorts — two users on the same day can get different trees.
 *
 * ## The approach
 *
 * Each logical target owns an ordered chain of strategies. The resolver walks
 * the chain with a short per-strategy probe timeout and returns the first
 * locator that actually resolves to a visible element. Outcomes are recorded in
 * `selector_stats`, and once a later strategy has demonstrably outperformed the
 * ones ahead of it, the chain is reordered in the live pack — so the common
 * case converges on one probe rather than four.
 *
 * The short probe timeout is deliberate. Playwright's default 30s would turn a
 * three-strategy miss into a 90-second stall; at {@link TIMEOUTS.SELECTOR_PROBE}
 * a full chain miss costs a few seconds and the caller can retry or recover.
 *
 * @module core/automation/selector-resolver
 */

import { TIMEOUTS } from '../config/constants.js';
import { SelectorError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * @typedef {object} SelectorStrategy
 * @property {string} kind
 * @property {string} [role]
 * @property {string} [value]
 * @property {boolean} [exact]
 * @property {string} [hasText]
 * @property {number|null} [nth]
 * @property {string} [within]
 * @property {string} [note]
 */

/**
 * @typedef {object} ResolveResult
 * @property {import('playwright').Locator} locator
 * @property {SelectorStrategy} strategy
 * @property {number} index Position of the winning strategy in the chain.
 */

export class SelectorResolver {
  /** @type {import('../config/selector-pack-store.js').SelectorPackStore} */
  #packStore;

  /** @type {import('../db/repositories/event-repository.js').EventRepository|null} */
  #events;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {number} */
  #probeTimeout;

  /** @type {Map<string, number>} Consecutive non-zero winning index per target. */
  #healCandidates = new Map();

  /** @type {boolean} Whether any chain has been reordered since last persist. */
  #dirty = false;

  /**
   * @param {object} options
   * @param {import('../config/selector-pack-store.js').SelectorPackStore} options.packStore
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../db/repositories/event-repository.js').EventRepository} [options.events]
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   * @param {number} [options.probeTimeout]
   */
  constructor({ packStore, logger, events = null, bus = null, probeTimeout = TIMEOUTS.SELECTOR_PROBE }) {
    this.#packStore = packStore;
    this.#logger = logger;
    this.#events = events;
    this.#bus = bus;
    this.#probeTimeout = probeTimeout;
  }

  /**
   * Resolve a target to a locator, trying each strategy in order.
   *
   * @param {import('playwright').Page|import('playwright').Locator|import('playwright').FrameLocator} scope
   *   Root to search within. Pass a `Locator` to scope inside a row.
   * @param {string} key Selector-pack target key.
   * @param {object} [options]
   * @param {number} [options.timeout] Per-strategy probe timeout.
   * @param {boolean} [options.requireVisible] Require a visible match. Defaults
   *   to `true`; pass `false` when merely testing for presence.
   * @returns {Promise<ResolveResult>}
   * @throws {SelectorError} When no strategy in the chain resolves.
   */
  async resolve(scope, key, { timeout = this.#probeTimeout, requireVisible = true } = {}) {
    const target = this.#packStore.getTarget(key);
    if (!target) {
      throw new SelectorError(key, { tried: [], context: { reason: 'target not present in selector pack' } });
    }

    /** @type {string[]} */
    const tried = [];

    for (let index = 0; index < target.strategies.length; index += 1) {
      const strategy = target.strategies[index];
      const signature = describeStrategy(strategy);
      tried.push(signature);

      let locator;
      try {
        locator = this.#build(scope, strategy);
      } catch (err) {
        // A malformed strategy (bad regex, unsupported kind) must not abort the
        // chain — the remaining strategies are still worth trying.
        this.#logger.debug('Selector strategy could not be built', { key, signature, error: String(err) });
        this.#events?.recordSelectorAttempt(key, signature, false);
        continue;
      }

      try {
        if (requireVisible) {
          await locator.waitFor({ state: 'visible', timeout });
        } else {
          await locator.waitFor({ state: 'attached', timeout });
        }

        this.#events?.recordSelectorAttempt(key, signature, true);
        this.#noteWin(key, index, signature);
        return { locator, strategy, index };
      } catch {
        this.#events?.recordSelectorAttempt(key, signature, false);
      }
    }

    this.#bus?.emit(Events.SELECTOR_FAILED, { key, tried });
    this.#logger.warn('Selector chain exhausted', { key, tried });
    throw new SelectorError(key, { tried });
  }

  /**
   * Resolve without throwing.
   *
   * @param {import('playwright').Page|import('playwright').Locator|import('playwright').FrameLocator} scope
   * @param {string} key
   * @param {object} [options]
   * @param {number} [options.timeout]
   * @param {boolean} [options.requireVisible]
   * @returns {Promise<ResolveResult|null>}
   */
  async tryResolve(scope, key, options = {}) {
    try {
      return await this.resolve(scope, key, options);
    } catch {
      return null;
    }
  }

  /**
   * Whether a target is currently present, using a short probe.
   *
   * @param {import('playwright').Page|import('playwright').Locator} scope
   * @param {string} key
   * @param {number} [timeout]
   * @returns {Promise<boolean>}
   */
  async isPresent(scope, key, timeout = 700) {
    const found = await this.tryResolve(scope, key, { timeout });
    return found !== null;
  }

  /**
   * Resolve a target to *all* matching elements, using the first strategy that
   * yields at least one. Used by the scanner for activity rows.
   *
   * @param {import('playwright').Page|import('playwright').Locator} scope
   * @param {string} key
   * @param {object} [options]
   * @param {number} [options.timeout]
   * @returns {Promise<{locator: import('playwright').Locator, count: number, strategy: SelectorStrategy}>}
   * @throws {SelectorError}
   */
  async resolveAll(scope, key, { timeout = this.#probeTimeout } = {}) {
    const target = this.#packStore.getTarget(key);
    if (!target) throw new SelectorError(key, { tried: [] });

    /** @type {string[]} */
    const tried = [];

    for (let index = 0; index < target.strategies.length; index += 1) {
      const strategy = target.strategies[index];
      const signature = describeStrategy(strategy);
      tried.push(signature);

      let locator;
      try {
        // `nth` is meaningless when collecting every match.
        locator = this.#build(scope, { ...strategy, nth: null });
      } catch {
        this.#events?.recordSelectorAttempt(key, signature, false);
        continue;
      }

      try {
        await locator.first().waitFor({ state: 'attached', timeout });
        const count = await locator.count();
        if (count > 0) {
          this.#events?.recordSelectorAttempt(key, signature, true);
          this.#noteWin(key, index, signature);
          return { locator, count, strategy };
        }
      } catch {
        this.#events?.recordSelectorAttempt(key, signature, false);
      }
    }

    throw new SelectorError(key, { tried, context: { mode: 'all' } });
  }

  /**
   * Turn a strategy descriptor into a Playwright locator.
   *
   * @param {import('playwright').Page|import('playwright').Locator|import('playwright').FrameLocator} scope
   * @param {SelectorStrategy} strategy
   * @returns {import('playwright').Locator}
   * @throws {Error} On an unsupported `kind`.
   */
  #build(scope, strategy) {
    const root = strategy.within
      ? /** @type {any} */ (scope).locator(this.#firstCssFor(strategy.within))
      : scope;

    /** @type {import('playwright').Locator} */
    let locator;
    const name = strategy.value ? toMatcher(strategy.value) : undefined;

    switch (strategy.kind) {
      case 'role':
        locator = /** @type {any} */ (root).getByRole(strategy.role, {
          ...(name !== undefined ? { name } : {}),
          exact: strategy.exact && typeof name === 'string' ? true : undefined,
        });
        break;
      case 'label':
        locator = /** @type {any} */ (root).getByLabel(name ?? '', { exact: strategy.exact });
        break;
      case 'text':
        locator = /** @type {any} */ (root).getByText(name ?? '', { exact: strategy.exact });
        break;
      case 'testid':
        locator = /** @type {any} */ (root).getByTestId(strategy.value ?? '');
        break;
      case 'placeholder':
        locator = /** @type {any} */ (root).getByPlaceholder(name ?? '', { exact: strategy.exact });
        break;
      case 'alt':
        locator = /** @type {any} */ (root).getByAltText(name ?? '', { exact: strategy.exact });
        break;
      case 'title':
        locator = /** @type {any} */ (root).getByTitle(name ?? '', { exact: strategy.exact });
        break;
      case 'css':
        locator = /** @type {any} */ (root).locator(strategy.value ?? '');
        break;
      case 'xpath':
        locator = /** @type {any} */ (root).locator(`xpath=${strategy.value ?? ''}`);
        break;
      default:
        throw new Error(`Unsupported selector kind "${strategy.kind}"`);
    }

    if (strategy.hasText) {
      locator = locator.filter({ hasText: toMatcher(strategy.hasText) });
    }

    return strategy.nth === null || strategy.nth === undefined
      ? locator.first()
      : locator.nth(strategy.nth);
  }

  /**
   * Best-effort CSS for a `within` reference. Only CSS strategies can be used
   * as a scope root, because `getBy*` helpers cannot be composed into a raw
   * selector string.
   *
   * @param {string} key
   * @returns {string}
   */
  #firstCssFor(key) {
    const target = this.#packStore.getTarget(key);
    const css = target?.strategies?.find((s) => s.kind === 'css');
    return css?.value ?? ':root';
  }

  /**
   * Record which strategy won, and promote a fallback once the pattern holds.
   *
   * A single win is not enough — a transient render can make strategy 0 miss
   * once. Three *consecutive* wins by a later strategy is treated as evidence
   * that the leading strategy is genuinely dead.
   *
   * Consecutiveness matters: a merely flaky leading strategy that still works
   * most of the time would otherwise accumulate fallback wins over a long run
   * and get demoted despite being the better selector. Any win at index 0
   * therefore clears the streak.
   *
   * @param {string} key
   * @param {number} index Winning position.
   * @param {string} signature
   * @returns {void}
   */
  #noteWin(key, index, signature) {
    if (index === 0) {
      this.#healCandidates.set(key, 0);
      return;
    }

    const streak = (this.#healCandidates.get(key) ?? 0) + 1;
    this.#healCandidates.set(key, streak);

    this.#logger.debug('Selector resolved via fallback', { key, index, signature, streak });

    if (streak < 3) return;

    const target = this.#packStore.getTarget(key);
    if (!target || index >= target.strategies.length) return;

    const [winner] = target.strategies.splice(index, 1);
    target.strategies.unshift(winner);
    this.#healCandidates.set(key, 0);
    this.#dirty = true;

    this.#logger.info('Selector chain healed', { key, promoted: signature, from: index });
    this.#bus?.emit(Events.SELECTOR_HEALED, { key, promoted: signature, fromIndex: index });
  }

  /**
   * Persist any reordering performed during the run.
   *
   * @returns {void}
   */
  persist() {
    if (!this.#dirty) return;
    this.#packStore.persistHealing();
    this.#dirty = false;
  }
}

/**
 * Convert a `/pattern/flags` string to a RegExp; return anything else unchanged.
 *
 * @param {string} value
 * @returns {string|RegExp}
 */
export function toMatcher(value) {
  const match = /^\/(.*)\/([gimsuy]*)$/s.exec(value);
  if (!match) return value;
  return new RegExp(match[1], match[2]);
}

/**
 * Stable one-line signature for a strategy, used as the telemetry key.
 *
 * @param {SelectorStrategy} strategy
 * @returns {string}
 */
export function describeStrategy(strategy) {
  const parts = [strategy.kind];
  if (strategy.role) parts.push(strategy.role);
  if (strategy.value) parts.push(strategy.value);
  if (strategy.hasText) parts.push(`hasText=${strategy.hasText}`);
  if (strategy.within) parts.push(`within=${strategy.within}`);
  if (strategy.nth !== null && strategy.nth !== undefined) parts.push(`nth=${strategy.nth}`);
  return parts.join('|').slice(0, 200);
}
