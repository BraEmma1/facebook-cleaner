/**
 * @file Structured logging.
 *
 * One log call fans out to three sinks: the console (developer), the SQLite
 * `events` table (queryable history, exportable), and the event bus (live tail
 * in the UI). Sinks are optional so the logger works in unit tests with no
 * database attached.
 *
 * @module core/services/logger
 */

import { LogLevel } from '../config/constants.js';
import { Events } from '../utils/event-bus.js';
import { isoTimestamp } from '../utils/time.js';

export class Logger {
  /** @type {import('../db/repositories/event-repository.js').EventRepository|null} */
  #events;

  /** @type {import('../utils/event-bus.js').EventBus|null} */
  #bus;

  /** @type {number} */
  #threshold;

  /** @type {string} */
  #scope;

  /** @type {number|null} */
  #runId = null;

  /** @type {boolean} */
  #console;

  /**
   * @param {object} [options]
   * @param {import('../db/repositories/event-repository.js').EventRepository} [options.events]
   * @param {import('../utils/event-bus.js').EventBus} [options.bus]
   * @param {string} [options.level] Minimum level to emit.
   * @param {string} [options.scope] Subsystem label, e.g. `'delete-engine'`.
   * @param {boolean} [options.console] Mirror to stdout/stderr.
   */
  constructor({ events = null, bus = null, level = 'info', scope = 'app', console: useConsole = true } = {}) {
    this.#events = events;
    this.#bus = bus;
    this.#threshold = LogLevel[level] ?? LogLevel.info;
    this.#scope = scope;
    this.#console = useConsole;
  }

  /**
   * Derive a logger that tags every entry with a different subsystem, sharing
   * this logger's sinks and threshold.
   *
   * @param {string} scope
   * @returns {Logger}
   */
  child(scope) {
    const child = new Logger({
      events: this.#events,
      bus: this.#bus,
      scope,
      console: this.#console,
    });
    child.setLevelValue(this.#threshold);
    child.bindRun(this.#runId);
    return child;
  }

  /**
   * Attach a run id to subsequent entries so the UI can filter by run.
   *
   * @param {number|null} runId
   * @returns {void}
   */
  bindRun(runId) {
    this.#runId = runId;
  }

  /**
   * @param {string} level One of `debug`, `info`, `warn`, `error`.
   * @returns {void}
   */
  setLevel(level) {
    this.#threshold = LogLevel[level] ?? LogLevel.info;
  }

  /**
   * @param {number} value Numeric threshold from {@link LogLevel}.
   * @returns {void}
   */
  setLevelValue(value) {
    this.#threshold = value;
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [data]
   * @returns {void}
   */
  debug(message, data) {
    this.#write('debug', message, data);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [data]
   * @returns {void}
   */
  info(message, data) {
    this.#write('info', message, data);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [data]
   * @returns {void}
   */
  warn(message, data) {
    this.#write('warn', message, data);
  }

  /**
   * @param {string} message
   * @param {Record<string, unknown>} [data]
   * @param {string|null} [screenshot] Path to a related capture.
   * @returns {void}
   */
  error(message, data, screenshot = null) {
    this.#write('error', message, data, screenshot);
  }

  /**
   * Fan a single entry out to every configured sink.
   *
   * @param {string} level
   * @param {string} message
   * @param {Record<string, unknown>} [data]
   * @param {string|null} [screenshot]
   * @returns {void}
   */
  #write(level, message, data = undefined, screenshot = null) {
    if ((LogLevel[level] ?? 0) < this.#threshold) return;

    const at = Date.now();

    if (this.#console) {
      const line = `${isoTimestamp(at)} [${level.toUpperCase().padEnd(5)}] (${this.#scope}) ${message}`;
      const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
      if (data && Object.keys(data).length > 0) sink(line, data);
      else sink(line);
    }

    this.#events?.append({
      runId: this.#runId,
      level,
      scope: this.#scope,
      message,
      data: data ?? null,
      screenshot,
    });

    this.#bus?.emit(Events.LOG, {
      at,
      level,
      scope: this.#scope,
      message,
      data: data ?? null,
      runId: this.#runId,
      screenshot,
    });
  }
}

/**
 * A logger that discards everything. Useful as a default parameter so callers
 * never need null checks.
 *
 * @returns {Logger}
 */
export function createNullLogger() {
  return new Logger({ level: 'error', console: false });
}
