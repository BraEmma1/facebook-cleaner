/**
 * @file Core utilities: time parsing, randomness, CSV, async primitives.
 *
 * @module tests/unit/utils
 */

import { describe, it, expect, vi } from 'vitest';
import { parseFacebookDate, formatDuration, yearBounds, monthBounds } from '../../core/utils/time.js';
import { gaussianInRange, seededRandom, randomInt, chance, shuffle, logNormalInRange } from '../../core/utils/random.js';
import { escapeCsvField, toCsv } from '../../core/utils/csv.js';
import { sleep, PauseGate, Mutex, withTimeout } from '../../core/utils/async.js';
import { AbortedError, toAppError, CheckpointError, TimeoutError } from '../../core/utils/errors.js';
import { EventBus } from '../../core/utils/event-bus.js';

describe('parseFacebookDate', () => {
  const now = new Date(2024, 5, 15, 12, 0, 0).getTime();

  it('parses a unix epoch in seconds', () => {
    expect(parseFacebookDate('1560600000')).toBe(1560600000000);
  });

  it('parses a unix epoch in milliseconds', () => {
    expect(parseFacebookDate('1560600000000')).toBe(1560600000000);
  });

  it('parses relative minutes and hours', () => {
    expect(parseFacebookDate('5 m', now)).toBe(now - 5 * 60_000);
    expect(parseFacebookDate('2 hrs', now)).toBe(now - 2 * 3_600_000);
    expect(parseFacebookDate('3 days ago', now)).toBe(now - 3 * 86_400_000);
  });

  it('parses "just now"', () => {
    expect(parseFacebookDate('just now', now)).toBe(now);
  });

  it('parses "Yesterday at 09:12"', () => {
    const result = parseFacebookDate('Yesterday at 09:12', now);
    const date = new Date(/** @type {number} */ (result));
    expect(date.getDate()).toBe(14);
    expect(date.getHours()).toBe(9);
    expect(date.getMinutes()).toBe(12);
  });

  it('parses a full month name with a year', () => {
    const result = parseFacebookDate('12 March 2019', now);
    const date = new Date(/** @type {number} */ (result));
    expect(date.getFullYear()).toBe(2019);
    expect(date.getMonth()).toBe(2);
    expect(date.getDate()).toBe(12);
  });

  it('parses "March 12, 2019 at 4:15 PM"', () => {
    const result = parseFacebookDate('March 12, 2019 at 4:15 PM', now);
    const date = new Date(/** @type {number} */ (result));
    expect(date.getFullYear()).toBe(2019);
    expect(date.getMonth()).toBe(2);
    expect(date.getHours()).toBe(16);
  });

  it('parses an abbreviated month', () => {
    const result = parseFacebookDate('5 Sep 2021', now);
    expect(new Date(/** @type {number} */ (result)).getMonth()).toBe(8);
  });

  it('handles ordinal suffixes', () => {
    const result = parseFacebookDate('12th March 2019', now);
    expect(new Date(/** @type {number} */ (result)).getDate()).toBe(12);
  });

  it('defaults to the current year when none is given', () => {
    const result = parseFacebookDate('March 12', now);
    expect(new Date(/** @type {number} */ (result)).getFullYear()).toBe(2024);
  });

  it('returns null for unparseable input', () => {
    expect(parseFacebookDate('')).toBeNull();
    expect(parseFacebookDate(null)).toBeNull();
    expect(parseFacebookDate('complete gibberish here')).toBeNull();
  });
});

describe('formatDuration', () => {
  it('formats seconds, minutes and hours', () => {
    expect(formatDuration(5000)).toBe('5s');
    expect(formatDuration(65_000)).toBe('1m 05s');
    expect(formatDuration(3_665_000)).toBe('1h 01m 05s');
  });

  it('renders invalid input as a placeholder', () => {
    expect(formatDuration(-1)).toBe('--');
    expect(formatDuration(Number.NaN)).toBe('--');
    expect(formatDuration(Infinity)).toBe('--');
  });
});

describe('date bounds', () => {
  it('spans a full year', () => {
    const { start, end } = yearBounds(2020);
    expect(new Date(start).getMonth()).toBe(0);
    expect(new Date(end).getMonth()).toBe(11);
    expect(new Date(end).getDate()).toBe(31);
  });

  it('handles a leap February', () => {
    const { end } = monthBounds(2020, 2);
    expect(new Date(end).getDate()).toBe(29);
  });
});

