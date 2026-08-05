/**
 * @file Joi validation schemas.
 *
 * Everything crossing a trust boundary — persisted settings, IPC payloads from
 * the renderer, and the hot-editable selector pack — is validated here before
 * it reaches business logic. The renderer is a browser context; treat its input
 * as untrusted even though we wrote it.
 *
 * @module core/config/schemas
 */

import Joi from 'joi';
import {
  ALL_POST_TYPES,
  DeleteMode,
  HumanizationLevel,
  DEFAULT_SETTINGS,
} from './constants.js';
import { ValidationError } from '../utils/errors.js';

/**
 * Operator settings. `.default()` on every key means a partial object
 * round-trips into a fully populated one, so callers never see `undefined`.
 */
export const settingsSchema = Joi.object({
  headless: Joi.boolean().default(DEFAULT_SETTINGS.headless),
  deleteMode: Joi.string()
    .valid(...Object.values(DeleteMode))
    .default(DEFAULT_SETTINGS.deleteMode),
  bulkBatchSize: Joi.number().integer().min(1).max(50).default(DEFAULT_SETTINGS.bulkBatchSize),

  minDelayMs: Joi.number().integer().min(250).max(600_000).default(DEFAULT_SETTINGS.minDelayMs),
  maxDelayMs: Joi.number()
    .integer()
    .min(250)
    .max(600_000)
    .default(DEFAULT_SETTINGS.maxDelayMs)
    .custom((value, helpers) => {
      const min = helpers.state.ancestors[0]?.minDelayMs;
      if (typeof min === 'number' && value < min) {
        return helpers.error('any.invalid', { message: 'maxDelayMs must be >= minDelayMs' });
      }
      return value;
    })
    .messages({ 'any.invalid': '"maxDelayMs" must be greater than or equal to "minDelayMs"' }),

  maxRetries: Joi.number().integer().min(0).max(10).default(DEFAULT_SETTINGS.maxRetries),
  retryDelayMs: Joi.number().integer().min(0).max(120_000).default(DEFAULT_SETTINGS.retryDelayMs),
  retryBackoffFactor: Joi.number().min(1).max(5).default(DEFAULT_SETTINGS.retryBackoffFactor),

  humanizationLevel: Joi.string()
    .valid(...Object.values(HumanizationLevel))
    .default(DEFAULT_SETTINGS.humanizationLevel),

  /** `0` means unlimited. */
  maxPostsPerRun: Joi.number().integer().min(0).max(100_000).default(DEFAULT_SETTINGS.maxPostsPerRun),
  /** `0` means scroll until Facebook stops yielding new rows. */
  scanScrollLimit: Joi.number().integer().min(0).max(10_000).default(DEFAULT_SETTINGS.scanScrollLimit),

  screenshotOnFailure: Joi.boolean().default(DEFAULT_SETTINGS.screenshotOnFailure),
  screenshotOnCheckpoint: Joi.boolean().default(DEFAULT_SETTINGS.screenshotOnCheckpoint),
  stopOnCheckpoint: Joi.boolean().default(DEFAULT_SETTINGS.stopOnCheckpoint),

  logLevel: Joi.string().valid('debug', 'info', 'warn', 'error').default(DEFAULT_SETTINGS.logLevel),
  logRetentionDays: Joi.number().integer().min(1).max(365).default(DEFAULT_SETTINGS.logRetentionDays),
  confirmBeforeDelete: Joi.boolean().default(DEFAULT_SETTINGS.confirmBeforeDelete),

  viewportWidth: Joi.number().integer().min(1024).max(3840).default(DEFAULT_SETTINGS.viewportWidth),
  viewportHeight: Joi.number().integer().min(720).max(2160).default(DEFAULT_SETTINGS.viewportHeight),
  locale: Joi.string().max(35).default(DEFAULT_SETTINGS.locale),
  timezone: Joi.string().allow('').max(64).default(DEFAULT_SETTINGS.timezone),
  proxyUrl: Joi.string()
    .allow('')
    .uri({ scheme: ['http', 'https', 'socks5'] })
    .default(DEFAULT_SETTINGS.proxyUrl),
  slowMoMs: Joi.number().integer().min(0).max(5000).default(DEFAULT_SETTINGS.slowMoMs),
  navigationTimeoutMs: Joi.number().integer().min(5000).max(300_000).default(DEFAULT_SETTINGS.navigationTimeoutMs),
  actionTimeoutMs: Joi.number().integer().min(1000).max(120_000).default(DEFAULT_SETTINGS.actionTimeoutMs),
}).prefs({ abortEarly: false, stripUnknown: true });

