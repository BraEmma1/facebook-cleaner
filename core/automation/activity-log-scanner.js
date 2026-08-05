/**
 * @file Activity Log discovery via human-like infinite scroll.
 *
 * ## Performance shape
 *
 * The naive approach — iterate `locator.nth(i)` and pull attributes one at a
 * time — costs several CDP round trips per row. At 10,000 posts that is
 * hundreds of thousands of round trips and turns discovery into an overnight
 * job.
 *
 * Instead, each scroll pass makes a *single* `evaluateAll` call that extracts a
 * plain-JSON descriptor for every currently-rendered row in one hop. Rows are
 * deduplicated against an in-memory id set and flushed to SQLite in batches, so
 * peak memory is a set of id strings (a few MB at 10k posts) rather than a
 * growing array of post objects with their full text.
 *
 * ## Termination
 *
 * Facebook gives no reliable "end of list" event. The scan stops when a
 * configurable number of consecutive passes yield no new ids, when the explicit
 * end-of-list marker appears, or when the operator's scroll/post limits are hit.
 *
 * @module core/automation/activity-log-scanner
 */

import { TIMEOUTS } from '../config/constants.js';
import { sleep, throwIfAborted } from '../utils/async.js';
import { Events } from '../utils/event-bus.js';
import { parseFacebookDate } from '../utils/time.js';

/**
 * @typedef {object} ScanResult
 * @property {number} discovered Newly recorded posts.
 * @property {number} seen Rows examined, including duplicates.
 * @property {number} passes Scroll passes performed.
 * @property {boolean} reachedEnd Whether the end of the log was reached.
 * @property {string} stopReason
 */

/** Consecutive empty passes before the scan concludes the log is exhausted. */
const EMPTY_PASS_LIMIT = 4;

/** Posts buffered before a flush to SQLite. */
const FLUSH_BATCH_SIZE = 40;

export class ActivityLogScanner {
  /** @type {import('./browser-manager.js').BrowserManager} */
  #browser;