describe('random', () => {
  it('is deterministic when seeded', () => {
    const a = seededRandom(42);
    const b = seededRandom(42);
    expect([a(), a(), a()]).toEqual([b(), b(), b()]);
  });

  it('keeps gaussianInRange inside its bounds', () => {
    const rng = seededRandom(7);
    for (let i = 0; i < 2000; i += 1) {
      const value = gaussianInRange(100, 200, rng);
      expect(value).toBeGreaterThanOrEqual(100);
      expect(value).toBeLessThanOrEqual(200);
    }
  });

  it('clusters gaussian samples toward the centre', () => {
    const rng = seededRandom(11);
    const samples = Array.from({ length: 5000 }, () => gaussianInRange(0, 100, rng));
    const middle = samples.filter((v) => v > 35 && v < 65).length;
    // A uniform distribution would place ~30% here; a bell curve places far more.
    expect(middle / samples.length).toBeGreaterThan(0.5);
  });

  it('keeps logNormalInRange inside its bounds', () => {
    const rng = seededRandom(3);
    for (let i = 0; i < 2000; i += 1) {
      const value = logNormalInRange(50, 500, rng);
      expect(value).toBeGreaterThanOrEqual(50);
      expect(value).toBeLessThanOrEqual(500);
    }
  });

  it('biases logNormalInRange toward the low end', () => {
    const rng = seededRandom(5);
    const samples = Array.from({ length: 3000 }, () => logNormalInRange(0, 1000, rng));
    const median = samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)];
    expect(median).toBeLessThan(400);
  });

  it('handles inverted ranges', () => {
    const rng = seededRandom(1);
    expect(randomInt(10, 5, rng)).toBeGreaterThanOrEqual(5);
    expect(randomInt(10, 5, rng)).toBeLessThanOrEqual(10);
  });

  it('respects chance probabilities', () => {
    const rng = seededRandom(9);
    const hits = Array.from({ length: 10_000 }, () => chance(0.25, rng)).filter(Boolean).length;
    expect(hits / 10_000).toBeGreaterThan(0.22);
    expect(hits / 10_000).toBeLessThan(0.28);
  });

  it('shuffles without losing or duplicating elements', () => {
    const rng = seededRandom(13);
    const input = [1, 2, 3, 4, 5, 6, 7, 8];
    const output = shuffle(input, rng);
    expect(output).toHaveLength(input.length);
    expect([...output].sort((a, b) => a - b)).toEqual(input);
    expect(input).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });
});

