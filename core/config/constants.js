/**
 * @file Application-wide constants.
 *
 * @module core/config/constants
 */

/** Application identity. */
export const APP = Object.freeze({
  NAME: 'FB Cleaner',
  ID: 'com.fbcleaner.app',
  VERSION: '1.0.0',
});

/**
 * Facebook entry points.
 *
 * Facebook rotates surface URLs periodically. These are defaults; the
 * `navigation` block of the selector pack can override any of them at runtime
 * without a rebuild.
 */
export const FB_URLS = Object.freeze({
  BASE: 'https://www.facebook.com',
  LOGIN: 'https://www.facebook.com/login/',
  HOME: 'https://www.facebook.com/',
  PROFILE: 'https://www.facebook.com/me',
  ACTIVITY_LOG: 'https://www.facebook.com/me/allactivity',
  ACTIVITY_LOG_POSTS: 'https://www.facebook.com/me/allactivity?category_key=STATUSUPDATESCLUSTER',
  MANAGE_POSTS: 'https://www.facebook.com/me/allactivity?category_key=STATUSUPDATESCLUSTER&manage_mode=1',
});

/**
 * Post type taxonomy. Values are persisted in SQLite and used as filter keys,
 * so they must stay stable across releases.
 *
 * @readonly
 * @enum {string}
 */
export const PostType = Object.freeze({
  STATUS: 'status',
  PHOTO: 'photo',
  VIDEO: 'video',
  SHARED: 'shared',
  CHECKIN: 'checkin',
  LIFE_EVENT: 'life_event',
  LINK: 'link',
  UNKNOWN: 'unknown',
});

/** Ordered list of every post type, for UI iteration. */
export const ALL_POST_TYPES = Object.freeze(Object.values(PostType));

/** Human-readable post type labels for the UI and CSV exports. */
export const POST_TYPE_LABELS = Object.freeze({
  [PostType.STATUS]: 'Status update',
  [PostType.PHOTO]: 'Photo',
  [PostType.VIDEO]: 'Video',
  [PostType.SHARED]: 'Shared post',
  [PostType.CHECKIN]: 'Check-in',
  [PostType.LIFE_EVENT]: 'Life event',
  [PostType.LINK]: 'Link',
  [PostType.UNKNOWN]: 'Unknown',
});

/**
 * Lifecycle of a discovered post.
 *
 * @readonly
 * @enum {string}
 */
export const PostStatus = Object.freeze({
  DISCOVERED: 'discovered',
  MATCHED: 'matched',
  DELETING: 'deleting',
  DELETED: 'deleted',
  SKIPPED: 'skipped',
  FAILED: 'failed',
});

/**
 * Run lifecycle. The {@link module:core/services/run-controller} enforces the
 * legal transitions between these.
 *
 * @readonly
 * @enum {string}
 */
export const RunState = Object.freeze({
  IDLE: 'idle',
  LAUNCHING: 'launching',
  AUTHENTICATING: 'authenticating',
  DISCOVERING: 'discovering',
  PREVIEW_READY: 'preview_ready',
  DELETING: 'deleting',
  PAUSED: 'paused',
  STOPPING: 'stopping',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CHECKPOINT: 'checkpoint',
});

/** Terminal states — no further transitions are legal from these. */
export const TERMINAL_RUN_STATES = Object.freeze([
  RunState.COMPLETED,
  RunState.FAILED,
  RunState.CHECKPOINT,
]);

/**
 * Deletion strategy.
 *
 * @readonly
 * @enum {string}
 */
export const DeleteMode = Object.freeze({
  /** Open each post's own menu and delete it. Slow; maximally human-shaped. */
  SEQUENTIAL: 'sequential',
  /** Use Facebook's Manage Posts checkbox UI to trash a batch at a time. */
  BULK: 'bulk',
});

/**
 * Humanisation intensity. Higher levels add longer pauses, more scroll
 * overshoot, and more frequent idle breaks.
 *
 * @readonly
 * @enum {string}
 */
export const HumanizationLevel = Object.freeze({
  LOW: 'low',
  MEDIUM: 'medium',
  HIGH: 'high',
  PARANOID: 'paranoid',
});

