/**
 * @file Dependency-injection container.
 *
 * A small factory registry rather than a decorator-based framework. Every class
 * in `core/` already takes its collaborators through a single options object,
 * so all this needs to do is wire them once, memoise singletons, and expose a
 * disposal order. That keeps the composition root readable — you can see the
 * entire object graph on one screen — and keeps `core/` free of framework
 * imports, which is what allows the automation layer to be unit-tested with
 * hand-built fakes.
 *
 * @module core/container
 */

import { createPaths } from './config/paths.js';
import { SettingsStore, MemoryStoreAdapter } from './config/settings-store.js';
import { SelectorPackStore } from './config/selector-pack-store.js';

import { DatabaseConnection } from './db/database.js';
import { PostRepository } from './db/repositories/post-repository.js';
import { RunRepository } from './db/repositories/run-repository.js';
import { EventRepository } from './db/repositories/event-repository.js';

import { BrowserManager } from './automation/browser-manager.js';
import { SessionManager } from './automation/session-manager.js';
import { SelectorResolver } from './automation/selector-resolver.js';
import { CheckpointDetector } from './automation/checkpoint-detector.js';
import { HumanBehavior } from './automation/human-behavior.js';
import { RetryManager } from './automation/retry-manager.js';
import { ScreenshotService } from './automation/screenshot-service.js';
import { ErrorReporter } from './automation/error-reporter.js';
import { FacebookNavigator } from './automation/facebook-navigator.js';
import { ActivityLogScanner } from './automation/activity-log-scanner.js';
import { PostClassifier } from './automation/post-classifier.js';
import { ConfirmationHandler } from './automation/confirmation-handler.js';
import { DeleteEngine } from './automation/delete-engine.js';

import { Logger } from './services/logger.js';
import { FilterService } from './services/filter-service.js';
import { StatsService } from './services/stats-service.js';
import { ExportService } from './services/export-service.js';
import { RunController } from './services/run-controller.js';

import { EventBus } from './utils/event-bus.js';

/**
 * Minimal service locator with lazy singletons and cycle detection.
 */
export class Container {
  /** @type {Map<string, (c: Container) => unknown>} */
  #factories = new Map();

  /** @type {Map<string, unknown>} */
  #instances = new Map();

  /** @type {Set<string>} */
  #resolving = new Set();

  /**
   * Register a lazily-constructed singleton.
   *
   * @param {string} name
   * @param {(container: Container) => unknown} factory
   * @returns {Container} `this`, for chaining.
   */
  register(name, factory) {
    this.#factories.set(name, factory);
    return this;
  }

  /**
   * Register an already-constructed value.
   *
   * @param {string} name
   * @param {unknown} value
   * @returns {Container}
   */
  registerValue(name, value) {
    this.#instances.set(name, value);
    return this;
  }

