/**
 * @file Post matching against operator filter criteria.
 *
 * Pure and browser-free by design. Filtering is the feature most likely to be
 * wrong in a way that silently deletes the wrong thing, so it is written as
 * plain functions over plain objects and tested exhaustively without Playwright
 * or SQLite in the way.
 *
 * All criteria are combined with AND. An unset criterion imposes no constraint.
 *
 * @module core/services/filter-service
 */

import { PostType } from '../config/constants.js';
import { PostClassifier } from '../automation/post-classifier.js';

/**
 * @typedef {object} MatchDecision
 * @property {boolean} matched
 * @property {string} reason Why it matched, or which criterion rejected it.
 */

export class FilterService {
  /** @type {PostClassifier} */
  #classifier;

  /**
   * @param {object} [options]
   * @param {PostClassifier} [options.classifier]
   */
  constructor({ classifier = new PostClassifier() } = {}) {
    this.#classifier = classifier;
  }

  /**
   * Evaluate one post against the criteria.
   *
   * @param {import('../db/repositories/post-repository.js').PostRecord|Record<string, any>} post
   * @param {Record<string, any>} filter Validated by `filterSchema`.
   * @returns {MatchDecision}
   */
  match(post, filter) {
    const checks = [
      () => this.#checkDateRange(post, filter),
      () => this.#checkYears(post, filter),
      () => this.#checkMonths(post, filter),
      () => this.#checkTypes(post, filter),
      () => this.#checkExcludedTypes(post, filter),
      () => this.#checkContainsText(post, filter),
      () => this.#checkKeyword(post, filter),
    ];

    for (const check of checks) {
      const rejection = check();
      if (rejection) return { matched: false, reason: rejection };
    }

    return { matched: true, reason: describeMatch(filter) };
  }

  /**
   * Evaluate many posts.
   *
   * @param {ReadonlyArray<import('../db/repositories/post-repository.js').PostRecord>} posts
   * @param {Record<string, any>} filter
   * @returns {Array<{fbId: string, matched: boolean, reason: string}>}
   */
  matchAll(posts, filter) {
    const decisions = [];
    let matchedCount = 0;
    const limit = Number(filter.limit) || 0;

    for (const post of posts) {
      const decision = this.match(post, filter);

      // Once the cap is hit, everything else is skipped rather than matched —
      // the operator asked for at most N, and silently exceeding that on a
      // destructive operation is unacceptable.
      if (decision.matched && limit > 0 && matchedCount >= limit) {
        decisions.push({ fbId: post.fbId, matched: false, reason: `limit of ${limit} already reached` });
        continue;
      }

      if (decision.matched) matchedCount += 1;
      decisions.push({ fbId: post.fbId, matched: decision.matched, reason: decision.reason });
    }

    return decisions;
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null} Rejection reason, or `null` if it passes.
   */
  #checkDateRange(post, filter) {
    if (filter.dateFrom === null && filter.dateTo === null) return null;

    if (post.postedAt === null || post.postedAt === undefined) {
      // A date filter cannot be satisfied by a post with no known date, and
      // deleting it anyway would violate the operator's intent.
      return 'post has no parseable date but a date filter is set';
    }
    if (filter.dateFrom !== null && post.postedAt < filter.dateFrom) return 'posted before the start date';
    if (filter.dateTo !== null && post.postedAt > filter.dateTo) return 'posted after the end date';
    return null;
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkYears(post, filter) {
    if (!filter.years?.length) return null;
    if (post.postedAt === null || post.postedAt === undefined) return 'post has no date but a year filter is set';
    return filter.years.includes(new Date(post.postedAt).getFullYear())
      ? null
      : 'year not in the selected list';
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkMonths(post, filter) {
    if (!filter.months?.length) return null;
    if (post.postedAt === null || post.postedAt === undefined) return 'post has no date but a month filter is set';
    return filter.months.includes(new Date(post.postedAt).getMonth() + 1)
      ? null
      : 'month not in the selected list';
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkTypes(post, filter) {
    if (!filter.types?.length) return null;
    return filter.types.includes(post.type ?? PostType.UNKNOWN) ? null : `type "${post.type}" not selected`;
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkExcludedTypes(post, filter) {
    if (!filter.excludeTypes?.length) return null;
    return filter.excludeTypes.includes(post.type ?? PostType.UNKNOWN)
      ? `type "${post.type}" is excluded`
      : null;
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkContainsText(post, filter) {
    if (filter.containsText === null || filter.containsText === undefined) return null;

    const hasText = this.#classifier.hasText({
      snippet: post.snippet ?? '',
      text: post.rawText ?? '',
    });

    if (filter.containsText && !hasText) return 'post has no body text';
    if (!filter.containsText && hasText) return 'post has body text but text posts are excluded';
    return null;
  }

  /**
   * @param {Record<string, any>} post
   * @param {Record<string, any>} filter
   * @returns {string|null}
   */
  #checkKeyword(post, filter) {
    const keyword = String(filter.keyword ?? '').trim();
    if (!keyword) return null;

    const haystackRaw = `${post.snippet ?? ''} ${post.rawText ?? ''}`;
    const haystack = filter.caseSensitive ? haystackRaw : haystackRaw.toLowerCase();
    const needle = filter.caseSensitive ? keyword : keyword.toLowerCase();

    switch (filter.keywordMode) {
      case 'exact': {
        // Word-boundary match rather than substring, so "cat" does not match
        // "catalogue".
        const pattern = new RegExp(`\\b${escapeRegExp(needle)}\\b`, filter.caseSensitive ? '' : 'i');
        return pattern.test(haystackRaw) ? null : 'keyword not present as a whole word';
      }
      case 'regex': {
        try {
          const pattern = new RegExp(keyword, filter.caseSensitive ? '' : 'i');
          return pattern.test(haystackRaw) ? null : 'regular expression did not match';
        } catch {
          // Schema validation should have caught this; be conservative if not.
          return 'keyword is not a valid regular expression';
        }
      }
      case 'any_word': {
        const words = needle.split(/\s+/).filter(Boolean);
        return words.some((w) => haystack.includes(w)) ? null : 'none of the keywords are present';
      }
      case 'contains':
      default:
        return haystack.includes(needle) ? null : 'keyword not found';
    }
  }
}

/**
 * Summarise which criteria a post satisfied, for the audit trail.
 *
 * @param {Record<string, any>} filter
 * @returns {string}
 */
function describeMatch(filter) {
  const parts = [];
  if (filter.dateFrom !== null || filter.dateTo !== null) parts.push('date range');
  if (filter.years?.length) parts.push(`year in [${filter.years.join(', ')}]`);
  if (filter.months?.length) parts.push(`month in [${filter.months.join(', ')}]`);
  if (filter.types?.length) parts.push(`type in [${filter.types.join(', ')}]`);
  if (filter.excludeTypes?.length) parts.push(`type not in [${filter.excludeTypes.join(', ')}]`);
  if (filter.keyword) parts.push(`keyword (${filter.keywordMode})`);
  if (filter.containsText !== null && filter.containsText !== undefined) {
    parts.push(filter.containsText ? 'has text' : 'has no text');
  }
  return parts.length ? `matched: ${parts.join(', ')}` : 'matched: no criteria set (all posts)';
}

/**
 * Escape a string for literal use inside a RegExp.
 *
 * @param {string} text
 * @returns {string}
 */
function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