/**
 * Filter criteria describing which posts a run should target.
 *
 * An empty/omitted field means "no constraint on this dimension". An empty
 * `types` array likewise means all types, not none — a UI that clears every
 * checkbox should not silently match everything, so the renderer guards that,
 * but the engine's fail-safe interpretation is the permissive one only because
 * a preview always precedes deletion.
 */
export const filterSchema = Joi.object({
  dateFrom: Joi.number().integer().allow(null).default(null),
  dateTo: Joi.number().integer().allow(null).default(null),
  years: Joi.array().items(Joi.number().integer().min(2004).max(2100)).default([]),
  months: Joi.array().items(Joi.number().integer().min(1).max(12)).default([]),
  keyword: Joi.string().allow('').max(500).default(''),
  keywordMode: Joi.string().valid('contains', 'exact', 'regex', 'any_word').default('contains'),
  caseSensitive: Joi.boolean().default(false),
  containsText: Joi.boolean().allow(null).default(null),
  types: Joi.array()
    .items(Joi.string().valid(...ALL_POST_TYPES))
    .default([]),
  excludeTypes: Joi.array()
    .items(Joi.string().valid(...ALL_POST_TYPES))
    .default([]),
  limit: Joi.number().integer().min(0).max(100_000).default(0),
})
  .custom((value, helpers) => {
    if (value.dateFrom !== null && value.dateTo !== null && value.dateFrom > value.dateTo) {
      return helpers.error('any.invalid');
    }
    if (value.keywordMode === 'regex' && value.keyword) {
      try {
        // Validate at the boundary so a bad pattern surfaces in the UI rather
        // than throwing mid-scan against 10,000 rows.
        new RegExp(value.keyword);
      } catch {
        return helpers.error('any.invalid', { message: 'keyword is not a valid regular expression' });
      }
    }
    return value;
  })
  .messages({ 'any.invalid': 'Filter is internally inconsistent (check date range and regex syntax)' })
  .prefs({ abortEarly: false, stripUnknown: true });

/** One strategy within a selector target's fallback chain. */
export const selectorStrategySchema = Joi.object({
  kind: Joi.string()
    .valid('role', 'label', 'text', 'testid', 'placeholder', 'alt', 'title', 'css', 'xpath')
    .required(),
  /** ARIA role — required when `kind === 'role'`. */
  role: Joi.string().when('kind', { is: 'role', then: Joi.required(), otherwise: Joi.optional() }),
  /**
   * Accessible name, visible text, or raw selector depending on `kind`.
   * A `/pattern/flags` string is compiled to a RegExp by the resolver.
   */
  value: Joi.string().allow('').default(''),
  exact: Joi.boolean().default(false),
  /** Restrict to elements containing this text. */
  hasText: Joi.string().allow('').default(''),
  /** Zero-based index when a strategy legitimately matches several nodes. */
  nth: Joi.number().integer().min(0).allow(null).default(null),
  /** Key of another target to scope this lookup within. */
  within: Joi.string().allow('').default(''),
  /** Human note explaining what this strategy keys off. */
  note: Joi.string().allow('').default(''),
}).prefs({ stripUnknown: true });

/** One logical UI target and its ordered fallback chain. */
export const selectorTargetSchema = Joi.object({
  description: Joi.string().allow('').default(''),
  strategies: Joi.array().items(selectorStrategySchema).min(1).required(),
}).prefs({ stripUnknown: true });