/**
 * Per-level humanisation tuning. Multipliers scale the operator's configured
 * delay range; probabilities are per-action.
 */
export const HUMANIZATION_PROFILES = Object.freeze({
  [HumanizationLevel.LOW]: {
    delayMultiplier: 0.6,
    readPauseRange: [180, 900],
    idleChance: 0.02,
    idleRange: [1500, 4000],
    scrollSteps: [2, 4],
    overshootChance: 0.1,
    mouseSteps: [4, 8],
    typoChance: 0,
  },
  [HumanizationLevel.MEDIUM]: {
    delayMultiplier: 1,
    readPauseRange: [400, 2200],
    idleChance: 0.06,
    idleRange: [3000, 9000],
    scrollSteps: [3, 7],
    overshootChance: 0.22,
    mouseSteps: [8, 16],
    typoChance: 0.01,
  },
  [HumanizationLevel.HIGH]: {
    delayMultiplier: 1.6,
    readPauseRange: [800, 4200],
    idleChance: 0.12,
    idleRange: [6000, 20000],
    scrollSteps: [4, 10],
    overshootChance: 0.35,
    mouseSteps: [12, 24],
    typoChance: 0.02,
  },
  [HumanizationLevel.PARANOID]: {
    delayMultiplier: 2.6,
    readPauseRange: [1500, 8000],
    idleChance: 0.2,
    idleRange: [12000, 45000],
    scrollSteps: [5, 14],
    overshootChance: 0.45,
    mouseSteps: [18, 36],
    typoChance: 0.03,
  },
});

/**
 * Log severity levels, ordered by increasing importance. The numeric values are
 * compared directly when filtering.
 *
 * @readonly
 * @enum {number}
 */
export const LogLevel = Object.freeze({
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
});

/** Default operator-configurable settings. Validated by `settingsSchema`. */
export const DEFAULT_SETTINGS = Object.freeze({
  headless: false,
  deleteMode: DeleteMode.SEQUENTIAL,
  bulkBatchSize: 50,
  minDelayMs: 1800,
  maxDelayMs: 5200,
  maxRetries: 3,
  retryDelayMs: 2500,
  retryBackoffFactor: 2,
  humanizationLevel: HumanizationLevel.MEDIUM,
  maxPostsPerRun: 0,
  scanScrollLimit: 0,
  screenshotOnFailure: true,
  screenshotOnCheckpoint: true,
  stopOnCheckpoint: true,
  logLevel: 'info',
  logRetentionDays: 30,
  confirmBeforeDelete: true,
  viewportWidth: 1366,
  viewportHeight: 900,
  locale: 'en-US',
  timezone: '',
  proxyUrl: '',
  slowMoMs: 0,
  navigationTimeoutMs: 45000,
  actionTimeoutMs: 15000,
});

/** Timeouts used by the automation layer, in milliseconds. */
export const TIMEOUTS = Object.freeze({
  /** How long each individual selector strategy gets before falling through. */
  SELECTOR_PROBE: 1800,
  /** Deadline for a resolved locator to become actionable. */
  ELEMENT_READY: 8000,
  /** Deadline for a confirmation dialog to appear after clicking Delete. */
  DIALOG_APPEAR: 6000,
  /** Deadline for a deleted row to disappear from the DOM. */
  ROW_VANISH: 12000,
  /** Quiet period that ends an infinite-scroll pass. */
  SCROLL_SETTLE: 2500,
  /** How long to wait for the human to finish logging in, in ms (15 minutes). */
  MANUAL_LOGIN: 900_000,
});

/** Filesystem layout under the Electron `userData` directory. */
export const STORAGE = Object.freeze({
  DB_FILE: 'fbcleaner.db',
  SESSION_DIR: 'session',
  SESSION_FILE: 'storage-state.json',
  SCREENSHOT_DIR: 'screenshots',
  LOG_DIR: 'logs',
  EXPORT_DIR: 'exports',
  SELECTOR_PACK_FILE: 'selector-pack.json',
});
