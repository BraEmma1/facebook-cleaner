/**
 * @file Human-like interaction primitives.
 *
 * ## What actually distinguishes a bot
 *
 * Naive automation is detectable through timing and motion, not user-agent
 * strings: actions land on uniform intervals, the mouse teleports, scrolling
 * moves in exact multiples, and clicks land dead-centre on elements. This
 * module addresses each:
 *
 * - **Timing** — Gaussian, not uniform (see `core/utils/random`), with
 *   log-normal reading pauses that occasionally run long.
 * - **Motion** — cursor travels along a quadratic Bézier with a randomised
 *   control point, stepping at variable rates, so `mousemove` traces are curved
 *   and non-uniform.
 * - **Scrolling** — variable-size wheel deltas, occasional overshoot followed
 *   by a small correction upward.
 * - **Targeting** — clicks land at a random point inside the element's central
 *   region, never at its exact centre.
 * - **Attention** — occasional multi-second idle breaks, as a human glancing
 *   away would produce.
 *
 * Every wait is abort-aware, so Emergency Stop interrupts even a 45-second
 * paranoid-mode idle.
 *
 * @module core/automation/human-behavior
 */

import { HUMANIZATION_PROFILES, HumanizationLevel } from '../config/constants.js';
import { sleep, throwIfAborted } from '../utils/async.js';
import { chance, gaussianInRange, logNormalInRange, randomFloat, randomInt } from '../utils/random.js';

export class HumanBehavior {
  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {() => number} */
  #rng;

  /** @type {{x: number, y: number}} Last known cursor position. */
  #cursor = { x: 0, y: 0 };

  /**
   * @param {object} options
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {() => number} [options.rng] Injectable randomness for deterministic tests.
   */
  constructor({ settings, logger, rng = Math.random }) {
    this.#settings = settings;
    this.#logger = logger;
    this.#rng = rng;
  }

  /**
   * The tuning profile for the operator's current humanisation level.
   *
   * @returns {typeof HUMANIZATION_PROFILES[keyof typeof HUMANIZATION_PROFILES]}
   */
  get profile() {
    const level = this.#settings.get('humanizationLevel') ?? HumanizationLevel.MEDIUM;
    return HUMANIZATION_PROFILES[level] ?? HUMANIZATION_PROFILES[HumanizationLevel.MEDIUM];
  }

