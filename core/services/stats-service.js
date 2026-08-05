/**
 * @file Progress metrics and completion estimates.
 *
 * ETA uses an exponentially-weighted moving average of recent per-post
 * durations rather than a naive `elapsed / done` average. Deletion rate is not
 * stationary: the first few posts are slow (page warm-up), humanised idle
 * breaks introduce multi-second outliers, and bulk mode retires 50 posts in one
 * step. A plain average lags badly behind all of those; an EWMA tracks the
 * current rate and settles within a few samples.
 *
 * @module core/services/stats-service
 */

/**
 * @typedef {object} ProgressSnapshot
 * @property {number} discovered
 * @property {number} matched
 * @property {number} deleted
 * @property {number} skipped
 * @property {number} failed
 * @property {number} remaining
 * @property {number} percent 0-100.
 * @property {number} elapsedMs
 * @property {number|null} etaMs `null` until enough samples exist.
 * @property {number|null} finishesAt Epoch ms, or `null`.
 * @property {number} ratePerMinute
 */

/** Weight given to the newest sample. Higher reacts faster, but jitters more. */
const EWMA_ALPHA = 0.25;

/** Samples required before an ETA is offered at all. */
const MIN_SAMPLES_FOR_ETA = 3;

export class StatsService {
  /**
   * @type {number|null} Epoch ms when timing began, or `null` if not started.
   *
   * `null` rather than `0`: epoch 0 is a legitimate timestamp (and the natural
   * one to use in tests), so a numeric sentinel would make a run started at
   * time 0 report zero elapsed forever.
   */
  #startedAt = null;

  /** @type {number} */
  #lastSampleAt = 0;

  /** @type {number|null} Smoothed milliseconds per post. */
  #avgMsPerPost = null;

  /** @type {number} */
  #samples = 0;

  /** @type {number} Accumulated paused time, excluded from rate maths. */
  #pausedMs = 0;

  /** @type {number|null} Epoch ms when the current pause began. */
  #pausedAt = null;

  /**
   * Begin (or restart) timing.
   *
   * @param {number} [at]
   * @returns {void}
   */
  start(at = Date.now()) {
    this.#startedAt = at;
    this.#lastSampleAt = at;
    this.#avgMsPerPost = null;
    this.#samples = 0;
    this.#pausedMs = 0;
    this.#pausedAt = null;
  }

  /**
   * Record that the run is paused; paused time is excluded from rate maths so
   * a lunch break does not permanently ruin the ETA.
   *
   * @param {number} [at]
   * @returns {void}
   */
  pause(at = Date.now()) {
    if (this.#pausedAt === null) this.#pausedAt = at;
  }

  /**
   * Record that the run resumed.
   *
   * @param {number} [at]
   * @returns {void}
   */
  resume(at = Date.now()) {
    if (this.#pausedAt === null) return;
    this.#pausedMs += at - this.#pausedAt;
    this.#pausedAt = null;
    // Reset the sample clock so the pause is not billed to the next post.
    this.#lastSampleAt = at;
  }

  /**
   * Record completion of `count` posts.
   *
   * @param {number} [count] Number retired by this step; >1 in bulk mode.
   * @param {number} [at]
   * @returns {void}
   */
  recordCompletion(count = 1, at = Date.now()) {
    if (count <= 0) return;

    const perPost = (at - this.#lastSampleAt) / count;
    this.#lastSampleAt = at;

    // Guard against a zero/negative interval from clock adjustment.
    if (!Number.isFinite(perPost) || perPost <= 0) return;

    this.#avgMsPerPost =
      this.#avgMsPerPost === null ? perPost : EWMA_ALPHA * perPost + (1 - EWMA_ALPHA) * this.#avgMsPerPost;
    this.#samples += count;
  }

  /**
   * Build a snapshot for the dashboard.
   *
   * @param {object} counts
   * @param {number} counts.discovered
   * @param {number} counts.matched
   * @param {number} counts.deleted
   * @param {number} [counts.skipped]
   * @param {number} [counts.failed]
   * @param {number} [now]
   * @returns {ProgressSnapshot}
   */
  snapshot({ discovered, matched, deleted, skipped = 0, failed = 0 }, now = Date.now()) {
    const currentPause = this.#pausedAt === null ? 0 : now - this.#pausedAt;
    const elapsedMs =
      this.#startedAt === null ? 0 : now - this.#startedAt - this.#pausedMs - currentPause;

    // `matched` counts everything that entered the delete queue, including
    // posts already deleted or failed.
    const processed = deleted + failed;
    const remaining = Math.max(0, matched - processed);
    const percent = matched > 0 ? Math.min(100, (processed / matched) * 100) : 0;

    /** @type {number|null} */
    let etaMs = null;
    if (this.#samples >= MIN_SAMPLES_FOR_ETA && this.#avgMsPerPost !== null && remaining > 0) {
      etaMs = Math.round(this.#avgMsPerPost * remaining);
    }

    const activeMs = Math.max(1, elapsedMs);
    const ratePerMinute = processed > 0 ? (processed / activeMs) * 60_000 : 0;

    return {
      discovered,
      matched,
      deleted,
      skipped,
      failed,
      remaining,
      percent: Number(percent.toFixed(2)),
      elapsedMs: Math.max(0, elapsedMs),
      etaMs,
      finishesAt: etaMs === null ? null : now + etaMs,
      ratePerMinute: Number(ratePerMinute.toFixed(2)),
    };
  }

  /** @returns {number|null} Smoothed milliseconds per post. */
  get averageMsPerPost() {
    return this.#avgMsPerPost;
  }

  /** @returns {number} Samples recorded so far. */
  get sampleCount() {
    return this.#samples;
  }
}