  /** @type {import('./facebook-navigator.js').FacebookNavigator} */
  #navigator;

  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('./human-behavior.js').HumanBehavior} */
  #human;

  /** @type {import('./post-classifier.js').PostClassifier} */
  #classifier;

  /** @type {import('./checkpoint-detector.js').CheckpointDetector} */
  #checkpoints;

  /** @type {import('./retry-manager.js').RetryManager} */
  #retry;

  /** @type {import('../db/repositories/post-repository.js').PostRepository} */
  #posts;

  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /**
   * @param {object} options
   * @param {import('./browser-manager.js').BrowserManager} options.browser
   * @param {import('./facebook-navigator.js').FacebookNavigator} options.navigator
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('./human-behavior.js').HumanBehavior} options.human
   * @param {import('./post-classifier.js').PostClassifier} options.classifier
   * @param {import('./checkpoint-detector.js').CheckpointDetector} options.checkpoints
   * @param {import('./retry-manager.js').RetryManager} options.retry
   * @param {import('../db/repositories/post-repository.js').PostRepository} options.posts
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({
    browser, navigator, selectors, human, classifier, checkpoints, retry, posts, settings, logger, bus = null,
  }) {
    this.#browser = browser;
    this.#navigator = navigator;
    this.#selectors = selectors;
    this.#human = human;
    this.#classifier = classifier;
    this.#checkpoints = checkpoints;
    this.#retry = retry;
    this.#posts = posts;
    this.#settings = settings;
    this.#logger = logger;
    this.#bus = bus;
  }

  /**
   * Scroll the Activity Log, recording every post found.
   *
   * @param {object} options
   * @param {number} options.runId
   * @param {AbortSignal} [options.signal]
   * @param {import('../utils/async.js').PauseGate} [options.gate]
   * @param {number} [options.maxPosts] `0` for unlimited.
   * @param {number} [options.maxScrolls] `0` for unlimited.
   * @returns {Promise<ScanResult>}
   */
  async scan({ runId, signal, gate, maxPosts = 0, maxScrolls = 0 }) {
    const page = this.#browser.page;

    await this.#navigator.gotoActivityLog({ signal });
    this.#bus?.emit(Events.DISCOVERY_STARTED, { runId });
    this.#logger.info('Discovery started', { runId, maxPosts, maxScrolls });

    // Seeding from the database rather than an empty set makes a resumed scan
    // skip everything it already recorded.
    const seen = this.#posts.loadKnownIds(runId);
    const startingCount = seen.size;

    /** @type {Array<Record<string, unknown>>} */
    let buffer = [];
    let passes = 0;
    let emptyPasses = 0;
    let totalSeen = 0;
    let reachedEnd = false;
    let stopReason = 'completed';

    while (true) {
      throwIfAborted(signal);
      if (gate) await gate.wait(signal);

      passes += 1;

      const rows = await this.#extractVisibleRows(signal);
      totalSeen += rows.length;

      let newInPass = 0;
      for (const row of rows) {
        // Ids are derived here rather than inside the page so the logic stays
        // unit-testable in Node — see `deriveFbId`.
        const fbId = deriveFbId(row);
        if (!fbId || seen.has(fbId)) continue;

        seen.add(fbId);
        buffer.push(this.#toPostRecord({ ...row, fbId }));
        newInPass += 1;

        if (maxPosts > 0 && seen.size - startingCount >= maxPosts) break;
      }

      if (buffer.length >= FLUSH_BATCH_SIZE) {
        buffer = this.#flush(runId, buffer, seen.size - startingCount);
      }

      this.#logger.debug('Scan pass complete', {
        pass: passes,
        rowsVisible: rows.length,
        newInPass,
        totalNew: seen.size - startingCount,
      });

      if (maxPosts > 0 && seen.size - startingCount >= maxPosts) {
        stopReason = 'post limit reached';
        break;
      }
      if (maxScrolls > 0 && passes >= maxScrolls) {
        stopReason = 'scroll limit reached';
        break;
      }

      emptyPasses = newInPass === 0 ? emptyPasses + 1 : 0;

      if (await this.#selectors.isPresent(page, 'endOfActivityMarker', 500)) {
        reachedEnd = true;
        stopReason = 'end of activity log';
        break;
      }

      if (emptyPasses >= EMPTY_PASS_LIMIT) {
        reachedEnd = true;
        stopReason = 'no new posts after repeated scrolls';
        break;
      }

      await this.#scrollAndWait(signal);
      await this.#checkpoints.assertClear(page);
      await this.#human.maybeIdle(signal);
    }

    this.#flush(runId, buffer, seen.size - startingCount);

    const discovered = seen.size - startingCount;
    const result = { discovered, seen: totalSeen, passes, reachedEnd, stopReason };

    this.#logger.info('Discovery finished', result);
    this.#bus?.emit(Events.DISCOVERY_COMPLETED, { runId, ...result });

    return result;
  }

  /**
   * Extract descriptors for every currently-rendered row in one round trip.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<Array<Record<string, any>>>}
   */
  async #extractVisibleRows(signal) {
    return this.#retry.run(
      async () => {
        throwIfAborted(signal);
        const { locator } = await this.#selectors.resolveAll(this.#browser.page, 'activityRow', {
          timeout: 6000,
        });

        // Runs inside the page. Must be fully self-contained — no closure over
        // anything in the Node process.
        return locator.evaluateAll((elements) =>
          elements.map((el) => {
            /** @param {Element} node @returns {string} */
            const textOf = (node) => (node?.textContent ?? '').replace(/\s+/g, ' ').trim();

            const anchors = /** @type {HTMLAnchorElement[]} */ ([...el.querySelectorAll('a[href]')]);
            const linkHrefs = anchors.map((a) => a.href).filter(Boolean);

            // Prefer an anchor that looks like a post permalink over the first
            // link in the row, which is usually the author's profile.
            const permalinkAnchor =
              anchors.find((a) => /\/posts\/|story_fbid=|\/photo|\/videos?\/|fbid=|\/permalink/.test(a.href)) ??
              anchors[0];

            const timeNode = el.querySelector('abbr[data-utime], abbr[title], time[datetime]');
            const utime =
              timeNode?.getAttribute('data-utime') ??
              timeNode?.getAttribute('datetime') ??
              timeNode?.getAttribute('title') ??
              '';

            // Facebook renders the relative timestamp as the text of the
            // permalink anchor when no <abbr> is present.
            const anchorTimeText = permalinkAnchor ? textOf(permalinkAnchor) : '';

            const messageNode =
              el.querySelector('[data-ad-comet-preview="message"], [data-ad-preview="message"]') ??
              el.querySelector('div[dir="auto"][style]') ??
              el.querySelector('div[dir="auto"]');

            return {
              text: textOf(el).slice(0, 4000),
              snippet: textOf(messageNode).slice(0, 1000),
              permalink: permalinkAnchor?.href ?? '',
              linkHrefs: linkHrefs.slice(0, 40),
              rawTime: String(utime || anchorTimeText).slice(0, 120),
              imageCount: el.querySelectorAll('img[src]:not([width="16"]):not([height="16"])').length,
              videoCount: el.querySelectorAll('video, [aria-label*="video" i], a[href*="/videos/"]').length,
              ariaLabels: [...el.querySelectorAll('[aria-label]')]
                .map((n) => n.getAttribute('aria-label') ?? '')
                .filter(Boolean)
                .slice(0, 30),
            };
          }),
        );
      },
      {
        label: 'extract activity rows',
        signal,
        recover: async () => this.#navigator.recover(signal),
      },
    );
  }

  /**
   * Scroll down and wait for lazily-loaded rows to arrive.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<void>}
   */
  async #scrollAndWait(signal) {
    const page = this.#browser.page;

    const heightBefore = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
    await this.#human.scrollDown(page, { signal });

    // Wait for either the document to grow or the spinner to clear, whichever
    // happens first, rather than sleeping a fixed interval.
    await this.#retry.waitFor(
      async () => {
        const heightAfter = await page.evaluate(() => document.body.scrollHeight).catch(() => 0);
        if (heightAfter > heightBefore) return true;
        return !(await this.#selectors.isPresent(page, 'activityLoadingSpinner', 300));
      },
      { timeoutMs: TIMEOUTS.SCROLL_SETTLE, intervalMs: 350, label: 'activity log growth', signal },
    );

    await sleep(this.#human.nextDelayMs() * 0.4, signal);
  }

  /**
   * Convert a raw descriptor into a persistable post record.
   *
   * @param {Record<string, any>} row
   * @returns {Record<string, unknown>}
   */
  #toPostRecord(row) {
    const { type } = this.#classifier.classify(row);

    return {
      fbId: row.fbId,
      permalink: row.permalink || null,
      postedAt: parseFacebookDate(row.rawTime) ?? null,
      snippet: (row.snippet || row.text).slice(0, 500),
      rawText: String(row.text ?? '').slice(0, 4000),
      type,
      discoveredAt: Date.now(),
    };
  }

  /**
   * Write a buffer of posts and publish progress.
   *
   * @param {number} runId
   * @param {Array<Record<string, unknown>>} buffer
   * @param {number} totalNew
   * @returns {Array<Record<string, unknown>>} A fresh, empty buffer.
   */
  #flush(runId, buffer, totalNew) {
    if (buffer.length === 0) return buffer;

    const { inserted } = this.#posts.insertDiscoveredBatch(runId, buffer);
    this.#bus?.emit(Events.DISCOVERY_BATCH, { runId, inserted, totalDiscovered: totalNew });

    return [];
  }
}