/** The complete hot-editable selector pack. */
export const selectorPackSchema = Joi.object({
  version: Joi.number().integer().min(1).required(),
  updatedAt: Joi.string().allow('').default(''),
  /** Optional URL overrides, keyed by the names in {@link FB_URLS}. */
  navigation: Joi.object().pattern(Joi.string(), Joi.string().uri()).default({}),
  /** Substrings that identify a Facebook security checkpoint. */
  checkpointSignals: Joi.object({
    urlFragments: Joi.array().items(Joi.string()).default([]),
    textFragments: Joi.array().items(Joi.string()).default([]),
  }).default({ urlFragments: [], textFragments: [] }),
  targets: Joi.object().pattern(Joi.string(), selectorTargetSchema).required(),
}).prefs({ abortEarly: false, stripUnknown: true });

/** IPC payload: start a run. */
export const startRunSchema = Joi.object({
  filter: filterSchema.required(),
  dryRun: Joi.boolean().default(false),
  resumeRunId: Joi.number().integer().allow(null).default(null),
}).prefs({ abortEarly: false, stripUnknown: true });

/** IPC payload: paginated query against stored posts. */
export const postQuerySchema = Joi.object({
  runId: Joi.number().integer().allow(null).default(null),
  status: Joi.array().items(Joi.string()).default([]),
  types: Joi.array().items(Joi.string().valid(...ALL_POST_TYPES)).default([]),
  search: Joi.string().allow('').max(200).default(''),
  limit: Joi.number().integer().min(1).max(1000).default(100),
  offset: Joi.number().integer().min(0).default(0),
  orderBy: Joi.string().valid('posted_at', 'discovered_at', 'deleted_at').default('posted_at'),
  orderDir: Joi.string().valid('asc', 'desc').default('desc'),
}).prefs({ abortEarly: false, stripUnknown: true });

/** IPC payload: export request. */
export const exportSchema = Joi.object({
  kind: Joi.string().valid('deleted', 'discovered', 'failed', 'logs', 'all').required(),
  runId: Joi.number().integer().allow(null).default(null),
  destination: Joi.string().allow('').default(''),
}).prefs({ abortEarly: false, stripUnknown: true });

/** IPC payload: log query. */
export const logQuerySchema = Joi.object({
  runId: Joi.number().integer().allow(null).default(null),
  level: Joi.string().valid('debug', 'info', 'warn', 'error').allow('').default(''),
  search: Joi.string().allow('').max(200).default(''),
  limit: Joi.number().integer().min(1).max(2000).default(300),
  offset: Joi.number().integer().min(0).default(0),
}).prefs({ abortEarly: false, stripUnknown: true });

/**
 * Validate a value, returning the normalised result or throwing.
 *
 * @template T
 * @param {import('joi').Schema} schema
 * @param {unknown} value
 * @param {string} [label] Included in the error message for context.
 * @returns {T} The validated value with defaults applied.
 * @throws {ValidationError} When validation fails.
 */
export function validate(schema, value, label = 'value') {
  const { error, value: normalised } = schema.validate(value ?? {});
  if (error) {
    throw new ValidationError(`Invalid ${label}: ${error.message}`, {
      label,
      details: error.details?.map((d) => ({ path: d.path.join('.'), message: d.message })) ?? [],
    });
  }
  return normalised;
}

/**
 * Validate without throwing.
 *
 * @template T
 * @param {import('joi').Schema} schema
 * @param {unknown} value
 * @returns {{ok: true, value: T} | {ok: false, error: string, details: Array<{path: string, message: string}>}}
 */
export function tryValidate(schema, value) {
  const { error, value: normalised } = schema.validate(value ?? {});
  if (error) {
    return {
      ok: false,
      error: error.message,
      details: error.details?.map((d) => ({ path: d.path.join('.'), message: d.message })) ?? [],
    };
  }
  return { ok: true, value: normalised };
}
