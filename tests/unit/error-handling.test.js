/**
 * @file Error handling, checkpoint detection and confirmation recovery.
 *
 * @module tests/unit/error-handling
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ErrorReporter } from '../../core/automation/error-reporter.js';
import { CheckpointDetector } from '../../core/automation/checkpoint-detector.js';
import { ConfirmationHandler } from '../../core/automation/confirmation-handler.js';
import { createNullLogger } from '../../core/services/logger.js';
import { EventBus, Events } from '../../core/utils/event-bus.js';
import {
  AbortedError,
  CheckpointError,
  DeletionError,
  TimeoutError,
} from '../../core/utils/errors.js';

/** @type {EventBus} */
let bus;

/** A screenshot service that records calls without touching the filesystem. */
function fakeScreenshots() {
  return {
    capture: vi.fn(async () => '/tmp/shot.png'),
    captureFailure: vi.fn(async () => '/tmp/failure.png'),
    captureCheckpoint: vi.fn(async () => '/tmp/checkpoint.png'),
  };
}

/**
 * A fake Playwright page.
 *
 * @param {object} [options]
 * @param {string} [options.url]
 * @param {string} [options.bodyText]
 * @returns {Record<string, any>}
 */
function fakePage({ url = 'https://www.facebook.com/me/allactivity', bodyText = 'Your activity' } = {}) {
  return {
    isClosed: () => false,
    url: () => url,
    locator: vi.fn(() => ({ innerText: vi.fn(async () => bodyText) })),
    keyboard: { press: vi.fn(async () => {}) },
  };
}

beforeEach(() => {
  bus = new EventBus();
});

describe('ErrorReporter', () => {
  it('normalises a raw error and captures a screenshot', async () => {
    const screenshots = fakeScreenshots();
    const reporter = new ErrorReporter({ screenshots, logger: createNullLogger(), bus });

    const report = await reporter.report(new Error('Timeout 30000ms exceeded'), {
      scope: 'delete-engine',
      page: fakePage(),
    });

    expect(report.code).toBe('TIMEOUT_ERROR');
    expect(report.retryable).toBe(true);
    expect(report.fatal).toBe(false);
    expect(screenshots.captureFailure).toHaveBeenCalled();
  });

  it('marks a checkpoint as fatal and captures it full-page', async () => {
    const screenshots = fakeScreenshots();
    const reporter = new ErrorReporter({ screenshots, logger: createNullLogger(), bus });

    const report = await reporter.report(new CheckpointError('captcha', { kind: 'captcha' }), {
      scope: 'delete-engine',
      page: fakePage(),
    });

    expect(report.fatal).toBe(true);
    expect(screenshots.captureCheckpoint).toHaveBeenCalled();
    expect(screenshots.captureFailure).not.toHaveBeenCalled();
  });

  it('treats an operator abort as routine, not a fault', async () => {
    const screenshots = fakeScreenshots();
    const reporter = new ErrorReporter({ screenshots, logger: createNullLogger(), bus });

    const report = await reporter.report(new AbortedError(), { scope: 'run', page: fakePage() });

    expect(report.fatal).toBe(true);
    expect(report.code).toBe('ABORTED');
    // No screenshot, no error-level noise for a deliberate stop.
    expect(screenshots.captureFailure).not.toHaveBeenCalled();
  });

  it('works without a page', async () => {
    const screenshots = fakeScreenshots();
    const reporter = new ErrorReporter({ screenshots, logger: createNullLogger(), bus });

    const report = await reporter.report(new Error('no browser here'), { scope: 'startup' });
    expect(report.screenshot).toBeNull();
  });

  it('publishes a post-failure event', async () => {
    /** @type {any[]} */
    const failures = [];
    bus.on(Events.POST_FAILED, (payload) => failures.push(payload));

    const reporter = new ErrorReporter({ screenshots: fakeScreenshots(), logger: createNullLogger(), bus });
    await reporter.reportPostFailure(new DeletionError('menu missing', { postId: '7' }), {
      post: { id: 7, fbId: 'fb7', snippet: 'a post', permalink: '' },
      page: fakePage(),
      attempt: 2,
    });

    expect(failures[0]).toMatchObject({ postId: 7, fbId: 'fb7', attempt: 2 });
  });

  it('does not publish a post-failure event for an abort', async () => {
    /** @type {any[]} */
    const failures = [];
    bus.on(Events.POST_FAILED, (payload) => failures.push(payload));

    const reporter = new ErrorReporter({ screenshots: fakeScreenshots(), logger: createNullLogger(), bus });
    await reporter.reportPostFailure(new AbortedError(), {
      post: { id: 1, fbId: 'fb1', snippet: '', permalink: '' },
    });

    expect(failures).toHaveLength(0);
  });

  it('does not let a screenshot failure mask the original error', async () => {
    const screenshots = fakeScreenshots();
    screenshots.captureFailure.mockResolvedValue(null);

    const reporter = new ErrorReporter({ screenshots, logger: createNullLogger(), bus });
    const report = await reporter.report(new TimeoutError('slow'), { scope: 'x', page: fakePage() });

    expect(report.message).toBe('slow');
    expect(report.screenshot).toBeNull();
  });
});

