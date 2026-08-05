/**
 * @file Navigation to Facebook surfaces, with recovery.
 *
 * Every navigation goes through {@link FacebookNavigator#goto}, which retries,
 * clears interstitials, and checks for checkpoints. Direct `page.goto` calls
 * elsewhere in the engine would each need to re-implement that.
 *
 * @module core/automation/facebook-navigator
 */

import { FB_URLS } from '../config/constants.js';
import { sleep } from '../utils/async.js';
import { TimeoutError, toAppError } from '../utils/errors.js';

export class FacebookNavigator {
  /** @type {import('./browser-manager.js').BrowserManager} */
  #browser;

  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('./checkpoint-detector.js').CheckpointDetector} */
  #checkpoints;

  /** @type {import('./retry-manager.js').RetryManager} */
  #retry;

  /** @type {import('./human-behavior.js').HumanBehavior} */
  #human;

  /** @type {import('../config/selector-pack-store.js').SelectorPackStore} */
  #packStore;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /**
   * @param {object} options
   * @param {import('./browser-manager.js').BrowserManager} options.browser
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('./checkpoint-detector.js').CheckpointDetector} options.checkpoints
   * @param {import('./retry-manager.js').RetryManager} options.retry
   * @param {import('./human-behavior.js').HumanBehavior} options.human
   * @param {import('../config/selector-pack-store.js').SelectorPackStore} options.packStore
   * @param {import('../services/logger.js').Logger} options.logger
   */
  constructor({ browser, selectors, checkpoints, retry, human, packStore, logger }) {
    this.#browser = browser;
    this.#selectors = selectors;
    this.#checkpoints = checkpoints;
    this.#retry = retry;
    this.#human = human;
    this.#packStore = packStore;
    this.#logger = logger;
  }

  /**
   * Resolve a logical destination to a URL, honouring pack overrides.
   *
   * @param {keyof typeof FB_URLS} key
   * @returns {string}
   */
  urlFor(key) {
    return this.#packStore.getNavigationOverride(key) ?? FB_URLS[key];
  }

  /**
   * Navigate with retries, interstitial clearing and checkpoint detection.
   *
   * @param {string} url
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   * @param {string} [options.label]
   * @param {'load'|'domcontentloaded'|'networkidle'|'commit'} [options.waitUntil]
   * @returns {Promise<void>}
   * @throws {import('../utils/errors.js').CheckpointError}
   */
  async goto(url, { signal, label = 'page', waitUntil = 'domcontentloaded' } = {}) {
    await this.#retry.run(
      async () => {
        const page = this.#browser.page;
        // `networkidle` is unreliable on Facebook — long-poll connections mean
        // the network is never idle — so `domcontentloaded` plus an explicit
        // settle is the dependable pattern.
        const response = await page.goto(url, { waitUntil });

        if (response && response.status() >= 500) {
          throw new TimeoutError(`Facebook returned ${response.status()} for ${label}`, {
            url,
            status: response.status(),
          });
        }

        this.#human.resetCursor();
        await this.settle({ signal });
        await this.dismissOverlays();
        await this.#checkpoints.assertClear(page);
      },
      {
        label: `navigate to ${label}`,
        signal,
        recover: async () => {
          // A stalled navigation usually clears with a reload; a dead page does
          // not, and the retry will surface that as a BrowserError.
          await this.#browser.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
        },
      },
    );

    this.#logger.debug('Navigated', { label, url: this.#browser.page.url() });
  }

  /** @param {object} [options] @param {AbortSignal} [options.signal] @returns {Promise<void>} */
  async gotoActivityLog({ signal } = {}) {
    await this.goto(this.urlFor('ACTIVITY_LOG_POSTS'), { signal, label: 'activity log' });
  }

  /** @param {object} [options] @param {AbortSignal} [options.signal] @returns {Promise<void>} */
  async gotoHome({ signal } = {}) {
    await this.goto(this.urlFor('HOME'), { signal, label: 'home' });
  }

  /**
   * Navigate to a specific post's permalink.
   *
   * @param {string} permalink
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<void>}
   */
  async gotoPost(permalink, { signal } = {}) {
    await this.goto(permalink, { signal, label: 'post permalink' });
  }

  /**
   * Wait for the page to stop changing.
   *
   * Measures DOM node count rather than network activity, because Facebook's
   * persistent connections mean `networkidle` never fires.
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {number} [options.stableForMs] How long the count must hold steady.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<boolean>} Whether stability was reached before the deadline.
   */
  async settle({ timeoutMs = 8000, stableForMs = 900, signal } = {}) {
    const page = this.#browser.page;
    const deadline = Date.now() + timeoutMs;

    let lastCount = -1;
    let stableSince = 0;

    while (Date.now() < deadline) {
      let count;
      try {
        count = await page.evaluate(() => document.querySelectorAll('*').length);
      } catch {
        // Navigation swapped the execution context mid-measurement; retry.
        await sleep(250, signal);
        continue;
      }

      if (count === lastCount) {
        if (stableSince === 0) stableSince = Date.now();
        if (Date.now() - stableSince >= stableForMs) return true;
      } else {
        lastCount = count;
        stableSince = 0;
      }

      await sleep(250, signal);
    }

    return false;
  }

  /**
   * Dismiss cookie banners, nags, and stray dialogs blocking interaction.
   *
   * @param {number} [maxAttempts]
   * @returns {Promise<number>} Count dismissed.
   */
  async dismissOverlays(maxAttempts = 3) {
    const page = this.#browser.page;
    let dismissed = 0;

    for (let i = 0; i < maxAttempts; i += 1) {
      let acted = false;

      for (const key of ['cookieBanner', 'genericDismissButton']) {
        const found = await this.#selectors.tryResolve(page, key, { timeout: 600 });
        if (!found) continue;
        await found.locator.click({ timeout: 2500 }).catch(() => {});
        dismissed += 1;
        acted = true;
        await sleep(500);
      }

      if (!acted) break;
    }

    return dismissed;
  }

  /**
   * Close a modal dialog that is blocking the page.
   *
   * Escalates: cancel button → Escape key → click outside. Facebook dialogs are
   * inconsistent about which of these they honour, and a stuck modal blocks
   * every subsequent action.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} Whether a dialog was present and got closed.
   */
  async closeBlockingDialog(signal) {
    const page = this.#browser.page;

    const dialog = await this.#selectors.tryResolve(page, 'confirmDialog', { timeout: 700 });
    if (!dialog) return false;

    this.#logger.debug('Closing blocking dialog');

    const cancel = await this.#selectors.tryResolve(page, 'dialogCancelButton', { timeout: 900 });
    if (cancel) {
      await cancel.locator.click({ timeout: 2500 }).catch(() => {});
      await sleep(600, signal);
      if (!(await this.#selectors.isPresent(page, 'confirmDialog', 600))) return true;
    }

    await page.keyboard.press('Escape').catch(() => {});
    await sleep(600, signal);
    if (!(await this.#selectors.isPresent(page, 'confirmDialog', 600))) return true;

    await page.mouse.click(8, 8).catch(() => {});
    await sleep(600, signal);
    return !(await this.#selectors.isPresent(page, 'confirmDialog', 600));
  }

  /**
   * Full recovery sweep used as the `recover` hook for retried operations.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async recover(signal) {
    try {
      await this.closeBlockingDialog(signal);
      await this.dismissOverlays(2);
      await this.#browser.page.keyboard.press('Escape').catch(() => {});
      await sleep(400, signal);
    } catch (err) {
      this.#logger.debug('Recovery sweep failed', { error: toAppError(err).message });
    }
  }

  /**
   * Reload the current page and wait for it to settle.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async reload(signal) {
    await this.#browser.page.reload({ waitUntil: 'domcontentloaded' }).catch(() => {});
    this.#human.resetCursor();
    await this.settle({ signal });
    await this.dismissOverlays();
  }
}
