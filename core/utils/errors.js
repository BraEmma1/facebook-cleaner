/**
 * @file Typed error hierarchy.
 *
 * Every failure crossing a module boundary is one of these. Callers branch on
 * `error.code` (stable, machine-readable) rather than on message text, and the
 * `retryable` flag lets {@link module:core/automation/retry-manager} decide
 * whether an operation is worth another attempt without knowing what it was.
 *
 * @module core/utils/errors
 */

/**
 * Base class for all application errors.
 */
export class AppError extends Error {
  /**
   * @param {string} message Human-readable description.
   * @param {object} [options]
   * @param {string} [options.code] Stable machine-readable code.
   * @param {boolean} [options.retryable] Whether retrying may succeed.
   * @param {Error} [options.cause] Underlying error.
   * @param {Record<string, unknown>} [options.context] Structured diagnostic data.
   */
  constructor(message, { code = 'APP_ERROR', retryable = false, cause, context = {} } = {}) {
    super(message, cause ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.retryable = retryable;
    this.context = context;
    Error.captureStackTrace?.(this, new.target);
  }

  /**
   * Serialise for IPC / persistence. `Error` is not structured-cloneable in a
   * useful way, so everything crossing the IPC boundary goes through this.
   *
   * @returns {{name: string, code: string, message: string, retryable: boolean,
   *   context: Record<string, unknown>, stack: string|undefined}}
   */
  toJSON() {
    return {
      name: this.name,
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      context: this.context,
      stack: this.stack,
    };
  }
}

/** Configuration or user input failed validation. */
export class ValidationError extends AppError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [context]
   */
  constructor(message, context = {}) {
    super(message, { code: 'VALIDATION_ERROR', retryable: false, context });
  }
}

/** The browser could not be launched, or died mid-run. */
export class BrowserError extends AppError {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {Error} [options.cause]
   * @param {Record<string, unknown>} [options.context]
   */
  constructor(message, { cause, context = {} } = {}) {
    super(message, { code: 'BROWSER_ERROR', retryable: true, cause, context });
  }
}

/** No usable Facebook session — the user must log in again. */
export class SessionError extends AppError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [context]
   */
  constructor(message, context = {}) {
    super(message, { code: 'SESSION_ERROR', retryable: false, context });
  }
}

/**
 * Facebook interrupted automation with a checkpoint: CAPTCHA, 2FA prompt,
 * "confirm it's you", or a temporary block. This is always terminal — the run
 * must stop and hand control back to the human.
 */
export class CheckpointError extends AppError {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {string} [options.kind] One of `captcha`, `two_factor`, `identity`,
   *   `rate_limit`, `unknown`.
   * @param {string} [options.url] URL where the checkpoint appeared.
   * @param {Record<string, unknown>} [options.context]
   */
  constructor(message, { kind = 'unknown', url = '', context = {} } = {}) {
    super(message, {
      code: 'CHECKPOINT_ERROR',
      retryable: false,
      context: { ...context, kind, url },
    });
    this.kind = kind;
    this.url = url;
  }
}

/** A selector could not be resolved by any strategy in its chain. */
export class SelectorError extends AppError {
  /**
   * @param {string} key Selector-pack key that failed.
   * @param {object} [options]
   * @param {string[]} [options.tried] Human-readable descriptions of attempts.
   * @param {Record<string, unknown>} [options.context]
   */
  constructor(key, { tried = [], context = {} } = {}) {
    super(`No strategy resolved selector "${key}" (${tried.length} attempted)`, {
      code: 'SELECTOR_ERROR',
      retryable: true,
      context: { ...context, key, tried },
    });
    this.key = key;
    this.tried = tried;
  }
}

/** A navigation or interaction exceeded its deadline. */
export class TimeoutError extends AppError {
  /**
   * @param {string} message
   * @param {Record<string, unknown>} [context]
   */
  constructor(message, context = {}) {
    super(message, { code: 'TIMEOUT_ERROR', retryable: true, context });
  }
}

/** A single post could not be deleted. The run continues past these. */
export class DeletionError extends AppError {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {string} [options.postId]
   * @param {boolean} [options.retryable]
   * @param {Error} [options.cause]
   */
  constructor(message, { postId = '', retryable = true, cause } = {}) {
    super(message, { code: 'DELETION_ERROR', retryable, cause, context: { postId } });
    this.postId = postId;
  }
}

/** The operator pressed Emergency Stop. Unwinds the run without logging noise. */
export class AbortedError extends AppError {
  /**
   * @param {string} [message]
   */
  constructor(message = 'Run aborted by operator') {
    super(message, { code: 'ABORTED', retryable: false });
  }
}

/** Database access failed. */
export class DatabaseError extends AppError {
  /**
   * @param {string} message
   * @param {object} [options]
   * @param {Error} [options.cause]
   * @param {Record<string, unknown>} [options.context]
   */
  constructor(message, { cause, context = {} } = {}) {
    super(message, { code: 'DATABASE_ERROR', retryable: false, cause, context });
  }
}

/**
 * Normalise anything thrown into an {@link AppError}. Playwright throws plain
 * `Error`s whose only distinguishing feature is the message, so this is where
 * that string-sniffing is quarantined.
 *
 * @param {unknown} thrown The caught value.
 * @param {string} [fallbackMessage] Used when `thrown` carries no message.
 * @returns {AppError}
 */
export function toAppError(thrown, fallbackMessage = 'Unknown error') {
  if (thrown instanceof AppError) return thrown;

  const err = thrown instanceof Error ? thrown : new Error(String(thrown ?? fallbackMessage));
  const message = err.message || fallbackMessage;

  if (/Timeout \d+ms exceeded|timed? ?out/i.test(message)) {
    return new TimeoutError(message, { original: err.name });
  }
  if (/net::ERR_|ECONNRESET|ENOTFOUND|ECONNREFUSED|socket hang up/i.test(message)) {
    return new AppError(message, { code: 'NETWORK_ERROR', retryable: true, cause: err });
  }
  if (/Target (page|frame|context) .*closed|Browser has been closed|browserContext.*closed/i.test(message)) {
    return new BrowserError(message, { cause: err });
  }
  if (/Execution context was destroyed|Element is not attached/i.test(message)) {
    return new AppError(message, { code: 'STALE_DOM', retryable: true, cause: err });
  }

  return new AppError(message, { code: 'UNEXPECTED_ERROR', retryable: false, cause: err });
}
