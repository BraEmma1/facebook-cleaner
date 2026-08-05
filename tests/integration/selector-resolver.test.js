/**
 * @file Selector resolution and self-healing.
 *
 * Uses a fake Playwright scope rather than a real browser: the behaviour under
 * test is the *fallback and promotion logic*, which is entirely ours. A real
 * Chromium would only slow this down and add nothing.
 *
 * @module tests/integration/selector-resolver
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import { SelectorResolver } from '../../core/automation/selector-resolver.js';
import { SelectorPackStore } from '../../core/config/selector-pack-store.js';
import { createNullLogger } from '../../core/services/logger.js';
import { EventBus, Events } from '../../core/utils/event-bus.js';
import { SelectorError } from '../../core/utils/errors.js';
import { DatabaseConnection } from '../../core/db/database.js';
import { EventRepository } from '../../core/db/repositories/event-repository.js';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A fake Playwright locator whose resolution outcome is scripted.
 *
 * @param {object} options
 * @param {boolean} options.resolves
 * @param {number} [options.count]
 * @returns {Record<string, any>}
 */
function fakeLocator({ resolves, count = 1 }) {
  const locator = {
    waitFor: vi.fn(async () => {
      if (!resolves) throw new Error('Timeout 1800ms exceeded');
    }),
    count: vi.fn(async () => (resolves ? count : 0)),
    first: vi.fn(() => locator),
    nth: vi.fn(() => locator),
    filter: vi.fn(() => locator),
    locator: vi.fn(() => locator),
  };
  return locator;
}

/**
 * A fake scope that resolves only the strategies named in `working`.
 *
 * @param {Set<string>} working Strategy identifiers that succeed.
 * @returns {Record<string, any>}
 */
function fakeScope(working) {
  /**
   * @param {string} id
   * @returns {Record<string, any>}
   */
  const build = (id) => fakeLocator({ resolves: working.has(id) });

  return {
    getByRole: vi.fn((role, options) => build(`role:${role}:${String(options?.name ?? '')}`)),
    getByLabel: vi.fn((name) => build(`label:${String(name)}`)),
    getByText: vi.fn((text) => build(`text:${String(text)}`)),
    getByTestId: vi.fn((id) => build(`testid:${id}`)),
    getByPlaceholder: vi.fn((p) => build(`placeholder:${String(p)}`)),
    getByAltText: vi.fn((a) => build(`alt:${String(a)}`)),
    getByTitle: vi.fn((t) => build(`title:${String(t)}`)),
    locator: vi.fn((css) => build(`css:${css}`)),
  };
}

/** @type {string} */
let tempDir;
/** @type {DatabaseConnection} */
let db;
/** @type {EventRepository} */
let events;
/** @type {EventBus} */
let bus;

/**
 * Build a resolver over a purpose-built pack.
 *
 * @param {Record<string, any>} targets
 * @returns {{resolver: SelectorResolver, packStore: SelectorPackStore}}
 */