describe('CSV', () => {
  it('quotes fields containing separators', () => {
    expect(escapeCsvField('a,b')).toBe('"a,b"');
    expect(escapeCsvField('line\nbreak')).toBe('"line\nbreak"');
  });

  it('doubles embedded quotes', () => {
    expect(escapeCsvField('say "hi"')).toBe('"say ""hi"""');
  });

  it('neutralises formula injection', () => {
    // Post text is attacker-influenced; these must not execute in Excel.
    expect(escapeCsvField('=cmd|calc')).toBe("'=cmd|calc");
    expect(escapeCsvField('+1234')).toBe("'+1234");
    expect(escapeCsvField('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(escapeCsvField('-2+3')).toBe("'-2+3");
  });

  it('renders nullish as empty', () => {
    expect(escapeCsvField(null)).toBe('');
    expect(escapeCsvField(undefined)).toBe('');
  });

  it('serialises rows with a header', () => {
    const csv = toCsv(
      [{ a: 1, b: 'x' }],
      [
        { key: 'a', label: 'A' },
        { key: 'b', label: 'B' },
      ],
      { bom: false },
    );
    expect(csv).toBe('A,B\r\n1,x\r\n');
  });

  it('applies column formatters', () => {
    const csv = toCsv([{ n: 5 }], [{ key: 'n', label: 'N', format: (v) => `#${v}` }], { bom: false });
    expect(csv).toContain('#5');
  });
});

describe('async primitives', () => {
  it('sleep resolves after the delay', async () => {
    const started = Date.now();
    await sleep(60);
    expect(Date.now() - started).toBeGreaterThanOrEqual(45);
  });

  it('sleep rejects immediately on an already-aborted signal', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(sleep(10_000, controller.signal)).rejects.toBeInstanceOf(AbortedError);
  });

  it('sleep rejects when aborted mid-wait', async () => {
    const controller = new AbortController();
    const promise = sleep(5000, controller.signal);
    setTimeout(() => controller.abort(), 20);
    await expect(promise).rejects.toBeInstanceOf(AbortedError);
  });

  it('withTimeout rejects past the deadline', async () => {
    await expect(withTimeout(sleep(500), 40, 'slow thing')).rejects.toThrow(/Timeout 40ms/);
  });

  describe('PauseGate', () => {
    it('resolves immediately when open', async () => {
      const gate = new PauseGate();
      await expect(gate.wait()).resolves.toBeUndefined();
    });

    it('blocks while paused and releases on resume', async () => {
      const gate = new PauseGate();
      gate.pause();

      let released = false;
      const waiter = gate.wait().then(() => {
        released = true;
      });

      await sleep(30);
      expect(released).toBe(false);

      gate.resume();
      await waiter;
      expect(released).toBe(true);
    });

    it('rejects parked waiters when cancelled', async () => {
      const gate = new PauseGate();
      gate.pause();
      const waiter = gate.wait();
      gate.cancel();
      await expect(waiter).rejects.toBeInstanceOf(AbortedError);
    });

    it('rejects when the signal aborts while parked', async () => {
      const gate = new PauseGate();
      const controller = new AbortController();
      gate.pause();

      const waiter = gate.wait(controller.signal);
      controller.abort();
      await expect(waiter).rejects.toBeInstanceOf(AbortedError);
    });

    it('releases every parked waiter at once', async () => {
      const gate = new PauseGate();
      gate.pause();
      const waiters = [gate.wait(), gate.wait(), gate.wait()];
      gate.resume();
      await expect(Promise.all(waiters)).resolves.toHaveLength(3);
    });
  });

  describe('Mutex', () => {
    it('serialises overlapping callers', async () => {
      const mutex = new Mutex();
      /** @type {string[]} */
      const order = [];

      await Promise.all([
        mutex.runExclusive(async () => {
          order.push('a-start');
          await sleep(40);
          order.push('a-end');
        }),
        mutex.runExclusive(async () => {
          order.push('b-start');
          await sleep(5);
          order.push('b-end');
        }),
      ]);

      expect(order).toEqual(['a-start', 'a-end', 'b-start', 'b-end']);
    });

    it('keeps the queue alive after a failure', async () => {
      const mutex = new Mutex();
      await expect(mutex.runExclusive(async () => { throw new Error('boom'); })).rejects.toThrow('boom');
      await expect(mutex.runExclusive(async () => 'ok')).resolves.toBe('ok');
    });
  });
});

describe('toAppError', () => {
  it('passes AppErrors through unchanged', () => {
    const original = new CheckpointError('captcha', { kind: 'captcha' });
    expect(toAppError(original)).toBe(original);
  });

  it('recognises Playwright timeouts as retryable', () => {
    const result = toAppError(new Error('Timeout 30000ms exceeded.'));
    expect(result).toBeInstanceOf(TimeoutError);
    expect(result.retryable).toBe(true);
  });

  it('recognises network failures as retryable', () => {
    const result = toAppError(new Error('net::ERR_CONNECTION_RESET'));
    expect(result.code).toBe('NETWORK_ERROR');
    expect(result.retryable).toBe(true);
  });

  it('recognises a closed browser', () => {
    const result = toAppError(new Error('Target page, context or browser has been closed'));
    expect(result.code).toBe('BROWSER_ERROR');
  });

  it('treats stale DOM as retryable', () => {
    const result = toAppError(new Error('Element is not attached to the DOM'));
    expect(result.code).toBe('STALE_DOM');
    expect(result.retryable).toBe(true);
  });

  it('defaults unknown errors to non-retryable', () => {
    const result = toAppError(new Error('something odd'));
    expect(result.code).toBe('UNEXPECTED_ERROR');
    expect(result.retryable).toBe(false);
  });

  it('wraps non-Error values', () => {
    expect(toAppError('a string').message).toBe('a string');
    expect(toAppError(null, 'fallback').message).toBe('fallback');
  });

  it('serialises to JSON for IPC', () => {
    const json = new CheckpointError('blocked', { kind: 'rate_limit', url: 'https://x' }).toJSON();
    expect(json).toMatchObject({ code: 'CHECKPOINT_ERROR', retryable: false });
    expect(json.context.kind).toBe('rate_limit');
  });
});

describe('EventBus', () => {
  it('delivers to subscribers of a type', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    bus.on('x', listener);
    bus.emit('x', { n: 1 });
    expect(listener).toHaveBeenCalledWith({ n: 1 }, expect.objectContaining({ type: 'x' }));
  });

  it('delivers to wildcard subscribers', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    bus.onAny(listener);
    bus.emit('anything');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('unsubscribes via the returned function', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    const off = bus.on('x', listener);
    off();
    bus.emit('x');
    expect(listener).not.toHaveBeenCalled();
  });

  it('fires once() subscribers exactly once', () => {
    const bus = new EventBus();
    const listener = vi.fn();
    bus.once('x', listener);
    bus.emit('x');
    bus.emit('x');
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('isolates a throwing listener from the others', () => {
    const onError = vi.fn();
    const bus = new EventBus({ onListenerError: onError });
    const healthy = vi.fn();

    bus.on('x', () => { throw new Error('bad listener'); });
    bus.on('x', healthy);
    bus.emit('x');

    expect(healthy).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);
  });

  it('does not rethrow on an unhandled error event', () => {
    // Node's EventEmitter would throw here; that would kill the main process.
    const bus = new EventBus();
    expect(() => bus.emit('error', new Error('x'))).not.toThrow();
  });
});
