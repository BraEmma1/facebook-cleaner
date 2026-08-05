/**
 * @file Randomness primitives for humanisation.
 *
 * All randomness in the automation layer funnels through this module so tests
 * can inject a deterministic source. Uniform random produces recognisably
 * machine-like timing histograms, so the defaults here are shaped: Gaussian for
 * durations, log-normal tails for reading pauses.
 *
 * @module core/utils/random
 */

/**
 * @typedef {() => number} RandomSource A function returning a float in [0, 1).
 */

/** @type {RandomSource} */
const defaultSource = Math.random;

/**
 * Uniform integer in `[min, max]` inclusive.
 *
 * @param {number} min
 * @param {number} max
 * @param {RandomSource} [rng]
 * @returns {number}
 */
export function randomInt(min, max, rng = defaultSource) {
  if (max < min) [min, max] = [max, min];
  return Math.floor(rng() * (max - min + 1)) + min;
}

/**
 * Uniform float in `[min, max)`.
 *
 * @param {number} min
 * @param {number} max
 * @param {RandomSource} [rng]
 * @returns {number}
 */
export function randomFloat(min, max, rng = defaultSource) {
  if (max < min) [min, max] = [max, min];
  return rng() * (max - min) + min;
}

/**
 * Standard normal sample via the Box–Muller transform.
 *
 * @param {RandomSource} [rng]
 * @returns {number} Sample with mean 0, standard deviation 1.
 */
export function gaussian(rng = defaultSource) {
  // u must be non-zero for log(); resample the (astronomically rare) zero.
  let u = 0;
  while (u === 0) u = rng();
  const v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

/**
 * Gaussian sample clamped to `[min, max]`, centred on the midpoint with a
 * spread that puts ~99.7% of unclamped samples inside the range.
 *
 * This is the workhorse for delay generation: human inter-action timings
 * cluster around a central value rather than spreading uniformly, and a uniform
 * distribution is a well-known automation tell.
 *
 * @param {number} min
 * @param {number} max
 * @param {RandomSource} [rng]
 * @returns {number}
 */
export function gaussianInRange(min, max, rng = defaultSource) {
  if (max < min) [min, max] = [max, min];
  if (max === min) return min;
  const mean = (min + max) / 2;
  const stdDev = (max - min) / 6;
  const sample = mean + gaussian(rng) * stdDev;
  return Math.min(max, Math.max(min, sample));
}

/**
 * Log-normally distributed value in `[min, max]`, biased toward the low end
 * with an occasional long tail. Models "usually glances, sometimes actually
 * reads" behaviour.
 *
 * @param {number} min
 * @param {number} max
 * @param {RandomSource} [rng]
 * @returns {number}
 */
export function logNormalInRange(min, max, rng = defaultSource) {
  if (max < min) [min, max] = [max, min];
  if (max === min) return min;
  const sample = Math.exp(gaussian(rng) * 0.6);
  // exp(N(0, 0.6)) has median 1; divide by a soft ceiling to map into [0, 1].
  const normalised = Math.min(1, sample / 4);
  return min + normalised * (max - min);
}

/**
 * `true` with the given probability.
 *
 * @param {number} probability Value in [0, 1].
 * @param {RandomSource} [rng]
 * @returns {boolean}
 */
export function chance(probability, rng = defaultSource) {
  return rng() < probability;
}

/**
 * Pick a uniformly random element.
 *
 * @template T
 * @param {readonly T[]} items Must be non-empty.
 * @param {RandomSource} [rng]
 * @returns {T}
 */
export function pick(items, rng = defaultSource) {
  if (items.length === 0) throw new RangeError('pick() requires a non-empty array');
  return items[Math.floor(rng() * items.length)];
}

/**
 * Fisher–Yates shuffle returning a new array.
 *
 * @template T
 * @param {readonly T[]} items
 * @param {RandomSource} [rng]
 * @returns {T[]}
 */
export function shuffle(items, rng = defaultSource) {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/**
 * Apply symmetric percentage jitter to a base value.
 *
 * @param {number} base
 * @param {number} [ratio] Fraction of `base` to vary by, e.g. `0.25` for ±25%.
 * @param {RandomSource} [rng]
 * @returns {number}
 */
export function jitter(base, ratio = 0.25, rng = defaultSource) {
  return base * (1 + randomFloat(-ratio, ratio, rng));
}

/**
 * Deterministic RNG (mulberry32) for reproducible tests.
 *
 * @param {number} seed
 * @returns {RandomSource}
 */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
