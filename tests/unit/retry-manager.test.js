/**
 * @file Retry policy and error-handling behaviour.
 *
 * @module tests/unit/retry-manager
 */

import { describe, it, expect, vi } from 'vitest';
import { RetryManager } from '../../core/automation/retry-manager.js';
import { createNullLogger } from '../../core/services/logger.js';
import {
  AbortedError,
  CheckpointError,
  ValidationError,
  TimeoutError,
  AppError,
} from '../../core/utils/errors.js';

/**
 * Build a retry manager with fast, deterministic timing.
 *
 * @param {Record<string, any>} [overrides]
 * @returns {RetryManager}
 */
function createRetry(overrides = {}) {
  const values = { maxRetries: 2, retryDelayMs: 5, retryBackoffFactor: 2, ...overrides };
  const settings = /** @type {any} */ ({ get: (key) => values[key] });
  return new RetryManager({ settings, logger: createNullLogger() });
}

describe('RetryManager', () => {
  it('returns the result when the first attempt succeeds', async () => {
    const retry = createRetry();
    const fn = vi.fn(async () => 'ok');
    await expect(retry.run(fn)).resolves.toBe('ok');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('retries a retryable failure and succeeds', async () => {
    const retry = createRetry();
    let attempts = 0;

    const result = await retry.run(async () => {
      attempts += 1;
      if (attempts < 3) throw new TimeoutError('slow');
      return 'recovered';
    });

    expect(result).toBe('recovered');
    expect(attempts).toBe(3);
  });

  it('passes the attempt number to the operation', async () => {
    const retry = createRetry();
    /** @type {number[]} */
    const seen = [];

    await retry.run(async (attempt) => {
      seen.push(attempt);
      if (attempt < 2) throw new TimeoutError('again');
      return true;
    });

    expect(seen).toEqual([1, 2]);
  });

  it('gives up after maxRetries and rethrows the last error', async () => {
    const retry = createRetry({ maxRetries: 2 });
    const fn = vi.fn(async () => { throw new TimeoutError('persistent'); });

    await expect(retry.run(fn)).rejects.toThrow('persistent');
    // Initial attempt plus two retries.
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('does not retry a non-retryable error', async () => {
    const retry = createRetry();
    const fn = vi.fn(async () => { throw new AppError('fatal', { code: 'X', retryable: false }); });

    await expect(retry.run(fn)).rejects.toThrow('fatal');
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never retries a checkpoint, even with an override that says otherwise', async () => {
    // Retrying a CAPTCHA is both futile and escalates the account's standing.
    const retry = createRetry();
    const fn = vi.fn(async () => { throw new CheckpointError('captcha', { kind: 'captcha' }); });

    await expect(retry.run(fn, { isRetryable: () => true })).rejects.toBeInstanceOf(CheckpointError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never retries an abort', async () => {
    const retry = createRetry();
    const fn = vi.fn(async () => { throw new AbortedError(); });

    await expect(retry.run(fn, { isRetryable: () => true })).rejects.toBeInstanceOf(AbortedError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('never retries a validation error', async () => {
    const retry = createRetry();
    const fn = vi.fn(async () => { throw new ValidationError('bad input'); });

    await expect(retry.run(fn, { isRetryable: () => true })).rejects.toBeInstanceOf(ValidationError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('runs the recovery hook before each retry', async () => {
    const retry = createRetry({ maxRetries: 2 });
    const recover = vi.fn();
    let attempts = 0;

    await retry.run(
      async () => {
        attempts += 1;
        if (attempts < 3) throw new TimeoutError('again');
        return 'ok';
      },
      { recover },
    );

    // Recovery runs before retry 2 and retry 3, not before the first attempt.
    expect(recover).toHaveBeenCalledTimes(2);
  });

  it('continues when the recovery hook itself fails', async () => {
    const retry = createRetry();
    let attempts = 0;

    const result = await retry.run(
      async () => {
        attempts += 1;
        if (attempts < 2) throw new TimeoutError('again');
        return 'ok';
      },
      { recover: async () => { throw new Error('recovery blew up'); } },
    );

    expect(result).toBe('ok');
  });

  it('honours an isRetryable override for ordinary errors', async () => {
    const retry = createRetry();
    const fn = vi.fn(async () => { throw new AppError('normally fatal', { code: 'X', retryable: false }); });

    await expect(retry.run(fn, { isRetryable: () => true })).rejects.toThrow('normally fatal');
    expect(fn).toHaveBeenCalledTimes(3);
  });

  it('aborts between attempts when the signal fires', async () => {
    const retry = createRetry({ maxRetries: 5, retryDelayMs: 50 });
    const controller = new AbortController();
    const fn = vi.fn(async () => { throw new TimeoutError('again'); });

    const promise = retry.run(fn, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);

    await expect(promise).rejects.toBeInstanceOf(AbortedError);
    expect(fn.mock.calls.length).toBeLessThan(5);
  });

  it('normalises a raw Error into an AppError', async () => {
    const retry = createRetry({ maxRetries: 0 });
    await expect(retry.run(async () => { throw new Error('Timeout 5000ms exceeded'); })).rejects.toBeInstanceOf(
      TimeoutError,
    );
  });

  describe('waitFor', () => {
    it('resolves as soon as the predicate is truthy', async () => {
      const retry = createRetry();
      let calls = 0;

      const result = await retry.waitFor(
        async () => {
          calls += 1;
          return calls >= 3 ? 'found' : null;
        },
        { timeoutMs: 2000, intervalMs: 10 },
      );

      expect(result).toBe('found');
    });

    it('returns null on timeout', async () => {
      const retry = createRetry();
      const result = await retry.waitFor(async () => false, { timeoutMs: 60, intervalMs: 10 });
      expect(result).toBeNull();
    });

    it('keeps polling when the predicate throws', async () => {
      const retry = createRetry();
      let calls = 0;

      const result = await retry.waitFor(
        async () => {
          calls += 1;
          if (calls < 3) throw new Error('transient DOM error');
          return true;
        },
        { timeoutMs: 2000, intervalMs: 10 },
      );

      expect(result).toBe(true);
    });

    it('rejects when aborted', async () => {
      const retry = createRetry();
      const controller = new AbortController();
      const promise = retry.waitFor(async () => false, { timeoutMs: 5000, intervalMs: 10, signal: controller.signal });
      setTimeout(() => controller.abort(), 25);
      await expect(promise).rejects.toBeInstanceOf(AbortedError);
    });
  });
});
