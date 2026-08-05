/**
 * @file Facebook session persistence and manual login.
 *
 * ## Authentication policy
 *
 * The application never sees, stores, types, or transmits credentials. Login is
 * performed by the human in a visible browser window; this class only waits for
 * the page to stop being the login page, then persists the resulting cookie jar
 * exactly as the browser produced it.
 *
 * That is also why `waitForManualLogin` polls for a *logged-in marker* instead
 * of watching the login form: it never needs to know what happened in between,
 * including 2FA, device confirmation, or a password reset.
 *
 * @module core/automation/session-manager
 */

import { readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { FB_URLS, TIMEOUTS } from '../config/constants.js';
import { sleep, throwIfAborted } from '../utils/async.js';
import { SessionError, CheckpointError } from '../utils/errors.js';
import { Events } from '../utils/event-bus.js';

/**
 * @typedef {object} SessionInfo
 * @property {boolean} authenticated
 * @property {string|null} displayName
 * @property {string|null} accountId
 * @property {number|null} savedAt Epoch ms when the state file was written.
 */

export class SessionManager {
  /** @type {string} */
  #sessionFile;

  /** @type {import('./browser-manager.js').BrowserManager} */
  #browser;

  /** @type {import('./selector-resolver.js').SelectorResolver} */
  #selectors;

  /** @type {import('./checkpoint-detector.js').CheckpointDetector} */
  #checkpoints;

  /** @type {import('../services/logger.js').Logger} */
  #logger;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /** @type {SessionInfo} */
  #info = { authenticated: false, displayName: null, accountId: null, savedAt: null };

  /**
   * @param {object} options
   * @param {string} options.sessionFile Absolute path to the storage-state JSON.
   * @param {import('./browser-manager.js').BrowserManager} options.browser
   * @param {import('./selector-resolver.js').SelectorResolver} options.selectors
   * @param {import('./checkpoint-detector.js').CheckpointDetector} options.checkpoints
   * @param {import('../services/logger.js').Logger} options.logger
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   */
  constructor({ sessionFile, browser, selectors, checkpoints, logger, bus = null }) {
    this.#sessionFile = sessionFile;
    this.#browser = browser;
    this.#selectors = selectors;
    this.#checkpoints = checkpoints;
    this.#logger = logger;
    this.#bus = bus;
  }

  /** @returns {SessionInfo} A copy of the last known session state. */
  get info() {
    return { ...this.#info };
  }

  /** @returns {boolean} Whether a saved session file exists on disk. */
  hasSavedSession() {
    return existsSync(this.#sessionFile);
  }

  /**
   * Load the saved Playwright storage state.
   *
   * @returns {Record<string, unknown>|null} `null` if absent or unreadable.
   */
  loadStorageState() {
    if (!this.hasSavedSession()) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.#sessionFile, 'utf8'));
      this.#info.savedAt = statSync(this.#sessionFile).mtimeMs;
      return parsed;
    } catch (err) {
      this.#logger.warn('Saved session unreadable; starting fresh', { error: String(err) });
      return null;
    }
  }

  /**
   * Persist the browser's current cookies and origin storage.
   *
   * @returns {Promise<boolean>} Whether the state was written.
   */
  async saveStorageState() {
    const state = await this.#browser.exportStorageState();
    if (!state) return false;

    try {
      writeFileSync(this.#sessionFile, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
      this.#info.savedAt = Date.now();
      this.#logger.info('Session saved');
      return true;
    } catch (err) {
      this.#logger.warn('Could not save session', { error: String(err) });
      return false;
    }
  }

  /**
   * Delete the stored session and clear the live browser context.
   *
   * @returns {Promise<void>}
   */
  async logout() {
    try {
      if (this.#browser.isRunning) {
        await this.#browser.context.clearCookies();
        await this.#browser.context.clearPermissions();
      }
    } catch (err) {
      this.#logger.debug('Could not clear live context during logout', { error: String(err) });
    }

    try {
      if (existsSync(this.#sessionFile)) rmSync(this.#sessionFile, { force: true });
    } catch (err) {
      this.#logger.warn('Could not remove session file', { error: String(err) });
    }

    this.#info = { authenticated: false, displayName: null, accountId: null, savedAt: null };
    this.#bus?.emit(Events.SESSION_CHANGED, this.info);
    this.#logger.info('Logged out; stored session removed');
  }

  /**
   * Determine whether the current page represents an authenticated session.
   *
   * @param {object} [options]
   * @param {boolean} [options.navigate] Navigate to the Facebook home page
   *   first. Skip when the caller already knows where the page is.
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<boolean>}
   */
  async isAuthenticated({ navigate = true, signal } = {}) {
    const page = this.#browser.page;

    if (navigate) {
      await page.goto(FB_URLS.HOME, { waitUntil: 'domcontentloaded' }).catch(() => {});
      await sleep(1200, signal);
    }

    await this.#checkpoints.assertClear(page);

    const loggedIn = await this.#selectors.isPresent(page, 'loggedInMarker', 2500);
    if (loggedIn) {
      this.#info.authenticated = true;
      return true;
    }

    const loginVisible = await this.#selectors.isPresent(page, 'loginForm', 1500);
    this.#info.authenticated = !loginVisible && (await this.#looksLoggedInByCookie());
    return this.#info.authenticated;
  }

  /**
   * Cookie-based fallback for the ambiguous case where neither the login form
   * nor a logged-in marker is visible (interstitials, slow renders).
   *
   * `c_user` is present only on an authenticated Facebook session.
   *
   * @returns {Promise<boolean>}
   */
  async #looksLoggedInByCookie() {
    try {
      const cookies = await this.#browser.context.cookies(FB_URLS.BASE);
      const user = cookies.find((c) => c.name === 'c_user' && c.value);
      if (user) {
        this.#info.accountId = user.value;
        return true;
      }
    } catch {
      /* fall through */
    }
    return false;
  }

  /**
   * Open the login page and wait for the human to complete authentication.
   *
   * Polls for a logged-in marker rather than driving the form, so 2FA, device
   * confirmation and CAPTCHA are all handled by the person, not by us.
   *
   * @param {object} [options]
   * @param {number} [options.timeoutMs]
   * @param {AbortSignal} [options.signal]
   * @param {(secondsRemaining: number) => void} [options.onTick] Progress callback.
   * @returns {Promise<SessionInfo>}
   * @throws {SessionError} On timeout.
   */
  async waitForManualLogin({ timeoutMs = TIMEOUTS.MANUAL_LOGIN, signal, onTick } = {}) {
    const page = this.#browser.page;

    this.#logger.info('Waiting for manual login', { timeoutMs });
    await page.goto(FB_URLS.LOGIN, { waitUntil: 'domcontentloaded' }).catch(() => {});
    await this.dismissInterstitials();

    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      throwIfAborted(signal);

      // A CAPTCHA during *manual* login is the user's to solve, so it is not an
      // error here — only report and keep waiting.
      const checkpoint = await this.#checkpoints.detect(page);
      if (checkpoint) {
        this.#logger.info('Facebook is asking for verification; waiting for the user', {
          kind: checkpoint.kind,
        });
        this.#bus?.emit(Events.CHECKPOINT_DETECTED, { ...checkpoint, duringLogin: true });
      }

      if (await this.#selectors.isPresent(page, 'loggedInMarker', 1200)) {
        await sleep(1500, signal);
        await this.#captureIdentity();
        await this.saveStorageState();
        this.#info.authenticated = true;
        this.#bus?.emit(Events.SESSION_CHANGED, this.info);
        this.#logger.info('Login detected', { displayName: this.#info.displayName });
        return this.info;
      }

      onTick?.(Math.max(0, Math.round((deadline - Date.now()) / 1000)));
      await sleep(2000, signal);
    }

    throw new SessionError('Timed out waiting for manual login', { timeoutMs });
  }

  /**
   * Restore a saved session, verifying it still works.
   *
   * @param {object} [options]
   * @param {AbortSignal} [options.signal]
   * @returns {Promise<SessionInfo>}
   * @throws {SessionError} When no valid session can be restored.
   * @throws {CheckpointError} When Facebook demands verification.
   */
  async restore({ signal } = {}) {
    const state = this.loadStorageState();
    if (!state) throw new SessionError('No saved session to restore');

    await this.#browser.launch({ storageState: state });
    await this.dismissInterstitials();

    if (!(await this.isAuthenticated({ signal }))) {
      throw new SessionError('Saved session is no longer valid; please log in again');
    }

    await this.#captureIdentity();
    this.#bus?.emit(Events.SESSION_CHANGED, this.info);
    this.#logger.info('Session restored', { displayName: this.#info.displayName });
    return this.info;
  }

  /**
   * Read the signed-in account's display name and numeric id.
   *
   * Best-effort: the name is cosmetic (shown on the dashboard), so failure to
   * read it must never block a run.
   *
   * @returns {Promise<void>}
   */
  async #captureIdentity() {
    const page = this.#browser.page;

    try {
      const cookies = await this.#browser.context.cookies(FB_URLS.BASE);
      this.#info.accountId = cookies.find((c) => c.name === 'c_user')?.value ?? null;
    } catch {
      /* non-fatal */
    }

    try {
      const menu = await this.#selectors.tryResolve(page, 'accountMenuButton', { timeout: 2500 });
      if (menu) {
        const label = await menu.locator.getAttribute('aria-label').catch(() => null);
        // Facebook renders this as "Your profile, Jane Doe".
        const fromLabel = label?.replace(/^(your profile|account)[,:]?\s*/i, '').trim();
        if (fromLabel && fromLabel.length > 1 && !/^(your profile|account)$/i.test(fromLabel)) {
          this.#info.displayName = fromLabel;
          return;
        }
      }

      const profileLink = page.locator('a[href*="/me/"], a[aria-label*="profile" i]').first();
      const text = await profileLink.getAttribute('aria-label').catch(() => null);
      if (text) this.#info.displayName = text.replace(/^(your profile|account)[,:]?\s*/i, '').trim() || null;
    } catch (err) {
      this.#logger.debug('Could not read display name', { error: String(err) });
    }
  }

  /**
   * Dismiss cookie banners and "not now" nags that overlay the page.
   *
   * @param {number} [maxAttempts]
   * @returns {Promise<number>} How many interstitials were dismissed.
   */
  async dismissInterstitials(maxAttempts = 3) {
    const page = this.#browser.page;
    let dismissed = 0;

    for (let i = 0; i < maxAttempts; i += 1) {
      const banner = await this.#selectors.tryResolve(page, 'cookieBanner', { timeout: 900 });
      if (banner) {
        await banner.locator.click({ timeout: 3000 }).catch(() => {});
        dismissed += 1;
        await sleep(700);
        continue;
      }

      const nag = await this.#selectors.tryResolve(page, 'genericDismissButton', { timeout: 700 });
      if (nag) {
        await nag.locator.click({ timeout: 3000 }).catch(() => {});
        dismissed += 1;
        await sleep(600);
        continue;
      }

      break;
    }

    if (dismissed > 0) this.#logger.debug('Dismissed interstitials', { count: dismissed });
    return dismissed;
  }

  /**
   * Sign out through the Facebook UI, then clear local state.
   *
   * Preferred over dropping cookies alone, because it invalidates the session
   * server-side too.
   *
   * @param {AbortSignal} [signal]
   * @returns {Promise<boolean>} Whether the UI logout succeeded.
   */
  async logoutViaUi(signal) {
    try {
      const page = this.#browser.page;
      await page.goto(FB_URLS.HOME, { waitUntil: 'domcontentloaded' });

      const menu = await this.#selectors.resolve(page, 'accountMenuButton', { timeout: 5000 });
      await menu.locator.click();
      await sleep(1200, signal);

      const item = await this.#selectors.resolve(page, 'logoutMenuItem', { timeout: 5000 });
      await item.locator.click();
      await sleep(2500, signal);

      await this.logout();
      return true;
    } catch (err) {
      this.#logger.warn('UI logout failed; clearing local session only', { error: String(err) });
      await this.logout();
      return false;
    }
  }
}
