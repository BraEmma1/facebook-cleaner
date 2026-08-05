/**
 * @file Time formatting and Facebook-specific date parsing.
 *
 * @module core/utils/time
 */

/**
 * Format a duration for display, e.g. `2h 14m 03s`.
 *
 * @param {number} ms Duration in milliseconds. Negative and non-finite values
 *   render as `--`.
 * @returns {string}
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '--';

  const totalSeconds = Math.floor(ms / 1000);
  const seconds = totalSeconds % 60;
  const minutes = Math.floor(totalSeconds / 60) % 60;
  const hours = Math.floor(totalSeconds / 3600);

  const pad = (n) => String(n).padStart(2, '0');
  if (hours > 0) return `${hours}h ${pad(minutes)}m ${pad(seconds)}s`;
  if (minutes > 0) return `${minutes}m ${pad(seconds)}s`;
  return `${seconds}s`;
}

/**
 * Compact relative-time label, e.g. `3m ago`, `in 2h`.
 *
 * @param {number} epochMs
 * @param {number} [now]
 * @returns {string}
 */
export function formatRelative(epochMs, now = Date.now()) {
  const delta = epochMs - now;
  const abs = Math.abs(delta);
  const label = formatDuration(abs);
  if (abs < 1000) return 'now';
  return delta < 0 ? `${label} ago` : `in ${label}`;
}

/**
 * ISO-8601 timestamp with milliseconds, used for every persisted log line.
 *
 * @param {number|Date} [value]
 * @returns {string}
 */
export function isoTimestamp(value = Date.now()) {
  return new Date(value).toISOString();
}

/**
 * Local, human-readable timestamp for the UI and CSV exports.
 *
 * @param {number|Date|null|undefined} value
 * @returns {string} Empty string when `value` is nullish or invalid.
 */
export function formatDateTime(value) {
  if (value === null || value === undefined) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

/**
 * Inclusive epoch bounds for a calendar year in local time.
 *
 * @param {number} year
 * @returns {{start: number, end: number}}
 */
export function yearBounds(year) {
  return {
    start: new Date(year, 0, 1, 0, 0, 0, 0).getTime(),
    end: new Date(year, 11, 31, 23, 59, 59, 999).getTime(),
  };
}

/**
 * Inclusive epoch bounds for a calendar month in local time.
 *
 * @param {number} year
 * @param {number} month 1-12.
 * @returns {{start: number, end: number}}
 */
export function monthBounds(year, month) {
  return {
    start: new Date(year, month - 1, 1, 0, 0, 0, 0).getTime(),
    end: new Date(year, month, 0, 23, 59, 59, 999).getTime(),
  };
}

/** Month names as Facebook renders them, indexed 0-11. */
const MONTH_NAMES = [
  'january', 'february', 'march', 'april', 'may', 'june',
  'july', 'august', 'september', 'october', 'november', 'december',
];

/** Abbreviated month names, indexed 0-11. */
const MONTH_ABBR = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/**
 * Parse the date strings Facebook renders in the Activity Log.
 *
 * Facebook is inconsistent here: some rows carry a machine-readable
 * `data-utime` attribute, some render `"12 March 2019"`, some `"March 12, 2019
 * at 4:15 PM"`, and recent items use relative forms like `"2 h"` or
 * `"Yesterday at 09:12"`. Everything funnels through this one function so the
 * scanner never does ad-hoc date parsing.
 *
 * @param {string|null|undefined} raw Text as scraped from the DOM.
 * @param {number} [now] Reference point for relative forms; injectable for tests.
 * @returns {number|null} Epoch milliseconds, or `null` if unparseable.
 */
export function parseFacebookDate(raw, now = Date.now()) {
  if (!raw) return null;
  const text = String(raw).trim().toLowerCase();
  if (!text) return null;

  // Numeric epoch (seconds or milliseconds) straight from data-utime.
  if (/^\d{9,13}$/.test(text)) {
    const n = Number(text);
    return text.length <= 10 ? n * 1000 : n;
  }

  if (text === 'just now' || text === 'now') return now;
  if (text.startsWith('yesterday')) {
    const base = new Date(now);
    base.setDate(base.getDate() - 1);
    return applyClockTime(base, text);
  }
  if (text.startsWith('today')) {
    return applyClockTime(new Date(now), text);
  }

  // Relative: "5 m", "2 hrs", "3 days ago", "1 w".
  const relative = text.match(/^(\d+)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?|w|wks?|weeks?|y|yrs?|years?)\b/);
  if (relative) {
    const amount = Number(relative[1]);
    const unitMs = relativeUnitToMs(relative[2]);
    if (unitMs !== null) return now - amount * unitMs;
  }

  // Absolute forms. Strip Facebook's " at " separator so Date can cope, and
  // drop ordinal suffixes ("12th March").
  const cleaned = text
    .replace(/\bat\b/g, ' ')
    .replace(/(\d+)(st|nd|rd|th)\b/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();

  const monthIndex = findMonthIndex(cleaned);
  if (monthIndex !== null) {
    const dayMatch = cleaned.match(/\b(\d{1,2})\b(?!:)/);
    const yearMatch = cleaned.match(/\b(19|20)(\d{2})\b/);
    const day = dayMatch ? Number(dayMatch[1]) : 1;
    const year = yearMatch ? Number(`${yearMatch[1]}${yearMatch[2]}`) : new Date(now).getFullYear();
    const base = new Date(year, monthIndex, Math.min(day, 31), 12, 0, 0, 0);
    return applyClockTime(base, cleaned);
  }

  // ISO-ish or anything else Date understands. Re-parse the original (not the
  // lowercased copy) because timezone designators are case-sensitive.
  const parsed = Date.parse(String(raw).trim());
  return Number.isNaN(parsed) ? null : parsed;
}

/**
 * Convert a relative unit token to milliseconds.
 *
 * @param {string} unit
 * @returns {number|null}
 */
function relativeUnitToMs(unit) {
  if (/^(s|sec|secs|seconds?)$/.test(unit)) return 1000;
  if (/^(m|min|mins|minutes?)$/.test(unit)) return 60_000;
  if (/^(h|hr|hrs|hours?)$/.test(unit)) return 3_600_000;
  if (/^(d|days?)$/.test(unit)) return 86_400_000;
  if (/^(w|wks?|weeks?)$/.test(unit)) return 604_800_000;
  if (/^(y|yrs?|years?)$/.test(unit)) return 31_536_000_000;
  return null;
}

/**
 * Locate a month name or abbreviation within a string.
 *
 * @param {string} text Already lowercased.
 * @returns {number|null} 0-based month index.
 */
function findMonthIndex(text) {
  for (let i = 0; i < MONTH_NAMES.length; i += 1) {
    if (text.includes(MONTH_NAMES[i])) return i;
  }
  for (let i = 0; i < MONTH_ABBR.length; i += 1) {
    if (new RegExp(`\\b${MONTH_ABBR[i]}\\b`).test(text)) return i;
  }
  return null;
}

/**
 * Overlay an `HH:MM` (optionally with am/pm) clock time onto a date.
 *
 * @param {Date} date Mutated in place.
 * @param {string} text Lowercased source text.
 * @returns {number} Epoch milliseconds.
 */
function applyClockTime(date, text) {
  const match = text.match(/\b(\d{1,2}):(\d{2})\s*(am|pm)?/);
  if (!match) {
    date.setHours(12, 0, 0, 0);
    return date.getTime();
  }
  let hours = Number(match[1]);
  const minutes = Number(match[2]);
  const meridiem = match[3];
  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;
  date.setHours(hours, minutes, 0, 0);
  return date.getTime();
}
