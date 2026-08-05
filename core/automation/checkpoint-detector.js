/**
 * @file Detection of Facebook security checkpoints.
 *
 * A hard stop, by design. When Facebook asks for verification it is telling the
 * account holder that something needs a human — continuing to click through
 * that would be both futile and exactly the behaviour that escalates a soft
 * prompt into a locked account.
 *
 * Detection is layered: URL fragments first (cheapest and least ambiguous),
 * then visible-text signals, then a CAPTCHA-specific element probe.
 *
 * @module core/automation/checkpoint-detector
 */

import { CheckpointError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * @typedef {object} CheckpointInfo
 * @property {string} kind One of `captcha`, `two_factor`, `identity`,
 *   `rate_limit`, `unknown`.
 * @property {string} signal What matched.
 * @property {string} url Page URL at detection time.
 */

export class CheckpointDetector {
  /** @type {import('../config/selector-pack-store.js').SelectorPackStore} */
  #packStore;

  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /**
   * @param {object} options
   * @param {import('../config/selector-pack-store.js').SelectorPackStore} options.packStore
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({ packStore, selectors, logger, bus = null }) {
    this.#packStore = packStore;
    this.#selectors = selectors;
    this.#logger = logger;
    this.#bus = bus;
  }

  /**
   * Inspect the page for checkpoint signals.
   *
   * @param {import('playwright').Page} page
   * @returns {Promise<CheckpointInfo|null>}
   */
  async detect(page) {
    if (!page || page.isClosed()) return null;

    const signals = this.#packStore.getCheckpointSignals();
    const url = page.url();

    for (const fragment of signals.urlFragments ?? []) {
      if (url.includes(fragment)) {
        return this.#report({ kind: classifyKind(fragment), signal: `url:${fragment}`, url });
      }
    }

    // Read only the body's text once rather than running a locator per phrase —
    // this runs between every post, so it has to be cheap.
    let bodyText = '';
    try {
      bodyText = (await page.locator('body').innerText({ timeout: 2500 })).toLowerCase();
    } catch {
      return null;
    }

    // Cap the scanned text: Facebook pages can hold megabytes of feed content,
    // and checkpoint copy is always near the top of a near-empty page.
    const haystack = bodyText.slice(0, 6000);

    for (const phrase of signals.textFragments ?? []) {
      if (haystack.includes(phrase.toLowerCase())) {
        return this.#report({ kind: classifyKind(phrase), signal: `text:${phrase}`, url });
      }
    }

    if (await this.#selectors.isPresent(page, 'captchaFrame', 600)) {
      return this.#report({ kind: 'captcha', signal: 'element:captchaFrame', url });
    }

    return null;
  }

  /**
   * Throw if a checkpoint is present.
   *
   * @param {import('playwright').Page} page
   * @returns {Promise<void>}
   * @throws {CheckpointError}
   */
  async assertClear(page) {
    const found = await this.detect(page);
    if (found) {
      throw new CheckpointError(
        `Facebook requires verification (${found.kind}). Automation stopped — please complete it manually.`,
        { kind: found.kind, url: found.url, context: { signal: found.signal } },
      );
    }
  }

  /**
   * Log and publish a detection.
   *
   * @param {CheckpointInfo} info
   * @returns {CheckpointInfo}
   */
  #report(info) {
    this.#logger.warn('Checkpoint detected', info);
    this.#bus?.emit(Events.CHECKPOINT_DETECTED, info);
    return info;
  }
}

/**
 * Map a matched signal to a checkpoint kind.
 *
 * @param {string} signal
 * @returns {string}
 */
function classifyKind(signal) {
  const text = signal.toLowerCase();
  if (/captcha|puzzle|human/.test(text)) return 'captcha';
  if (/two_factor|two-factor|code/.test(text)) return 'two_factor';
  if (/identity|photo of yourself|confirm/.test(text)) return 'identity';
  if (/blocked|restricted|try again later|unusual|suspicious/.test(text)) return 'rate_limit';
  return 'unknown';
}
