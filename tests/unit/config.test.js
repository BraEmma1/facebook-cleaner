/**
 * @file Settings validation, selector-pack integrity and id derivation.
 *
 * @module tests/unit/config
 */

import { describe, it, expect } from 'vitest';
import { settingsSchema, filterSchema, selectorPackSchema, validate, tryValidate } from '../../core/config/schemas.js';
import { SettingsStore, MemoryStoreAdapter } from '../../core/config/settings-store.js';
import { DEFAULT_SELECTOR_PACK, cloneDefaultPack } from '../../core/config/default-selector-pack.js';
import { DEFAULT_SETTINGS } from '../../core/config/constants.js';
import { toMatcher, describeStrategy } from '../../core/automation/selector-resolver.js';
import { deriveFbId } from '../../core/automation/activity-log-scanner.js';
import { extractIdFragment, distinctiveFragment } from '../../core/automation/delete-engine.js';

describe('settingsSchema', () => {
  it('fills in every default from an empty object', () => {
    const result = validate(settingsSchema, {});
    expect(result).toMatchObject(DEFAULT_SETTINGS);
  });

  it('rejects maxDelayMs below minDelayMs', () => {
    expect(() => validate(settingsSchema, { minDelayMs: 5000, maxDelayMs: 1000 })).toThrow(/greater than or equal/);
  });

  it('accepts equal min and max delays', () => {
    expect(() => validate(settingsSchema, { minDelayMs: 2000, maxDelayMs: 2000 })).not.toThrow();
  });

  it('rejects an out-of-range delay', () => {
    expect(() => validate(settingsSchema, { minDelayMs: 10 })).toThrow();
  });

  it('rejects an unknown humanisation level', () => {
    expect(() => validate(settingsSchema, { humanizationLevel: 'reckless' })).toThrow();
  });

  it('caps the bulk batch size at Facebook\'s limit', () => {
    expect(() => validate(settingsSchema, { bulkBatchSize: 200 })).toThrow();
  });

  it('strips unknown keys instead of persisting them', () => {
    const result = validate(settingsSchema, { notARealSetting: true });
    expect(result).not.toHaveProperty('notARealSetting');
  });

  it('rejects a malformed proxy URL', () => {
    expect(() => validate(settingsSchema, { proxyUrl: 'not a url' })).toThrow();
    expect(() => validate(settingsSchema, { proxyUrl: '' })).not.toThrow();
    expect(() => validate(settingsSchema, { proxyUrl: 'http://127.0.0.1:8080' })).not.toThrow();
  });
});

describe('filterSchema', () => {
  it('defaults to no constraints', () => {
    const result = validate(filterSchema, {});
    expect(result.dateFrom).toBeNull();
    expect(result.types).toEqual([]);
    expect(result.keywordMode).toBe('contains');
  });

  it('rejects an inverted date range', () => {
    expect(() => validate(filterSchema, { dateFrom: 2000, dateTo: 1000 })).toThrow();
  });

  it('rejects an invalid regex before it reaches the engine', () => {
    expect(() => validate(filterSchema, { keyword: '([', keywordMode: 'regex' })).toThrow();
  });

  it('accepts a valid regex', () => {
    expect(() => validate(filterSchema, { keyword: '^hello\\s+world$', keywordMode: 'regex' })).not.toThrow();
  });

  it('rejects an unknown post type', () => {
    expect(() => validate(filterSchema, { types: ['telepathy'] })).toThrow();
  });

  it('rejects an out-of-range month', () => {
    expect(() => validate(filterSchema, { months: [13] })).toThrow();
  });
});

