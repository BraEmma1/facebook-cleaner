/**
 * @file Post type classification.
 *
 * @module tests/unit/post-classifier
 */

import { describe, it, expect } from 'vitest';
import { PostClassifier } from '../../core/automation/post-classifier.js';
import { PostType } from '../../core/config/constants.js';

const classifier = new PostClassifier();

/**
 * Build a row descriptor.
 *
 * @param {Partial<Record<string, any>>} [overrides]
 * @returns {Record<string, any>}
 */
function row(overrides = {}) {
  return {
    text: '',
    snippet: '',
    permalink: '',
    linkHrefs: [],
    imageCount: 0,
    videoCount: 0,
    ariaLabels: [],
    ...overrides,
  };
}

describe('PostClassifier', () => {
  it('identifies a plain status update', () => {
    const result = classifier.classify(row({ text: 'Just finished a great book', snippet: 'Just finished a great book' }));
    expect(result.type).toBe(PostType.STATUS);
  });

  it('identifies photos from the permalink', () => {
    const result = classifier.classify(
      row({ text: 'Jane added a new photo', linkHrefs: ['https://www.facebook.com/photo/?fbid=123'] }),
    );
    expect(result.type).toBe(PostType.PHOTO);
  });

  it('identifies photos from upload phrasing', () => {
    expect(classifier.classify(row({ text: 'Jane added 3 new photos' })).type).toBe(PostType.PHOTO);
    expect(classifier.classify(row({ text: 'updated her profile picture' })).type).toBe(PostType.PHOTO);
  });

  it('identifies videos from a video element', () => {
    expect(classifier.classify(row({ text: 'A clip', videoCount: 1 })).type).toBe(PostType.VIDEO);
  });

  it('identifies videos from a reel link', () => {
    const result = classifier.classify(row({ linkHrefs: ['https://www.facebook.com/reel/998877'] }));
    expect(result.type).toBe(PostType.VIDEO);
  });

  it('prefers video over photo when both signals are present', () => {
    // A video post also carries a thumbnail image; video is the truer label.
    const result = classifier.classify(
      row({ text: 'posted a video', imageCount: 2, linkHrefs: ['https://www.facebook.com/videos/123'] }),
    );
    expect(result.type).toBe(PostType.VIDEO);
  });

  it('identifies shared posts', () => {
    expect(classifier.classify(row({ text: 'Jane shared a post' })).type).toBe(PostType.SHARED);
    expect(classifier.classify(row({ text: "shared Bob's photo" })).type).toBe(PostType.SHARED);
  });

  it('prefers shared over video for a shared video', () => {
    // A share is the more specific classification: the user's action was to
    // share, not to upload.
    const result = classifier.classify(row({ text: 'Jane shared a video', videoCount: 1 }));
    expect(result.type).toBe(PostType.SHARED);
  });

  it('identifies check-ins', () => {
    expect(classifier.classify(row({ text: 'Jane checked in at The Blue Cafe' })).type).toBe(PostType.CHECKIN);
    expect(
      classifier.classify(row({ linkHrefs: ['https://www.facebook.com/places/london'] })).type,
    ).toBe(PostType.CHECKIN);
  });

  it('identifies life events, ahead of check-in phrasing', () => {
    expect(classifier.classify(row({ text: 'Jane started a new job at Acme' })).type).toBe(PostType.LIFE_EVENT);
    expect(classifier.classify(row({ text: 'Jane got married' })).type).toBe(PostType.LIFE_EVENT);
    expect(classifier.classify(row({ text: 'Jane moved to Berlin' })).type).toBe(PostType.LIFE_EVENT);
  });

  it('identifies external links', () => {
    const result = classifier.classify(row({ linkHrefs: ['https://example.com/article'] }));
    expect(result.type).toBe(PostType.LINK);
  });

  it('does not treat internal Facebook links as external', () => {
    const result = classifier.classify(
      row({ text: 'hello world', snippet: 'hello world', linkHrefs: ['https://www.facebook.com/someone'] }),
    );
    expect(result.type).toBe(PostType.STATUS);
  });

  it('falls back to unknown when there is no signal at all', () => {
    expect(classifier.classify(row()).type).toBe(PostType.UNKNOWN);
  });

  it('tolerates a partial descriptor without throwing', () => {
    expect(() => classifier.classify({})).not.toThrow();
    expect(classifier.classify({}).type).toBe(PostType.UNKNOWN);
  });

  describe('hasText', () => {
    it('recognises real body text', () => {
      expect(classifier.hasText({ snippet: 'Thinking about the weekend ahead', text: '' })).toBe(true);
    });

    it('returns false for an empty snippet', () => {
      expect(classifier.hasText({ snippet: '   ', text: '' })).toBe(false);
    });

    it('rejects auto-generated captions', () => {
      expect(classifier.hasText({ snippet: 'Jane Doe added 3 new photos', text: '' })).toBe(false);
      expect(classifier.hasText({ snippet: 'Bob Smith shared a link', text: '' })).toBe(false);
    });

    it('keeps long text that merely starts like a caption', () => {
      const long = 'Jane added so much to this project over the years and I wanted to write a proper note about all of it';
      expect(classifier.hasText({ snippet: long, text: '' })).toBe(true);
    });
  });
});
