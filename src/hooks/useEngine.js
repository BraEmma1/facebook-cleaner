/**
 * @file The renderer's single source of engine state.
 *
 * ## Why one hook rather than per-component fetching
 *
 * The engine pushes progress every 800ms while a run is active. If each card
 * subscribed independently, a single tick would trigger a dozen uncoordinated
 * re-renders. One hook owns the subscription, and components read slices of the
 * state it returns.
 *
 * Log entries are capped at a bounded ring rather than accumulated: a
 * 10,000-post run emits tens of thousands of entries, and an unbounded array in
 * React state is a guaranteed memory leak over a multi-hour run. The full
 * history stays queryable from SQLite.
 *
 * @module src/hooks/useEngine
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';

/** Maximum log entries retained in memory for the live tail. */
const LOG_BUFFER = 400;

/** Maximum recently-deleted posts retained for the activity feed. */
const ACTIVITY_BUFFER = 60;

/**
 * @typedef {object} EngineState
 * @property {string} state Current run state.
 * @property {number|null} runId
 * @property {Record<string, any>} progress
 * @property {Record<string, any>} session
 * @property {Record<string, any>} settings
 * @property {Array<Record<string, any>>} logs
 * @property {Array<Record<string, any>>} activity
 * @property {Record<string, any>|null} checkpoint
 * @property {string|null} error
 * @property {boolean} ready
 */

/**
 * Subscribe to engine state and expose commands.
 *
 * @returns {EngineState & {
 *   startRun: (filter: Record<string, any>, dryRun?: boolean) => Promise<any>,
 *   confirmDelete: () => Promise<any>,
 *   pause: () => Promise<any>,
 *   resume: () => Promise<any>,
 *   stop: () => Promise<any>,
 *   reset: () => Promise<any>,
 *   login: () => Promise<any>,
 *   logout: () => Promise<any>,
 *   updateSettings: (patch: Record<string, any>) => Promise<any>,
 *   refresh: () => Promise<void>,
 *   dismissError: () => void,
 *   clearLogs: () => void,
 * }}
 */
export function useEngine() {
  const [state, setState] = useState('idle');
  const [runId, setRunId] = useState(/** @type {number|null} */ (null));
  const [progress, setProgress] = useState({
    discovered: 0, matched: 0, deleted: 0, skipped: 0, failed: 0,
    remaining: 0, percent: 0, elapsedMs: 0, etaMs: null, ratePerMinute: 0,
  });
  const [session, setSession] = useState({ authenticated: false, displayName: null, hasSavedSession: false });
  const [settings, setSettings] = useState(/** @type {Record<string, any>} */ ({}));
  const [logs, setLogs] = useState(/** @type {Array<Record<string, any>>} */ ([]));
  const [activity, setActivity] = useState(/** @type {Array<Record<string, any>>} */ ([]));
  const [checkpoint, setCheckpoint] = useState(/** @type {Record<string, any>|null} */ (null));
  const [error, setError] = useState(/** @type {string|null} */ (null));
  const [ready, setReady] = useState(false);

  // Monotonic key for log rows: timestamps collide when several entries land in
  // the same millisecond, which React renders as duplicate-key warnings.
  const logSeq = useRef(0);

  /**
   * Reload everything from the main process.
   *
   * @returns {Promise<void>}
   */
  const refresh = useCallback(async () => {
    try {
      const [nextSettings, nextSession, nextProgress] = await Promise.all([
        api.settings.get(),
        api.session.status(),
        api.runs.progress(),
      ]);
      setSettings(nextSettings);
      setSession(nextSession);
      setProgress(nextProgress);
      setState(nextProgress.state ?? 'idle');
      setRunId(nextProgress.runId ?? null);
      setReady(true);
    } catch (err) {
      setError(errorMessage(err));
      setReady(true);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  useEffect(() => {
    const unsubscribe = api.onEvent(({ type, payload, at }) => {
      switch (type) {
        case 'run:progress':
          setProgress(payload);
          if (payload?.state) setState(payload.state);
          if (payload?.runId !== undefined) setRunId(payload.runId);
          break;

        case 'run:state-changed':
          setState(payload.to);
          setRunId(payload.runId ?? null);
          // Leaving a checkpoint state means the operator has moved on.
          if (payload.to !== 'checkpoint') setCheckpoint(null);
          break;

        case 'run:completed':
          setState(payload.state ?? 'completed');
          break;

        case 'run:failed':
          setError(payload?.message ?? 'The run failed');
          break;

        case 'session:changed':
          setSession((prev) => ({ ...prev, ...payload }));
          break;

        case 'settings:changed':
          setSettings(payload.settings);
          break;

        case 'checkpoint:detected':
          setCheckpoint(payload);
          break;

        case 'post:deleted':
          setActivity((prev) => [{ ...payload, at, kind: 'deleted' }, ...prev].slice(0, ACTIVITY_BUFFER));
          break;

        case 'post:failed':
          setActivity((prev) => [{ ...payload, at, kind: 'failed' }, ...prev].slice(0, ACTIVITY_BUFFER));
          break;

        case 'log:entry': {
          logSeq.current += 1;
          const entry = { ...payload, key: logSeq.current };
          setLogs((prev) => {
            const next = [entry, ...prev];
            return next.length > LOG_BUFFER ? next.slice(0, LOG_BUFFER) : next;
          });
          break;
        }

        default:
          break;
      }
    });

    return unsubscribe;
  }, []);

  /**
   * Wrap a bridge command so failures surface in the banner rather than as an
   * unhandled rejection.
   *
   * @template T
   * @param {() => Promise<T>} fn
   * @returns {Promise<T|null>}
   */
  const guard = useCallback(async (fn) => {
    try {
      setError(null);
      return await fn();
    } catch (err) {
      setError(errorMessage(err));
      return null;
    }
  }, []);

  const commands = useMemo(
    () => ({
      /**
       * @param {Record<string, any>} filter
       * @param {boolean} [dryRun]
       */
      startRun: (filter, dryRun = false) => guard(() => api.runs.start({ filter, dryRun })),
      confirmDelete: () => guard(() => api.runs.confirm()),
      pause: () => guard(() => api.runs.pause()),
      resume: () => guard(() => api.runs.resume()),
      stop: () => guard(() => api.runs.stop()),
      reset: () => guard(async () => {
        const result = await api.runs.reset();
        setActivity([]);
        setProgress((p) => ({ ...p, discovered: 0, matched: 0, deleted: 0, failed: 0, skipped: 0, percent: 0 }));
        return result;
      }),
      login: () => guard(async () => {
        const info = await api.session.login();
        setSession((prev) => ({ ...prev, ...info }));
        return info;
      }),
      logout: () => guard(async () => {
        const info = await api.session.logout();
        setSession((prev) => ({ ...prev, ...info }));
        return info;
      }),
      /** @param {Record<string, any>} patch */
      updateSettings: (patch) => guard(async () => {
        const next = await api.settings.update(patch);
        setSettings(next);
        return next;
      }),
    }),
    [guard],
  );

  const dismissError = useCallback(() => setError(null), []);
  const clearLogs = useCallback(() => setLogs([]), []);

  return {
    state, runId, progress, session, settings, logs, activity, checkpoint, error, ready,
    ...commands,
    refresh,
    dismissError,
    clearLogs,
  };
}
