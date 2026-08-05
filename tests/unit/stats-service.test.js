/**
 * @file Progress metrics and ETA behaviour.
 *
 * @module tests/unit/stats-service
 */

import { describe, it, expect } from 'vitest';
import { StatsService } from '../../core/services/stats-service.js';

describe('StatsService', () => {
  it('reports zero progress before anything happens', () => {
    const stats = new StatsService();
    stats.start(1000);
    const snap = stats.snapshot({ discovered: 0, matched: 0, deleted: 0 }, 1000);

    expect(snap.percent).toBe(0);
    expect(snap.remaining).toBe(0);
    expect(snap.etaMs).toBeNull();
  });

  it('computes percentage from processed over matched', () => {
    const stats = new StatsService();
    stats.start(0);
    const snap = stats.snapshot({ discovered: 100, matched: 40, deleted: 10 }, 10_000);

    expect(snap.percent).toBe(25);
    expect(snap.remaining).toBe(30);
  });

  it('counts failures as processed', () => {
    // Otherwise a run with permanent failures never reaches 100%.
    const stats = new StatsService();
    stats.start(0);
    const snap = stats.snapshot({ discovered: 50, matched: 10, deleted: 6, failed: 4 }, 5000);

    expect(snap.percent).toBe(100);
    expect(snap.remaining).toBe(0);
  });

  it('withholds an ETA until enough samples exist', () => {
    const stats = new StatsService();
    stats.start(0);

    stats.recordCompletion(1, 1000);
    expect(stats.snapshot({ discovered: 10, matched: 10, deleted: 1 }, 1000).etaMs).toBeNull();

    stats.recordCompletion(1, 2000);
    stats.recordCompletion(1, 3000);

    const snap = stats.snapshot({ discovered: 10, matched: 10, deleted: 3 }, 3000);
    expect(snap.etaMs).not.toBeNull();
    expect(snap.etaMs).toBeGreaterThan(0);
  });

  it('produces an ETA proportional to the remaining work', () => {
    const stats = new StatsService();
    stats.start(0);

    // Four posts at a steady one second each.
    for (let i = 1; i <= 4; i += 1) stats.recordCompletion(1, i * 1000);

    const snap = stats.snapshot({ discovered: 100, matched: 14, deleted: 4 }, 4000);
    // 10 remaining at ~1s each; the EWMA warm-up allows some slack.
    expect(snap.etaMs).toBeGreaterThan(6000);
    expect(snap.etaMs).toBeLessThan(16_000);
  });

  it('adapts to a rate change faster than a plain average would', () => {
    const stats = new StatsService();
    stats.start(0);

    // Ten slow posts (2s each), then five fast ones (200ms each).
    let clock = 0;
    for (let i = 0; i < 10; i += 1) {
      clock += 2000;
      stats.recordCompletion(1, clock);
    }
    const slowAverage = stats.averageMsPerPost;

    for (let i = 0; i < 5; i += 1) {
      clock += 200;
      stats.recordCompletion(1, clock);
    }

    // A cumulative mean would still sit near 1400ms here.
    expect(stats.averageMsPerPost).toBeLessThan(slowAverage / 2);
  });

  it('handles bulk completions that retire many posts at once', () => {
    const stats = new StatsService();
    stats.start(0);

    stats.recordCompletion(50, 10_000);
    stats.recordCompletion(50, 20_000);
    stats.recordCompletion(50, 30_000);

    // 10 seconds for 50 posts is 200ms each.
    expect(stats.averageMsPerPost).toBeCloseTo(200, 0);
    expect(stats.sampleCount).toBe(150);
  });

  it('excludes paused time from elapsed', () => {
    const stats = new StatsService();
    stats.start(0);

    stats.pause(1000);
    stats.resume(6000);

    const snap = stats.snapshot({ discovered: 10, matched: 10, deleted: 1 }, 10_000);
    // 10s wall clock minus a 5s pause.
    expect(snap.elapsedMs).toBe(5000);
  });

  it('excludes an in-progress pause from elapsed', () => {
    const stats = new StatsService();
    stats.start(0);
    stats.pause(2000);

    const snap = stats.snapshot({ discovered: 10, matched: 10, deleted: 1 }, 8000);
    expect(snap.elapsedMs).toBe(2000);
  });

  it('does not double-count repeated pause calls', () => {
    const stats = new StatsService();
    stats.start(0);
    stats.pause(1000);
    stats.pause(2000);
    stats.resume(5000);

    expect(stats.snapshot({ discovered: 1, matched: 1, deleted: 0 }, 6000).elapsedMs).toBe(2000);
  });

  it('ignores a non-positive interval from a clock adjustment', () => {
    const stats = new StatsService();
    stats.start(5000);
    stats.recordCompletion(1, 4000);
    expect(stats.averageMsPerPost).toBeNull();
  });

  it('ignores a zero or negative completion count', () => {
    const stats = new StatsService();
    stats.start(0);
    stats.recordCompletion(0, 1000);
    expect(stats.sampleCount).toBe(0);
  });

  it('computes a per-minute rate', () => {
    const stats = new StatsService();
    stats.start(0);
    const snap = stats.snapshot({ discovered: 100, matched: 100, deleted: 30 }, 60_000);
    expect(snap.ratePerMinute).toBeCloseTo(30, 1);
  });

  it('caps percentage at 100 even if counts disagree', () => {
    const stats = new StatsService();
    stats.start(0);
    const snap = stats.snapshot({ discovered: 10, matched: 5, deleted: 8 }, 1000);
    expect(snap.percent).toBe(100);
    expect(snap.remaining).toBe(0);
  });
});
