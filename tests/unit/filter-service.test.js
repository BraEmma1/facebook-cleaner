/**
 * @file Filter matching.
 *
 * The highest-stakes logic in the application: a false positive here deletes
 * something the operator wanted to keep, and it is irreversible after 30 days.
 * Coverage therefore emphasises the *rejection* paths as much as the matches.
 *
 * @module tests/unit/filter-service
 */

import { describe, it, expect } from 'vitest';
import { FilterService } from '../../core/services/filter-service.js';
import { filterSchema, validate } from '../../core/config/schemas.js';
import { PostType } from '../../core/config/constants.js';

const service = new FilterService();

/**
 * Build a post record with sensible defaults.
 *
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function post(overrides = {}) {
  return {
    fbId: 'p1',
    postedAt: new Date(2019, 5, 15, 12, 0, 0).getTime(),
    snippet: 'A day at the beach with friends',
    rawText: 'Jane Doe A day at the beach with friends',
    type: PostType.STATUS,
    ...overrides,
  };
}

/**
 * Build a validated filter.
 *
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function filter(overrides = {}) {
  return validate(filterSchema, overrides, 'filter');
}

describe('FilterService', () => {
  describe('with no criteria', () => {
    it('matches every post', () => {
      expect(service.match(post(), filter()).matched).toBe(true);
      expect(service.match(post({ type: PostType.VIDEO }), filter()).matched).toBe(true);
    });
  });

  describe('date range', () => {
    it('matches inside the range', () => {
      const f = filter({
        dateFrom: new Date(2019, 0, 1).getTime(),
        dateTo: new Date(2019, 11, 31).getTime(),
      });
      expect(service.match(post(), f).matched).toBe(true);
    });

    it('rejects before the start', () => {
      const f = filter({ dateFrom: new Date(2020, 0, 1).getTime() });
      const result = service.match(post(), f);
      expect(result.matched).toBe(false);
      expect(result.reason).toMatch(/before the start/);
    });

    it('rejects after the end', () => {
      const f = filter({ dateTo: new Date(2018, 0, 1).getTime() });
      expect(service.match(post(), f).matched).toBe(false);
    });

    it('refuses a post with no date rather than assuming', () => {
      // Deleting an undated post under a date filter would violate intent.
      const f = filter({ dateFrom: new Date(2019, 0, 1).getTime() });
      const result = service.match(post({ postedAt: null }), f);
      expect(result.matched).toBe(false);
      expect(result.reason).toMatch(/no parseable date/);
    });

    it('accepts an undated post when no date filter is set', () => {
      expect(service.match(post({ postedAt: null }), filter()).matched).toBe(true);
    });
  });

  describe('years and months', () => {
    it('matches a listed year', () => {
      expect(service.match(post(), filter({ years: [2019] })).matched).toBe(true);
    });

    it('rejects an unlisted year', () => {
      expect(service.match(post(), filter({ years: [2020, 2021] })).matched).toBe(false);
    });

    it('matches a listed month', () => {
      // The fixture is June (month 6).
      expect(service.match(post(), filter({ months: [6] })).matched).toBe(true);
      expect(service.match(post(), filter({ months: [7] })).matched).toBe(false);
    });

    it('requires both year AND month when both are set', () => {
      expect(service.match(post(), filter({ years: [2019], months: [7] })).matched).toBe(false);
      expect(service.match(post(), filter({ years: [2019], months: [6] })).matched).toBe(true);
    });
  });

  describe('post types', () => {
    it('includes only the listed types', () => {
      expect(service.match(post({ type: 'photo' }), filter({ types: ['photo'] })).matched).toBe(true);
      expect(service.match(post({ type: 'video' }), filter({ types: ['photo'] })).matched).toBe(false);
    });

    it('excludes listed types even when otherwise matching', () => {
      const f = filter({ types: ['photo', 'video'], excludeTypes: ['video'] });
      expect(service.match(post({ type: 'photo' }), f).matched).toBe(true);
      expect(service.match(post({ type: 'video' }), f).matched).toBe(false);
    });

    it('lets exclusion override inclusion', () => {
      const f = filter({ types: ['photo'], excludeTypes: ['photo'] });
      expect(service.match(post({ type: 'photo' }), f).matched).toBe(false);
    });
  });

  describe('keyword matching', () => {
    it('matches a substring case-insensitively by default', () => {
      expect(service.match(post(), filter({ keyword: 'BEACH' })).matched).toBe(true);
    });

    it('respects case sensitivity when requested', () => {
      const f = filter({ keyword: 'BEACH', caseSensitive: true });
      expect(service.match(post(), f).matched).toBe(false);
    });

    it('matches whole words only in exact mode', () => {
      const p = post({ snippet: 'catalogue of errors', rawText: 'catalogue of errors' });
      expect(service.match(p, filter({ keyword: 'cat', keywordMode: 'exact' })).matched).toBe(false);
      expect(service.match(p, filter({ keyword: 'catalogue', keywordMode: 'exact' })).matched).toBe(true);
    });

    it('matches any listed word in any_word mode', () => {
      const f = filter({ keyword: 'mountain beach desert', keywordMode: 'any_word' });
      expect(service.match(post(), f).matched).toBe(true);
    });

    it('supports regular expressions', () => {
      const f = filter({ keyword: 'be[a]ch\\s+with', keywordMode: 'regex' });
      expect(service.match(post(), f).matched).toBe(true);
    });

    it('rejects an invalid regex at validation time', () => {
      expect(() => filter({ keyword: '([unclosed', keywordMode: 'regex' })).toThrow(/inconsistent|invalid/i);
    });

    it('searches both snippet and raw text', () => {
      const p = post({ snippet: '', rawText: 'hidden keyword lives only here' });
      expect(service.match(p, filter({ keyword: 'hidden' })).matched).toBe(true);
    });
  });

  describe('containsText', () => {
    it('requires body text when true', () => {
      expect(service.match(post(), filter({ containsText: true })).matched).toBe(true);
      expect(service.match(post({ snippet: '' }), filter({ containsText: true })).matched).toBe(false);
    });

    it('requires absence of body text when false', () => {
      expect(service.match(post({ snippet: '' }), filter({ containsText: false })).matched).toBe(true);
      expect(service.match(post(), filter({ containsText: false })).matched).toBe(false);
    });

    it('treats an auto-generated caption as not being body text', () => {
      const p = post({ snippet: 'Jane Doe added 3 new photos' });
      expect(service.match(p, filter({ containsText: true })).matched).toBe(false);
    });
  });

  describe('matchAll', () => {
    it('returns one decision per post', () => {
      const posts = [post({ fbId: 'a' }), post({ fbId: 'b', type: 'video' })];
      const decisions = service.matchAll(posts, filter({ types: ['status'] }));

      expect(decisions).toHaveLength(2);
      expect(decisions[0]).toMatchObject({ fbId: 'a', matched: true });
      expect(decisions[1]).toMatchObject({ fbId: 'b', matched: false });
    });

    it('stops matching once the limit is reached', () => {
      const posts = Array.from({ length: 10 }, (_, i) => post({ fbId: `p${i}` }));
      const decisions = service.matchAll(posts, filter({ limit: 3 }));

      expect(decisions.filter((d) => d.matched)).toHaveLength(3);
      expect(decisions[5].reason).toMatch(/limit of 3/);
    });

    it('does not count rejected posts against the limit', () => {
      const posts = [
        post({ fbId: 'a', type: 'video' }),
        post({ fbId: 'b' }),
        post({ fbId: 'c' }),
      ];
      const decisions = service.matchAll(posts, filter({ types: ['status'], limit: 2 }));
      expect(decisions.filter((d) => d.matched).map((d) => d.fbId)).toEqual(['b', 'c']);
    });
  });

  describe('combined criteria', () => {
    it('requires every criterion to pass', () => {
      const f = filter({
        years: [2019],
        types: ['status'],
        keyword: 'beach',
        containsText: true,
      });
      expect(service.match(post(), f).matched).toBe(true);

      // One failing criterion is enough to reject.
      expect(service.match(post({ type: 'photo' }), f).matched).toBe(false);
      expect(service.match(post({ postedAt: new Date(2020, 5, 1).getTime() }), f).matched).toBe(false);
      expect(service.match(post({ snippet: 'mountains', rawText: 'mountains' }), f).matched).toBe(false);
    });
  });
});