describe('SettingsStore', () => {
  it('returns defaults for an empty store', () => {
    const store = new SettingsStore({ store: new MemoryStoreAdapter() });
    expect(store.getAll()).toMatchObject(DEFAULT_SETTINGS);
  });

  it('persists and reads back an update', () => {
    const store = new SettingsStore({ store: new MemoryStoreAdapter() });
    store.update({ headless: true, maxRetries: 5 });

    expect(store.get('headless')).toBe(true);
    expect(store.get('maxRetries')).toBe(5);
  });

  it('validates the merged object, not just the patch', () => {
    // maxDelayMs is unchanged, but the new min would invert the range.
    const store = new SettingsStore({ store: new MemoryStoreAdapter() });
    store.update({ minDelayMs: 1000, maxDelayMs: 2000 });
    expect(() => store.update({ minDelayMs: 9000 })).toThrow(/greater than or equal/);
  });

  it('repairs a corrupt persisted object rather than crashing', () => {
    const adapter = new MemoryStoreAdapter();
    adapter.set('settings', { minDelayMs: 'not a number', humanizationLevel: 42 });

    const store = new SettingsStore({ store: adapter });
    expect(store.getAll()).toMatchObject(DEFAULT_SETTINGS);
  });

  it('restores defaults on reset', () => {
    const store = new SettingsStore({ store: new MemoryStoreAdapter() });
    store.update({ headless: true });
    store.reset();
    expect(store.get('headless')).toBe(DEFAULT_SETTINGS.headless);
  });

  it('emits a change event', () => {
    /** @type {any[]} */
    const seen = [];
    const bus = /** @type {any} */ ({ emit: (type, payload) => seen.push({ type, payload }) });
    const store = new SettingsStore({ store: new MemoryStoreAdapter(), bus });

    store.update({ headless: true });
    expect(seen.at(-1).type).toBe('settings:changed');
    expect(seen.at(-1).payload.changed).toContain('headless');
  });
});

describe('default selector pack', () => {
  it('passes its own schema', () => {
    const result = tryValidate(selectorPackSchema, cloneDefaultPack());
    expect(result.ok).toBe(true);
  });

  it('gives every target at least one strategy', () => {
    for (const [key, target] of Object.entries(DEFAULT_SELECTOR_PACK.targets)) {
      expect(target.strategies.length, `${key} has no strategies`).toBeGreaterThan(0);
    }
  });

  it('documents every target', () => {
    for (const [key, target] of Object.entries(DEFAULT_SELECTOR_PACK.targets)) {
      expect(target.description, `${key} is undocumented`).toBeTruthy();
    }
  });

  it('defines the targets the engine actually resolves', () => {
    const required = [
      'activityRow', 'rowActionButton', 'menuDeleteItem', 'confirmDialog', 'confirmDeleteButton',
      'loginForm', 'loggedInMarker', 'captchaFrame', 'bulkRowCheckbox', 'bulkTrashButton',
      'manageActivityButton', 'endOfActivityMarker', 'cookieBanner', 'genericDismissButton',
      'dialogCancelButton', 'activityLoadingSpinner', 'accountMenuButton', 'logoutMenuItem',
    ];
    for (const key of required) {
      expect(DEFAULT_SELECTOR_PACK.targets, `missing target: ${key}`).toHaveProperty(key);
    }
  });

  it('never keys a strategy on an obfuscated Facebook class name', () => {
    // Class names like `x1i10hfl` rotate within weeks; a strategy built on one
    // is dead on arrival.
    for (const [key, target] of Object.entries(DEFAULT_SELECTOR_PACK.targets)) {
      for (const strategy of target.strategies) {
        if (strategy.kind !== 'css') continue;
        expect(strategy.value, `${key} uses a generated class name`).not.toMatch(/\.x[a-z0-9]{6,}/);
      }
    }
  });

  it('carries checkpoint signals for URL and text', () => {
    expect(DEFAULT_SELECTOR_PACK.checkpointSignals.urlFragments.length).toBeGreaterThan(0);
    expect(DEFAULT_SELECTOR_PACK.checkpointSignals.textFragments.length).toBeGreaterThan(0);
  });

  it('clones into a mutable copy', () => {
    // The resolver reorders strategies in place while healing.
    const clone = cloneDefaultPack();
    expect(() => clone.targets.activityRow.strategies.push({ kind: 'css', value: 'div' })).not.toThrow();
    expect(DEFAULT_SELECTOR_PACK.targets.activityRow.strategies).not.toHaveLength(
      clone.targets.activityRow.strategies.length,
    );
  });

  it('rejects a pack with an empty strategy list', () => {
    const broken = cloneDefaultPack();
    broken.targets.activityRow.strategies = [];
    expect(tryValidate(selectorPackSchema, broken).ok).toBe(false);
  });
});