describe('CheckpointDetector', () => {
  /**
   * Build a detector over scripted signals.
   *
   * @param {object} [options]
   * @param {boolean} [options.captchaPresent]
   * @returns {CheckpointDetector}
   */
  function build({ captchaPresent = false } = {}) {
    const packStore = /** @type {any} */ ({
      getCheckpointSignals: () => ({
        urlFragments: ['/checkpoint/', '/two_factor'],
        textFragments: ['confirm your identity', "you're temporarily blocked"],
      }),
    });
    const selectors = /** @type {any} */ ({ isPresent: vi.fn(async () => captchaPresent) });
    return new CheckpointDetector({ packStore, selectors, logger: createNullLogger(), bus });
  }

  it('detects a checkpoint URL', async () => {
    const found = await build().detect(fakePage({ url: 'https://www.facebook.com/checkpoint/123' }));
    expect(found).toMatchObject({ kind: 'unknown', signal: 'url:/checkpoint/' });
  });

  it('classifies a two-factor URL', async () => {
    const found = await build().detect(fakePage({ url: 'https://www.facebook.com/two_factor/x' }));
    expect(found.kind).toBe('two_factor');
  });

  it('detects identity-confirmation text', async () => {
    const found = await build().detect(fakePage({ bodyText: 'Please confirm your identity to continue' }));
    expect(found.kind).toBe('identity');
  });

  it('classifies a temporary block as rate limiting', async () => {
    const found = await build().detect(fakePage({ bodyText: "Sorry, you're temporarily blocked" }));
    expect(found.kind).toBe('rate_limit');
  });

  it('detects a CAPTCHA element', async () => {
    const found = await build({ captchaPresent: true }).detect(fakePage());
    expect(found.kind).toBe('captcha');
  });

  it('returns null on a normal page', async () => {
    expect(await build().detect(fakePage())).toBeNull();
  });

  it('returns null for a closed page rather than throwing', async () => {
    const closed = { ...fakePage(), isClosed: () => true };
    expect(await build().detect(/** @type {any} */ (closed))).toBeNull();
  });

  it('publishes a detection event', async () => {
    /** @type {any[]} */
    const seen = [];
    bus.on(Events.CHECKPOINT_DETECTED, (payload) => seen.push(payload));

    await build().detect(fakePage({ url: 'https://www.facebook.com/checkpoint/1' }));
    expect(seen).toHaveLength(1);
  });

  it('assertClear throws on a checkpoint', async () => {
    await expect(
      build().assertClear(fakePage({ url: 'https://www.facebook.com/checkpoint/1' })),
    ).rejects.toBeInstanceOf(CheckpointError);
  });

  it('assertClear passes on a normal page', async () => {
    await expect(build().assertClear(fakePage())).resolves.toBeUndefined();
  });

  it('is case-insensitive on text signals', async () => {
    const found = await build().detect(fakePage({ bodyText: 'PLEASE CONFIRM YOUR IDENTITY' }));
    expect(found).not.toBeNull();
  });
});