function buildResolver(targets) {
  const filePath = join(tempDir, `pack-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(
    filePath,
    JSON.stringify({ version: 1, updatedAt: '', navigation: {}, checkpointSignals: { urlFragments: [], textFragments: [] }, targets }),
    'utf8',
  );

  const packStore = new SelectorPackStore({ filePath, logger: createNullLogger() });
  const resolver = new SelectorResolver({
    packStore,
    logger: createNullLogger(),
    events,
    bus,
    probeTimeout: 20,
  });

  return { resolver, packStore };
}

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'fbcleaner-test-'));
  db = new DatabaseConnection({ filePath: ':memory:' });
  db.open();
  events = new EventRepository({ db });
  bus = new EventBus();
});

describe('SelectorResolver', () => {
  it('resolves via the first working strategy', async () => {
    const { resolver } = buildResolver({
      target: {
        description: 'test',
        strategies: [{ kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' }],
      },
    });

    const result = await resolver.resolve(fakeScope(new Set(['css:div.a'])), 'target');
    expect(result.index).toBe(0);
  });

  it('falls through to a later strategy when the first fails', async () => {
    const { resolver } = buildResolver({
      target: {
        description: 'test',
        strategies: [
          { kind: 'css', value: 'div.dead', nth: null, exact: false, hasText: '', within: '', note: '' },
          { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
        ],
      },
    });

    const result = await resolver.resolve(fakeScope(new Set(['css:div.alive'])), 'target');
    expect(result.index).toBe(1);
  });

  it('throws SelectorError when the chain is exhausted', async () => {
    const { resolver } = buildResolver({
      target: {
        description: 'test',
        strategies: [
          { kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' },
          { kind: 'css', value: 'div.b', nth: null, exact: false, hasText: '', within: '', note: '' },
        ],
      },
    });

    await expect(resolver.resolve(fakeScope(new Set()), 'target')).rejects.toBeInstanceOf(SelectorError);
  });

  it('reports a missing target rather than silently resolving nothing', async () => {
    const { resolver } = buildResolver({ other: { description: '', strategies: [{ kind: 'css', value: 'x', nth: null, exact: false, hasText: '', within: '', note: '' }] } });
    await expect(resolver.resolve(fakeScope(new Set()), 'absent')).rejects.toBeInstanceOf(SelectorError);
  });

  it('publishes a failure event with what it tried', async () => {
    /** @type {any[]} */
    const failures = [];
    bus.on(Events.SELECTOR_FAILED, (payload) => failures.push(payload));

    const { resolver } = buildResolver({
      target: { description: '', strategies: [{ kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' }] },
    });

    await resolver.tryResolve(fakeScope(new Set()), 'target');
    expect(failures[0].tried).toHaveLength(1);
  });

  it('tryResolve returns null instead of throwing', async () => {
    const { resolver } = buildResolver({
      target: { description: '', strategies: [{ kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' }] },
    });

    await expect(resolver.tryResolve(fakeScope(new Set()), 'target')).resolves.toBeNull();
  });

  it('survives a strategy that throws while being built', async () => {
    // Schema-valid (`text` is a legal kind, `value` is a string) but the
    // /pattern/ compiles to an invalid RegExp, so #build throws. One broken
    // strategy must not abort the rest of the chain.
    const { resolver } = buildResolver({
      target: {
        description: '',
        strategies: [
          { kind: 'text', value: '/[unclosed/i', nth: null, exact: false, hasText: '', within: '', note: '' },
          { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
        ],
      },
    });

    const result = await resolver.resolve(fakeScope(new Set(['css:div.alive'])), 'target');
    expect(result.index).toBe(1);
  });

  it('falls back to the shipped pack when a strategy kind is not recognised', () => {
    // Schema validation catches this at the boundary, before the resolver runs.
    const { packStore } = buildResolver({
      target: {
        description: '',
        strategies: [{ kind: 'nonsense', value: 'x', nth: null, exact: false, hasText: '', within: '', note: '' }],
      },
    });

    expect(packStore.getTarget('target')).toBeNull();
    expect(packStore.getTarget('activityRow')).toBeTruthy();
  });

  it('records telemetry for successes and failures', async () => {
    const { resolver } = buildResolver({
      target: {
        description: '',
        strategies: [
          { kind: 'css', value: 'div.dead', nth: null, exact: false, hasText: '', within: '', note: '' },
          { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
        ],
      },
    });

    await resolver.resolve(fakeScope(new Set(['css:div.alive'])), 'target');

    const stats = events.selectorStats('target');
    expect(stats.find((s) => s.strategy.includes('div.dead')).failures).toBe(1);
    expect(stats.find((s) => s.strategy.includes('div.alive')).successes).toBe(1);
  });

  describe('self-healing', () => {
    it('promotes a fallback after three consecutive wins', async () => {
      const { resolver, packStore } = buildResolver({
        target: {
          description: '',
          strategies: [
            { kind: 'css', value: 'div.dead', nth: null, exact: false, hasText: '', within: '', note: '' },
            { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
          ],
        },
      });

      const scope = fakeScope(new Set(['css:div.alive']));

      // Two wins are not enough — a single transient miss must not reorder.
      await resolver.resolve(scope, 'target');
      await resolver.resolve(scope, 'target');
      expect(packStore.getTarget('target').strategies[0].value).toBe('div.dead');

      await resolver.resolve(scope, 'target');
      expect(packStore.getTarget('target').strategies[0].value).toBe('div.alive');
    });

    it('emits a healed event on promotion', async () => {
      /** @type {any[]} */
      const healed = [];
      bus.on(Events.SELECTOR_HEALED, (payload) => healed.push(payload));

      const { resolver } = buildResolver({
        target: {
          description: '',
          strategies: [
            { kind: 'css', value: 'div.dead', nth: null, exact: false, hasText: '', within: '', note: '' },
            { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
          ],
        },
      });

      const scope = fakeScope(new Set(['css:div.alive']));
      for (let i = 0; i < 3; i += 1) await resolver.resolve(scope, 'target');

      expect(healed).toHaveLength(1);
      expect(healed[0].fromIndex).toBe(1);
    });

    it('does not reorder when the leading strategy keeps working', async () => {
      const { resolver, packStore } = buildResolver({
        target: {
          description: '',
          strategies: [
            { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
            { kind: 'css', value: 'div.backup', nth: null, exact: false, hasText: '', within: '', note: '' },
          ],
        },
      });

      const scope = fakeScope(new Set(['css:div.alive', 'css:div.backup']));
      for (let i = 0; i < 5; i += 1) await resolver.resolve(scope, 'target');

      expect(packStore.getTarget('target').strategies[0].value).toBe('div.alive');
    });

    it('resets the streak when the leading strategy recovers', async () => {
      const { resolver, packStore } = buildResolver({
        target: {
          description: '',
          strategies: [
            { kind: 'css', value: 'div.flaky', nth: null, exact: false, hasText: '', within: '', note: '' },
            { kind: 'css', value: 'div.alive', nth: null, exact: false, hasText: '', within: '', note: '' },
          ],
        },
      });

      const fallbackOnly = fakeScope(new Set(['css:div.alive']));
      const bothWork = fakeScope(new Set(['css:div.flaky', 'css:div.alive']));

      await resolver.resolve(fallbackOnly, 'target');
      await resolver.resolve(fallbackOnly, 'target');
      await resolver.resolve(bothWork, 'target');
      await resolver.resolve(fallbackOnly, 'target');

      // The streak was broken, so no promotion has happened.
      expect(packStore.getTarget('target').strategies[0].value).toBe('div.flaky');
    });
  });

  describe('resolveAll', () => {
    it('returns the count from the first strategy that matches', async () => {
      const { resolver } = buildResolver({
        rows: {
          description: '',
          strategies: [
            { kind: 'css', value: 'div.none', nth: null, exact: false, hasText: '', within: '', note: '' },
            { kind: 'css', value: 'div.rows', nth: null, exact: false, hasText: '', within: '', note: '' },
          ],
        },
      });

      const result = await resolver.resolveAll(fakeScope(new Set(['css:div.rows'])), 'rows');
      expect(result.count).toBe(1);
    });

    it('throws when nothing matches', async () => {
      const { resolver } = buildResolver({
        rows: { description: '', strategies: [{ kind: 'css', value: 'div.none', nth: null, exact: false, hasText: '', within: '', note: '' }] },
      });

      await expect(resolver.resolveAll(fakeScope(new Set()), 'rows')).rejects.toBeInstanceOf(SelectorError);
    });
  });

  describe('isPresent', () => {
    it('is true when the target resolves', async () => {
      const { resolver } = buildResolver({
        t: { description: '', strategies: [{ kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' }] },
      });
      await expect(resolver.isPresent(fakeScope(new Set(['css:div.a'])), 't')).resolves.toBe(true);
    });

    it('is false when it does not', async () => {
      const { resolver } = buildResolver({
        t: { description: '', strategies: [{ kind: 'css', value: 'div.a', nth: null, exact: false, hasText: '', within: '', note: '' }] },
      });
      await expect(resolver.isPresent(fakeScope(new Set()), 't')).resolves.toBe(false);
    });
  });
});

describe('SelectorPackStore', () => {
  it('falls back to the shipped pack when the file is corrupt', () => {
    const filePath = join(tempDir, 'corrupt.json');
    writeFileSync(filePath, '{ not valid json', 'utf8');

    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });
    expect(store.getTarget('activityRow')).toBeTruthy();
  });

  it('falls back when the file fails validation', () => {
    const filePath = join(tempDir, 'invalid.json');
    writeFileSync(filePath, JSON.stringify({ version: 'not a number', targets: {} }), 'utf8');

    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });
    expect(store.getTarget('activityRow')).toBeTruthy();
  });

  it('creates the file when absent', () => {
    const store = new SelectorPackStore({ filePath: join(tempDir, 'new.json'), logger: createNullLogger() });
    expect(store.get().version).toBeGreaterThanOrEqual(1);
  });

  it('back-fills targets a partial user pack omits', () => {
    const filePath = join(tempDir, 'partial.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        targets: {
          activityRow: { description: 'mine', strategies: [{ kind: 'css', value: 'div.custom' }] },
        },
      }),
      'utf8',
    );

    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });

    // The customisation survives...
    expect(store.getTarget('activityRow').strategies[0].value).toBe('div.custom');
    // ...and the omitted targets are restored from the shipped pack.
    expect(store.getTarget('confirmDeleteButton')).toBeTruthy();
  });

  it('rejects an invalid pack on save', () => {
    const store = new SelectorPackStore({ filePath: join(tempDir, 'save.json'), logger: createNullLogger() });
    expect(() => store.save({ version: 1, targets: { x: { strategies: [] } } })).toThrow();
  });

  it('round-trips a valid saved pack', () => {
    const filePath = join(tempDir, 'roundtrip.json');
    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });

    store.save({
      version: 2,
      targets: { activityRow: { description: 'x', strategies: [{ kind: 'css', value: 'div.saved' }] } },
    });

    const reloaded = new SelectorPackStore({ filePath, logger: createNullLogger() });
    expect(reloaded.get().version).toBe(2);
    expect(reloaded.getTarget('activityRow').strategies[0].value).toBe('div.saved');
  });

  it('reverts to the shipped pack on reset', () => {
    const filePath = join(tempDir, 'reset.json');
    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });

    store.save({ version: 9, targets: { activityRow: { description: '', strategies: [{ kind: 'css', value: 'div.x' }] } } });
    store.reset();

    expect(store.getTarget('confirmDialog')).toBeTruthy();
  });

  it('merges checkpoint signals from both sources', () => {
    const filePath = join(tempDir, 'signals.json');
    writeFileSync(
      filePath,
      JSON.stringify({
        version: 1,
        checkpointSignals: { urlFragments: ['/custom-checkpoint/'], textFragments: [] },
        targets: { activityRow: { description: '', strategies: [{ kind: 'css', value: 'div' }] } },
      }),
      'utf8',
    );

    const store = new SelectorPackStore({ filePath, logger: createNullLogger() });
    const signals = store.getCheckpointSignals();

    expect(signals.urlFragments).toContain('/custom-checkpoint/');
    expect(signals.urlFragments).toContain('/checkpoint/');
  });
});