describe('toMatcher', () => {
  it('compiles a /pattern/flags string to a RegExp', () => {
    const matcher = toMatcher('/^delete$/i');
    expect(matcher).toBeInstanceOf(RegExp);
    expect(/** @type {RegExp} */ (matcher).test('Delete')).toBe(true);
  });

  it('leaves a plain string alone', () => {
    expect(toMatcher('Delete')).toBe('Delete');
  });

  it('does not treat a bare slash as a pattern', () => {
    expect(toMatcher('a/b')).toBe('a/b');
  });
});

describe('describeStrategy', () => {
  it('produces a stable signature', () => {
    const strategy = { kind: 'role', role: 'button', value: '/delete/i' };
    expect(describeStrategy(strategy)).toBe(describeStrategy({ ...strategy }));
    expect(describeStrategy(strategy)).toContain('role');
  });

  it('distinguishes different strategies', () => {
    expect(describeStrategy({ kind: 'css', value: 'a' })).not.toBe(describeStrategy({ kind: 'css', value: 'b' }));
  });
});

describe('deriveFbId', () => {
  it('extracts a story_fbid', () => {
    expect(deriveFbId({ permalink: 'https://www.facebook.com/x?story_fbid=12345&id=9' })).toBe('12345');
  });

  it('extracts a /posts/ id', () => {
    expect(deriveFbId({ permalink: 'https://www.facebook.com/jane/posts/98765' })).toBe('98765');
  });

  it('extracts a pfbid-style id', () => {
    expect(deriveFbId({ permalink: 'https://www.facebook.com/jane/posts/pfbid0abcXYZ' })).toBe('0abcXYZ');
  });

  it('extracts a photo fbid', () => {
    expect(deriveFbId({ permalink: 'https://www.facebook.com/photo/?fbid=555' })).toBe('555');
  });

  it('extracts a video id', () => {
    expect(deriveFbId({ permalink: 'https://www.facebook.com/jane/videos/777' })).toBe('777');
  });

  it('synthesises a stable hash when no id is present', () => {
    const row = { permalink: '', text: 'A memorable post about nothing', rawTime: '2 h' };
    const first = deriveFbId(row);
    expect(first).toMatch(/^syn_[0-9a-f]{8}$/);
    expect(deriveFbId({ ...row })).toBe(first);
  });

  it('gives different hashes to different content', () => {
    const a = deriveFbId({ text: 'post one', rawTime: '1 h' });
    const b = deriveFbId({ text: 'post two', rawTime: '1 h' });
    expect(a).not.toBe(b);
  });

  it('returns an empty string when there is nothing to hash', () => {
    expect(deriveFbId({ permalink: '', text: '', rawTime: '' })).toBe('');
  });
});

describe('delete-engine helpers', () => {
  it('extracts an id fragment for attribute matching', () => {
    expect(extractIdFragment('https://www.facebook.com/x?story_fbid=42')).toBe('42');
    expect(extractIdFragment('https://www.facebook.com/jane/posts/pfbid9')).toBe('pfbid9');
    expect(extractIdFragment('https://example.com/no-id')).toBe('');
  });

  it('refuses a text fragment too short to identify a row safely', () => {
    // Matching on "ok" could target the wrong post — and this drives deletion.
    expect(distinctiveFragment('ok')).toBe('');
    expect(distinctiveFragment('😂')).toBe('');
    expect(distinctiveFragment('')).toBe('');
  });

  it('returns a bounded fragment for longer text', () => {
    const fragment = distinctiveFragment('  A reasonably long post   about   something specific  ');
    expect(fragment).toBe('A reasonably long post about something specific');
    expect(distinctiveFragment('x'.repeat(200))).toHaveLength(60);
  });
});