describe('ConfirmationHandler', () => {
  /**
   * Build a handler over scripted selector outcomes.
   *
   * @param {object} options
   * @param {boolean} options.dialogAppears
   * @param {boolean} [options.confirmFound]
   * @param {number} [options.dialogPersistsFor] Extra rounds the dialog stays open.
   * @returns {{handler: ConfirmationHandler, clicks: string[]}}
   */
  function build({ dialogAppears, confirmFound = true, dialogPersistsFor = 0 }) {
    /** @type {string[]} */
    const clicks = [];
    let presenceChecks = 0;

    const selectors = /** @type {any} */ ({
      tryResolve: vi.fn(async (_scope, key) => {
        if (key === 'confirmDialog') return dialogAppears ? { locator: {} } : null;
        if (key === 'confirmDeleteButton') {
          return confirmFound
            ? { locator: { innerText: async () => 'Delete' } }
            : null;
        }
        if (key === 'dialogCancelButton') return { locator: { click: async () => clicks.push('cancel') } };
        return null;
      }),
      isPresent: vi.fn(async (_scope, key) => {
        if (key !== 'confirmDialog') return false;
        presenceChecks += 1;
        return presenceChecks <= dialogPersistsFor;
      }),
    });

    const human = /** @type {any} */ ({
      readPause: vi.fn(async () => {}),
      click: vi.fn(async () => clicks.push('confirm')),
    });

    return {
      handler: new ConfirmationHandler({ selectors, human, logger: createNullLogger() }),
      clicks,
    };
  }

  it('accepts a dialog when one appears', async () => {
    const { handler, clicks } = build({ dialogAppears: true });
    const result = await handler.accept(fakePage(), { timeoutMs: 50 });

    expect(result).toMatchObject({ confirmed: true, dialogAppeared: true });
    expect(clicks).toContain('confirm');
  });

  it('treats no dialog as success, not failure', async () => {
    // Several Facebook content types delete with no confirmation at all.
    const { handler, clicks } = build({ dialogAppears: false });
    const result = await handler.accept(fakePage(), { timeoutMs: 50 });

    expect(result).toMatchObject({ confirmed: true, dialogAppeared: false });
    expect(clicks).toHaveLength(0);
  });

  it('throws a retryable error when the dialog has no confirm control', async () => {
    const { handler } = build({ dialogAppears: true, confirmFound: false });

    await expect(handler.accept(fakePage(), { timeoutMs: 50 })).rejects.toBeInstanceOf(DeletionError);
  });

  it('handles a chained multi-step dialog', async () => {
    const { handler, clicks } = build({ dialogAppears: true, dialogPersistsFor: 1 });
    await handler.accept(fakePage(), { timeoutMs: 50 });

    expect(clicks.filter((c) => c === 'confirm').length).toBeGreaterThanOrEqual(2);
  });

  it('stops after maxSteps rather than looping forever', async () => {
    const { handler, clicks } = build({ dialogAppears: true, dialogPersistsFor: 99 });
    await handler.accept(fakePage(), { timeoutMs: 50, maxSteps: 2 });

    expect(clicks.filter((c) => c === 'confirm')).toHaveLength(2);
  });

  it('dismisses a dialog on request', async () => {
    const { handler, clicks } = build({ dialogAppears: true });
    await expect(handler.dismiss(fakePage())).resolves.toBe(true);
    expect(clicks).toContain('cancel');
  });

  it('reports nothing to dismiss when no dialog is open', async () => {
    const { handler } = build({ dialogAppears: false });
    await expect(handler.dismiss(fakePage())).resolves.toBe(false);
  });
});
