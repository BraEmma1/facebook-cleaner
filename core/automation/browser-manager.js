/**
 * @file Playwright browser lifecycle.
 *
 * Owns exactly one browser, one context and one page for the life of a run.
 * Reusing a single context is what makes the session persist across
 * discover → preview → delete without re-authenticating.
 *
 * ## On fingerprinting
 *
 * A handful of automation tells are removed (`navigator.webdriver`, a missing
 * `chrome` object, empty plugin arrays). This is not evasion of a security
 * control — the user is authenticating normally as themselves, and nothing here
 * touches authentication, rate limits, or access control. It exists because
 * headless-Chromium defaults make an otherwise-legitimate session look forged
 * and trip interstitials that block a person from managing their own data.
 *
 * @module core/automation/browser-manager
 */

import { chromium } from 'playwright';
import { BrowserError, toAppError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * Realistic desktop user agents. Playwright's bundled Chromium reports a
 * `HeadlessChrome` token in headless mode, which is an immediate giveaway.
 */
const USER_AGENTS = Object.freeze([
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
]);

export class BrowserManager {
  /** @type {import('playwright').Browser|null} */
  #browser = null;

  /** @type {import('playwright').BrowserContext|null} */
  #context = null;

  /** @type {import('playwright').Page|null} */
  #page = null;

  /** @type {import('../config/settings-store.js').SettingsStore} */
  #settings;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /** @type {typeof chromium} */
  #launcher;

  /**
   * @param {object} options
   * @param {import('../config/settings-store.js').SettingsStore} options.settings
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   * @param {typeof chromium} [options.launcher] Injectable for tests.
   */
  constructor({ settings, logger, bus = null, launcher = chromium }) {
    this.#settings = settings;
    this.#logger = logger;
    this.#bus = bus;
    this.#launcher = launcher;
  }

  /** @returns {boolean} Whether a live browser is attached. */
  get isRunning() {
    return this.#browser !== null && this.#browser.isConnected();
  }

  /**
   * The active page.
   *
   * @returns {import('playwright').Page}
   * @throws {BrowserError} If no browser is running.
   */
  get page() {
    if (!this.#page || this.#page.isClosed()) throw new BrowserError('No active page; launch() first');
    return this.#page;
  }

  /**
   * The active context.
   *
   * @returns {import('playwright').BrowserContext}
   * @throws {BrowserError}
   */
  get context() {
    if (!this.#context) throw new BrowserError('No active browser context; launch() first');
    return this.#context;
  }

  /**
   * Launch a browser and open a page.
   *
   * @param {object} [options]
   * @param {Record<string, unknown>|null} [options.storageState] Playwright
   *   storage state to restore a previous session.
   * @returns {Promise<import('playwright').Page>}
   * @throws {BrowserError}
   */
  async launch({ storageState = null } = {}) {
    if (this.isRunning && this.#page && !this.#page.isClosed()) return this.#page;

    const settings = this.#settings.getAll();

    try {
      this.#browser = await this.#launcher.launch({
        headless: Boolean(settings.headless),
        slowMo: Number(settings.slowMoMs) || 0,
        args: [
          // Removes the `navigator.webdriver` flag at the source rather than
          // patching it after the fact.
          '--disable-blink-features=AutomationControlled',
          '--disable-dev-shm-usage',
          '--no-first-run',
          '--no-default-browser-check',
          '--disable-features=IsolateOrigins,site-per-process',
          '--window-size=' + `${settings.viewportWidth},${settings.viewportHeight}`,
        ],
        ignoreDefaultArgs: ['--enable-automation'],
        ...(settings.proxyUrl ? { proxy: { server: String(settings.proxyUrl) } } : {}),
      });

      this.#context = await this.#browser.newContext({
        viewport: { width: Number(settings.viewportWidth), height: Number(settings.viewportHeight) },
        userAgent: pickUserAgent(),
        locale: String(settings.locale || 'en-US'),
        ...(settings.timezone ? { timezoneId: String(settings.timezone) } : {}),
        deviceScaleFactor: 1,
        hasTouch: false,
        isMobile: false,
        javaScriptEnabled: true,
        ...(storageState ? { storageState } : {}),
      });

      this.#context.setDefaultTimeout(Number(settings.actionTimeoutMs));
      this.#context.setDefaultNavigationTimeout(Number(settings.navigationTimeoutMs));

      await this.#applyStealthPatches(this.#context);

      this.#page = await this.#context.newPage();
      this.#attachDiagnostics(this.#page);

      this.#logger.info('Browser launched', {
        headless: settings.headless,
        viewport: `${settings.viewportWidth}x${settings.viewportHeight}`,
        restoredSession: Boolean(storageState),
      });
      this.#bus?.emit(Events.BROWSER_LAUNCHED, { headless: settings.headless });

      return this.#page;
    } catch (err) {
      await this.close();
      const appError = toAppError(err, 'Browser launch failed');

      // Playwright's own message for this is a multi-line ASCII box telling the
      // user to run `npx playwright install`. That is unreadable inside a UI
      // error banner and names a command that is not this project's. Replace it
      // with one actionable sentence.
      if (/Executable doesn't exist|playwright install/i.test(appError.message)) {
        throw new BrowserError(
          'The automation browser is not installed yet. Open a terminal in the FB Cleaner ' +
            'folder, run "npm run playwright:install", then start the run again.',
          { cause: /** @type {Error} */ (err), context: { reason: 'browser-not-installed' } },
        );
      }

      throw new BrowserError(`Could not launch browser: ${appError.message}`, {
        cause: /** @type {Error} */ (err),
        context: { headless: settings.headless },
      });
    }
  }

  /**
   * Neutralise the most commonly-checked headless artefacts.
   *
   * @param {import('playwright').BrowserContext} context
   * @returns {Promise<void>}
   */
  async #applyStealthPatches(context) {
    await context.addInitScript(() => {
      // `navigator.webdriver` is `true` under automation; real browsers report
      // `false` (or omit it entirely).
      Object.defineProperty(navigator, 'webdriver', { get: () => false });

      // Headless Chromium exposes no plugins and no mime types; a real desktop
      // Chrome always has at least the built-in PDF viewer entries.
      Object.defineProperty(navigator, 'plugins', {
        get: () => [
          { name: 'PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
          { name: 'Chrome PDF Viewer', filename: 'internal-pdf-viewer', description: 'Portable Document Format' },
        ],
      });

      Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });

      // `window.chrome` is absent in headless builds.
      if (!(/** @type {any} */ (window).chrome)) {
        /** @type {any} */ (window).chrome = { runtime: {}, loadTimes: () => {}, csi: () => {} };
      }

      // Headless returns `denied` for notifications regardless of the stored
      // permission, which disagrees with `Notification.permission`.
      const originalQuery = navigator.permissions?.query?.bind(navigator.permissions);
      if (originalQuery) {
        /** @type {any} */ (navigator.permissions).query = (parameters) =>
          parameters?.name === 'notifications'
            ? Promise.resolve({ state: Notification.permission, name: 'notifications', onchange: null })
            : originalQuery(parameters);
      }
    });
  }

  /**
   * Wire page-level diagnostics into the logger.
   *
   * @param {import('playwright').Page} page
   * @returns {void}
   */
  #attachDiagnostics(page) {
    page.on('pageerror', (err) => {
      this.#logger.debug('Page script error', { message: err.message });
    });
    page.on('crash', () => {
      this.#logger.error('Page crashed');
      this.#bus?.emit(Events.BROWSER_CLOSED, { reason: 'crash' });
    });
    page.on('close', () => {
      this.#logger.debug('Page closed');
    });
    page.on('dialog', async (dialog) => {
      // Native `window.confirm`/`alert` would block the automation loop
      // indefinitely. Facebook rarely uses them, but an unhandled one is a
      // guaranteed hang, so always dismiss.
      this.#logger.warn('Native dialog auto-dismissed', { type: dialog.type(), message: dialog.message() });
      await dialog.dismiss().catch(() => {});
    });
  }

  /**
   * Export the current cookies/localStorage for persistence.
   *
   * @returns {Promise<Record<string, unknown>|null>}
   */
  async exportStorageState() {
    if (!this.#context) return null;
    try {
      return await this.#context.storageState();
    } catch (err) {
      this.#logger.warn('Could not export storage state', { error: String(err) });
      return null;
    }
  }

  /**
   * Open an additional page in the same context. Used for screenshotting a
   * post's permalink without disturbing the scanner's scroll position.
   *
   * @returns {Promise<import('playwright').Page>}
   */
  async newPage() {
    const page = await this.context.newPage();
    this.#attachDiagnostics(page);
    return page;
  }

  /**
   * Close everything. Idempotent and never throws — shutdown paths call this
   * from `finally` blocks where a second failure would mask the first.
   *
   * @returns {Promise<void>}
   */
  async close() {
    const closers = [
      async () => this.#page && !this.#page.isClosed() && (await this.#page.close()),
      async () => this.#context && (await this.#context.close()),
      async () => this.#browser && (await this.#browser.close()),
    ];

    for (const closer of closers) {
      try {
        await closer();
      } catch (err) {
        this.#logger.debug('Ignored error during browser teardown', { error: String(err) });
      }
    }

    this.#page = null;
    this.#context = null;
    this.#browser = null;
    this.#bus?.emit(Events.BROWSER_CLOSED, { reason: 'requested' });
    this.#logger.info('Browser closed');
  }
}

/**
 * Choose a user agent matching the host platform, so the UA string agrees with
 * the other signals the browser reports.
 *
 * @returns {string}
 */
function pickUserAgent() {
  if (process.platform === 'darwin') return USER_AGENTS[1];
  if (process.platform === 'linux') return USER_AGENTS[2];
  return USER_AGENTS[0];
}