  /**
   * Resolve a dependency, constructing it on first use.
   *
   * @template T
   * @param {string} name
   * @returns {T}
   * @throws {Error} If unregistered, or if a circular dependency is detected.
   */
  resolve(name) {
    if (this.#instances.has(name)) return /** @type {T} */ (this.#instances.get(name));

    const factory = this.#factories.get(name);
    if (!factory) throw new Error(`Nothing registered under "${name}"`);

    if (this.#resolving.has(name)) {
      throw new Error(`Circular dependency detected while resolving "${name}"`);
    }

    this.#resolving.add(name);
    try {
      const instance = factory(this);
      this.#instances.set(name, instance);
      return /** @type {T} */ (instance);
    } finally {
      this.#resolving.delete(name);
    }
  }

  /**
   * @param {string} name
   * @returns {boolean}
   */
  has(name) {
    return this.#instances.has(name) || this.#factories.has(name);
  }

  /**
   * Dispose constructed services in reverse dependency order.
   *
   * @returns {Promise<void>}
   */
  async dispose() {
    // Reverse of construction order: the run controller must stop before the
    // browser closes, and the browser before the database that logs its exit.
    const order = ['runController', 'browser', 'events', 'db'];

    for (const name of order) {
      const instance = /** @type {any} */ (this.#instances.get(name));
      if (!instance) continue;
      try {
        if (typeof instance.shutdown === 'function') await instance.shutdown();
        else if (typeof instance.close === 'function') await instance.close();
        else if (typeof instance.dispose === 'function') instance.dispose();
      } catch (err) {
        console.error(`[Container] error disposing "${name}":`, err);
      }
    }

    this.#instances.clear();
  }
}

/**
 * Build the application's object graph.
 *
 * @param {object} options
 * @param {string} options.userDataDir Writable data root.
 * @param {import('./config/settings-store.js').StoreAdapter} [options.storeAdapter]
 *   Persistence for settings. Defaults to in-memory, so `core/` never has to
 *   import `electron-store`; the main process injects the real one.
 * @param {boolean} [options.enableConsoleLogs]
 * @returns {Container}
 */
export function createContainer({ userDataDir, storeAdapter, enableConsoleLogs = true }) {
  const container = new Container();

  container.registerValue('paths', createPaths(userDataDir));
  container.registerValue('bus', new EventBus());

  container.register('db', (c) => {
    const db = new DatabaseConnection({
      filePath: /** @type {any} */ (c.resolve('paths')).database,
      logger: null,
    });
    db.open();
    return db;
  });

  container.register('events', (c) => new EventRepository({ db: c.resolve('db') }));

  container.register('logger', (c) => {
    const logger = new Logger({
      events: c.resolve('events'),
      bus: c.resolve('bus'),
      level: 'info',
      scope: 'app',
      console: enableConsoleLogs,
    });
    // Settings are not available yet (they depend on nothing, but the store
    // adapter may be), so the level is corrected once settings resolve.
    return logger;
  });

  container.register('settings', (c) => {
    const store = new SettingsStore({
      store: storeAdapter ?? new MemoryStoreAdapter(),
      bus: c.resolve('bus'),
    });
    /** @type {Logger} */ (c.resolve('logger')).setLevel(String(store.get('logLevel')));
    return store;
  });

  container.register(
    'packStore',
    (c) =>
      new SelectorPackStore({
        filePath: /** @type {any} */ (c.resolve('paths')).selectorPack,
        logger: c.resolve('logger'),
      }),
  );

  container.register('runs', (c) => new RunRepository({ db: c.resolve('db') }));
  container.register('posts', (c) => new PostRepository({ db: c.resolve('db') }));

  container.register(
    'screenshots',
    (c) =>
      new ScreenshotService({
        directory: /** @type {any} */ (c.resolve('paths')).screenshotDir,
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('screenshots'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'browser',
    (c) =>
      new BrowserManager({
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('browser'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'selectors',
    (c) =>
      new SelectorResolver({
        packStore: c.resolve('packStore'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('selectors'),
        events: c.resolve('events'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'checkpoints',
    (c) =>
      new CheckpointDetector({
        packStore: c.resolve('packStore'),
        selectors: c.resolve('selectors'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('checkpoints'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'human',
    (c) =>
      new HumanBehavior({
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('human'),
      }),
  );

  container.register(
    'retry',
    (c) =>
      new RetryManager({
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('retry'),
      }),
  );

  container.register(
    'errors',
    (c) =>
      new ErrorReporter({
        screenshots: c.resolve('screenshots'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('errors'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'session',
    (c) =>
      new SessionManager({
        sessionFile: /** @type {any} */ (c.resolve('paths')).sessionFile,
        browser: c.resolve('browser'),
        selectors: c.resolve('selectors'),
        checkpoints: c.resolve('checkpoints'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('session'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'navigator',
    (c) =>
      new FacebookNavigator({
        browser: c.resolve('browser'),
        selectors: c.resolve('selectors'),
        checkpoints: c.resolve('checkpoints'),
        retry: c.resolve('retry'),
        human: c.resolve('human'),
        packStore: c.resolve('packStore'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('navigator'),
      }),
  );

  container.register('classifier', () => new PostClassifier());

  container.register(
    'scanner',
    (c) =>
      new ActivityLogScanner({
        browser: c.resolve('browser'),
        navigator: c.resolve('navigator'),
        selectors: c.resolve('selectors'),
        human: c.resolve('human'),
        classifier: c.resolve('classifier'),
        checkpoints: c.resolve('checkpoints'),
        retry: c.resolve('retry'),
        posts: c.resolve('posts'),
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('scanner'),
        bus: c.resolve('bus'),
      }),
  );

  container.register(
    'confirm',
    (c) =>
      new ConfirmationHandler({
        selectors: c.resolve('selectors'),
        human: c.resolve('human'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('confirm'),
      }),
  );

  container.register(
    'deleteEngine',
    (c) =>
      new DeleteEngine({
        browser: c.resolve('browser'),
        navigator: c.resolve('navigator'),
        selectors: c.resolve('selectors'),
        human: c.resolve('human'),
        confirm: c.resolve('confirm'),
        retry: c.resolve('retry'),
        checkpoints: c.resolve('checkpoints'),
        errors: c.resolve('errors'),
        posts: c.resolve('posts'),
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('delete'),
        bus: c.resolve('bus'),
      }),
  );

  container.register('filters', (c) => new FilterService({ classifier: c.resolve('classifier') }));
  container.register('stats', () => new StatsService());

  container.register(
    'exports',
    (c) =>
      new ExportService({
        posts: c.resolve('posts'),
        events: c.resolve('events'),
        exportDir: /** @type {any} */ (c.resolve('paths')).exportDir,
        logger: /** @type {Logger} */ (c.resolve('logger')).child('export'),
      }),
  );

  container.register(
    'runController',
    (c) =>
      new RunController({
        browser: c.resolve('browser'),
        session: c.resolve('session'),
        navigator: c.resolve('navigator'),
        scanner: c.resolve('scanner'),
        deleteEngine: c.resolve('deleteEngine'),
        selectors: c.resolve('selectors'),
        errors: c.resolve('errors'),
        runs: c.resolve('runs'),
        posts: c.resolve('posts'),
        filters: c.resolve('filters'),
        stats: c.resolve('stats'),
        settings: c.resolve('settings'),
        logger: /** @type {Logger} */ (c.resolve('logger')).child('run'),
        bus: c.resolve('bus'),
      }),
  );

  return container;
}