  /**
   * A single inter-action delay drawn from the operator's configured range and
   * scaled by the humanisation profile.
   *
   * @returns {number} Milliseconds.
   */
  nextDelayMs() {
    const min = Number(this.#settings.get('minDelayMs'));
    const max = Number(this.#settings.get('maxDelayMs'));
    return Math.round(gaussianInRange(min, max, this.#rng) * this.profile.delayMultiplier);
  }

  /**
   * Pause for one inter-action delay.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async pause(signal) {
    await sleep(this.nextDelayMs(), signal);
  }

  /**
   * A short "looking at the thing I just did" pause. Shorter than
   * {@link HumanBehavior#pause} and log-normally distributed.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async readPause(signal) {
    const [min, max] = this.profile.readPauseRange;
    await sleep(logNormalInRange(min, max, this.#rng), signal);
  }

  /**
   * Occasionally take a longer break, as a human distracted mid-task would.
   * Returns without waiting most of the time.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} Whether an idle break was actually taken.
   */
  async maybeIdle(signal) {
    const { idleChance, idleRange } = this.profile;
    if (!chance(idleChance, this.#rng)) return false;

    const duration = Math.round(gaussianInRange(idleRange[0], idleRange[1], this.#rng));
    this.#logger.debug('Taking an idle break', { durationMs: duration });
    await sleep(duration, signal);
    return true;
  }

  /**
   * Move the cursor along a curved path to a point.
   *
   * @param {import('playwright').Page} page
   * @param {number} x
   * @param {number} y
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async moveMouseTo(page, x, y, signal) {
    throwIfAborted(signal);

    const start = this.#cursor;
    const [minSteps, maxSteps] = this.profile.mouseSteps;
    const steps = randomInt(minSteps, maxSteps, this.#rng);

    // Control point offset perpendicular-ish to the travel direction produces a
    // natural arc rather than a straight line.
    const distance = Math.hypot(x - start.x, y - start.y);
    const bow = Math.min(120, distance * randomFloat(0.1, 0.32, this.#rng));
    const controlX = (start.x + x) / 2 + randomFloat(-bow, bow, this.#rng);
    const controlY = (start.y + y) / 2 + randomFloat(-bow, bow, this.#rng);

    for (let i = 1; i <= steps; i += 1) {
      throwIfAborted(signal);
      const t = i / steps;
      const inv = 1 - t;
      const px = inv * inv * start.x + 2 * inv * t * controlX + t * t * x;
      const py = inv * inv * start.y + 2 * inv * t * controlY + t * t * y;

      await page.mouse.move(px, py);
      // Humans decelerate near the target; step delay grows as t approaches 1.
      await sleep(randomFloat(4, 18, this.#rng) * (0.5 + t), signal);
    }

    this.#cursor = { x, y };
  }

  /**
   * Click a locator the way a person would: scroll it into view, move the
   * cursor there along a curve, hover briefly, then click slightly off-centre.
   *
   * Falls back to Playwright's own click when the element has no stable
   * bounding box (off-screen, zero-size, or detached mid-measurement) — a
   * correct click matters more than a pretty mouse trace.
   *
   * @param {import('playwright').Page} page
   * @param {import('playwright').Locator} locator
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   * @param {number} [options.timeout]
   * @returns {Promise<void>}
   */
  async click(page, locator, { signal, timeout = 10000 } = {}) {
    throwIfAborted(signal);

    await locator.scrollIntoViewIfNeeded({ timeout }).catch(() => {});
    await this.readPause(signal);

    const box = await locator.boundingBox({ timeout }).catch(() => null);
    if (!box || box.width < 1 || box.height < 1) {
      await locator.click({ timeout });
      return;
    }

    // Aim within the central 60% so the point is always inside the element but
    // never repeatably at its exact centre.
    const targetX = box.x + box.width * randomFloat(0.2, 0.8, this.#rng);
    const targetY = box.y + box.height * randomFloat(0.25, 0.75, this.#rng);

    await this.moveMouseTo(page, targetX, targetY, signal);
    await sleep(randomFloat(40, 180, this.#rng), signal);

    await page.mouse.down();
    await sleep(randomFloat(35, 120, this.#rng), signal);
    await page.mouse.up();
  }

  /**
   * Scroll down by a human-ish amount: several wheel events of varying size,
   * sometimes overshooting and correcting back up.
   *
   * @param {import('playwright').Page} page
   * @param {object} [options]
   * @param {number} [options.distance] Approximate total pixels. Defaults to
   *   roughly one viewport height.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<void>}
   */
  async scrollDown(page, { distance, signal } = {}) {
    throwIfAborted(signal);

    const viewport = page.viewportSize() ?? { width: 1366, height: 900 };
    const total = distance ?? viewport.height * randomFloat(0.65, 1.15, this.#rng);
    const [minSteps, maxSteps] = this.profile.scrollSteps;
    const steps = randomInt(minSteps, maxSteps, this.#rng);

    let remaining = total;
    for (let i = 0; i < steps && remaining > 0; i += 1) {
      throwIfAborted(signal);
      // Last step takes whatever is left, so the total lands where intended.
      const share = i === steps - 1 ? remaining : remaining * randomFloat(0.25, 0.55, this.#rng);
      const delta = Math.round(Math.min(remaining, share));

      await page.mouse.wheel(0, delta);
      remaining -= delta;
      await sleep(randomFloat(60, 260, this.#rng), signal);
    }

    if (chance(this.profile.overshootChance, this.#rng)) {
      await sleep(randomFloat(120, 400, this.#rng), signal);
      await page.mouse.wheel(0, -randomInt(60, 220, this.#rng));
      await sleep(randomFloat(150, 500, this.#rng), signal);
    }

    await this.readPause(signal);
  }

  /**
   * Scroll upward by a small amount — used when recovering from an overshoot
   * past the element the engine was working on.
   *
   * @param {import('playwright').Page} page
   * @param {number} [distance]
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async scrollUp(page, distance = 300, signal) {
    await page.mouse.wheel(0, -Math.abs(distance));
    await sleep(randomFloat(120, 420, this.#rng), signal);
  }

  /**
   * Drift the cursor to an unremarkable spot. Called between posts so the
   * pointer is not parked on the last button clicked, which is a static-mouse
   * tell.
   *
   * @param {import('playwright').Page} page
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async idleCursorDrift(page, signal) {
    if (!chance(0.4, this.#rng)) return;
    const viewport = page.viewportSize() ?? { width: 1366, height: 900 };
    await this.moveMouseTo(
      page,
      randomInt(viewport.width * 0.15, viewport.width * 0.85, this.#rng),
      randomInt(viewport.height * 0.2, viewport.height * 0.8, this.#rng),
      signal,
    );
  }

  /**
   * Type text with per-character delays and occasional corrected typos.
   *
   * Provided for search fields in the Activity Log; the application never types
   * credentials — login is entirely manual and unobserved.
   *
   * @param {import('playwright').Page} page
   * @param {import('playwright').Locator} locator
   * @param {string} text
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async type(page, locator, text, signal) {
    await this.click(page, locator, { signal });

    for (const char of text) {
      throwIfAborted(signal);

      if (chance(this.profile.typoChance, this.#rng)) {
        const wrong = String.fromCharCode(char.charCodeAt(0) + randomInt(-1, 1, this.#rng) || 1);
        await page.keyboard.type(wrong);
        await sleep(randomFloat(120, 380, this.#rng), signal);
        await page.keyboard.press('Backspace');
        await sleep(randomFloat(80, 220, this.#rng), signal);
      }

      await page.keyboard.type(char);
      // Space bar is faster than letters for most typists.
      const base = char === ' ' ? randomFloat(40, 110, this.#rng) : randomFloat(60, 190, this.#rng);
      await sleep(base, signal);
    }
  }

  /**
   * Reset the tracked cursor position. Called after navigation, since the real
   * pointer position is meaningless on a fresh document.
   *
   * @returns {void}
   */
  resetCursor() {
    this.#cursor = { x: 0, y: 0 };
  }
}