/**
 * Derive a stable identifier for a row.
 *
 * Facebook's numeric post id is preferred. When it is absent — Activity Log
 * rows for some content types carry no permalink at all — a deterministic hash
 * of the row's text and timestamp stands in. That hash is stable across scroll
 * passes within a session, which is all deduplication requires.
 *
 * Exported for direct unit testing.
 *
 * @param {{permalink?: string, text?: string, rawTime?: string}} row
 * @returns {string}
 */
export function deriveFbId(row) {
  const permalink = row.permalink ?? '';

  const patterns = [
    /story_fbid=(\d+)/,
    /\/posts\/(?:pfbid)?([\w-]+)/,
    /\/photo(?:\.php)?\/?\?fbid=(\d+)/,
    /[?&]fbid=(\d+)/,
    /\/videos\/(?:[\w.-]+\/)?(\d+)/,
    /\/permalink\/(\d+)/,
    /\/reel\/(\d+)/,
  ];

  for (const pattern of patterns) {
    const match = pattern.exec(permalink);
    if (match?.[1]) return match[1];
  }

  const time = String(row.rawTime ?? '').trim();
  const text = String(row.text ?? '').slice(0, 300).trim();

  // Test the components, not the joined string: a bare `"|"` separator is
  // truthy and would produce a stable id for a completely empty row, which
  // would then collide with every other empty row.
  if (!time && !text) return '';

  return `syn_${fnv1a(`${time}|${text}`)}`;
}

/**
 * FNV-1a 32-bit hash, rendered as hex.
 *
 * Chosen over a cryptographic hash because this runs per row on every scroll
 * pass and only needs collision resistance within a single scan.
 *
 * @param {string} text
 * @returns {string}
 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}
