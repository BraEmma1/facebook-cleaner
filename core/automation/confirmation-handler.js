/**
 * @file Confirmation dialog handling.
 *
 * Facebook's delete confirmations are not uniform: some posts show "Delete /
 * Cancel", some "Move to bin", some show a two-step dialog, and some content
 * types delete with no confirmation at all. The engine therefore cannot assume
 * a dialog will appear — it must handle both the dialog and no-dialog cases
 * without treating either as an error.
 *
 * @module core/automation/confirmation-handler
 */

import { TIMEOUTS } from '../config/constants.js';
import { sleep } from '../utils/async.js';
import { DeletionError } from '../utils/errors.js';

/**
 * @typedef {object} ConfirmResult
 * @property {boolean} confirmed Whether an affirmative control was clicked.
 * @property {boolean} dialogAppeared Whether a dialog was shown at all.
 * @property {string} detail Human-readable outcome for the log.
 */

export class ConfirmationHandler {
  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('./human-behavior.js').HumanBehavior} */
  #human;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /**
   * @param {object} options
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('./human-behavior.js').HumanBehavior} options.human
   * @param {import('../services/logger.js').Logger} options.logger
   */
  constructor({ selectors, human, logger }) {
    this.#selectors = selectors;
    this.#human = human;
    this.#logger = logger;
  }

  /**
   * Wait for a confirmation dialog and accept it.
   *
   * Absence of a dialog is reported as `confirmed: true, dialogAppeared: false`
   * rather than as a failure: several Facebook content types delete
   * immediately, and the caller verifies the actual outcome by checking that
   * the row disappeared.
   *
   * @param {import('playwright').Page} page
   * @param {object} [options]
   * @param {number} [options.timeoutMs] How long to wait for the dialog.
   * @param {AbortSignal} [options.signal]
   * @param {number} [options.maxSteps] Guard against a multi-step chain looping.
   * @returns {Promise<ConfirmResult>}
   * @throws {DeletionError} When a dialog appears but no affirmative control
   *   can be found inside it.
   */
  async accept(page, { timeoutMs = TIMEOUTS.DIALOG_APPEAR, signal, maxSteps = 3 } = {}) {
    const dialog = await this.#selectors.tryResolve(page, 'confirmDialog', { timeout: timeoutMs });

    if (!dialog) {
      this.#logger.debug('No confirmation dialog appeared');
      return { confirmed: true, dialogAppeared: false, detail: 'no dialog shown' };
    }

    await this.#human.readPause(signal);

    let steps = 0;
    let lastDetail = '';

    // Loop because Facebook occasionally chains dialogs ("Delete post?" →
    // "This will also remove N photos").
    while (steps < maxSteps) {
      steps += 1;

      const confirm = await this.#selectors.tryResolve(page, 'confirmDeleteButton', { timeout: 2500 });

      if (!confirm) {
        if (steps === 1) {
          throw new DeletionError('Confirmation dialog appeared but had no recognisable confirm button', {
            retryable: true,
          });
        }
        lastDetail = `confirmed after ${steps - 1} step(s)`;
        break;
      }

      const label = (await confirm.locator.innerText().catch(() => '')).trim().slice(0, 40);
      await this.#human.click(page, confirm.locator, { signal });
      lastDetail = `clicked "${label || 'confirm'}"`;
      this.#logger.debug('Confirmation accepted', { step: steps, label });

      await sleep(900, signal);

      if (!(await this.#selectors.isPresent(page, 'confirmDialog', 800))) break;
    }

    return { confirmed: true, dialogAppeared: true, detail: lastDetail || 'confirmed' };
  }

  /**
   * Dismiss a dialog without confirming. Used when the engine decides mid-flow
   * that it is looking at the wrong post.
   *
   * @param {import('playwright').Page} page
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} Whether a dialog was present and dismissed.
   */
  async dismiss(page, signal) {
    const dialog = await this.#selectors.tryResolve(page, 'confirmDialog', { timeout: 900 });
    if (!dialog) return false;

    const cancel = await this.#selectors.tryResolve(page, 'dialogCancelButton', { timeout: 1500 });
    if (cancel) {
      await cancel.locator.click({ timeout: 3000 }).catch(() => {});
    } else {
      await page.keyboard.press('Escape').catch(() => {});
    }

    await sleep(600, signal);
    return true;
  }

  /**
   * Whether a confirmation dialog is currently open.
   *
   * @param {import('playwright').Page} page
   * @returns {Promise<boolean>}
   */
  async isOpen(page) {
    return this.#selectors.isPresent(page, 'confirmDialog', 600);
  }
}
