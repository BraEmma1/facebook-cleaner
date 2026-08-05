/**
 * @file Dashboard: live status, metrics and run controls.
 *
 * @module src/pages/Dashboard
 */

import React, { useMemo, useState } from 'react';
import { StatCard } from '../components/StatCard.jsx';
import { ProgressBar } from '../components/ProgressBar.jsx';
import { StatusPill } from '../components/StatusPill.jsx';
import { ConfirmDialog } from '../components/ConfirmDialog.jsx';
import { LogViewer } from '../components/LogViewer.jsx';
import { count, duration, dateTime, truncate } from '../lib/format.js';

/** States in which discovery/deletion work is actively running. */
const ACTIVE_STATES = ['launching', 'authenticating', 'discovering', 'deleting', 'stopping'];

/**
 * Main status screen.
 *
 * @param {object} props
 * @param {ReturnType<typeof import('../hooks/useEngine.js').useEngine>} props.engine
 * @param {Record<string, any>} props.filter Current filter, used to start a run.
 * @param {() => void} props.onEditFilters
 * @returns {React.ReactElement}
 */
export function Dashboard({ engine, filter, onEditFilters }) {
  const {
    state, progress, session, logs, activity, checkpoint,
    startRun, confirmDelete, pause, resume, stop, reset, login, clearLogs,
  } = engine;

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [stopOpen, setStopOpen] = useState(false);

  const isActive = ACTIVE_STATES.includes(state);
  const isPaused = state === 'paused';
  const isDiscovering = state === 'discovering' || state === 'launching' || state === 'authenticating';
  const canStart = ['idle', 'completed', 'failed', 'checkpoint'].includes(state);

  const eta = useMemo(() => {
    if (progress.etaMs === null || progress.etaMs === undefined) return 'Calculating…';
    return duration(progress.etaMs);
  }, [progress.etaMs]);

  return (
    <div className="space-y-5">
      {checkpoint ? (
        <div className="card border-danger/40 bg-danger-soft p-4">
          <div className="flex items-start gap-3">
            <span aria-hidden="true" className="text-lg text-danger">⚠</span>
            <div className="min-w-0">
              <h3 className="text-sm font-semibold text-danger">Facebook is asking for verification</h3>
              <p className="mt-1 text-sm text-ink-muted">
                Automation has stopped. Switch to the browser window that FB Cleaner opened, complete the{' '}
                {checkpoint.kind === 'captcha' ? 'CAPTCHA' : 'verification step'} yourself, then start a new run.
                Continuing automatically would risk a temporary block on your account.
              </p>
            </div>
          </div>
        </div>
      ) : null}

      {!session.authenticated ? (
        <div className="card flex flex-wrap items-center justify-between gap-3 border-accent/30 bg-accent-soft p-4">
          <div>
            <h3 className="text-sm font-semibold text-ink">Not signed in to Facebook</h3>
            <p className="mt-0.5 text-sm text-ink-muted">
              FB Cleaner opens a real browser window. Log in there yourself — your password is never seen,
              typed, or stored by this application.
            </p>
          </div>
          <button type="button" className="btn-primary" onClick={login}>
            Open Facebook login
          </button>
        </div>
      ) : null}

      <section className="card-pad">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <StatusPill state={state} />
            {progress.runId ? (
              <span className="text-xs text-ink-faint">Run #{progress.runId}</span>
            ) : null}
          </div>

          <div className="flex flex-wrap gap-2">
            {canStart ? (
              <>
                <button type="button" className="btn-ghost" onClick={() => startRun(filter, true)}>
                  Dry run
                </button>
                <button type="button" className="btn-primary" onClick={() => startRun(filter, false)}>
                  Start
                </button>
              </>
            ) : null}

            {state === 'preview_ready' ? (
              <>
                <button type="button" className="btn-ghost" onClick={onEditFilters}>
                  Adjust filters
                </button>
                <button type="button" className="btn-danger" onClick={() => setConfirmOpen(true)}>
                  Delete {count(progress.matched)} posts
                </button>
              </>
            ) : null}

            {isActive && !isPaused ? (
              <button type="button" className="btn-ghost" onClick={pause} disabled={state !== 'deleting' && state !== 'discovering'}>
                Pause
              </button>
            ) : null}

            {isPaused ? (
              <button type="button" className="btn-primary" onClick={resume}>
                Resume
              </button>
            ) : null}

            {isActive || isPaused ? (
              <button type="button" className="btn-danger" onClick={() => setStopOpen(true)}>
                Emergency stop
              </button>
            ) : null}

            {['completed', 'failed', 'checkpoint'].includes(state) ? (
              <button type="button" className="btn-quiet" onClick={reset}>
                Reset
              </button>
            ) : null}
          </div>
        </div>

        <div className="mt-5 space-y-2">
          <ProgressBar
            percent={progress.percent}
            indeterminate={isDiscovering}
            tone={state === 'deleting' ? 'danger' : state === 'completed' ? 'ok' : 'accent'}
            label="Deletion progress"
          />
          <div className="flex flex-wrap justify-between gap-3 text-xs text-ink-muted">
            <span>
              {isDiscovering
                ? `Discovering — ${count(progress.discovered)} posts found so far`
                : `${progress.percent.toFixed(1)}% complete`}
            </span>
            <span>
              Elapsed {duration(progress.elapsedMs)}
              {progress.ratePerMinute > 0 ? ` · ${progress.ratePerMinute.toFixed(1)}/min` : ''}
            </span>
          </div>
        </div>
      </section>

      <section className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <StatCard label="Discovered" value={count(progress.discovered)} hint="Posts seen in the activity log" />
        <StatCard label="Deleted" value={count(progress.deleted)} tone="ok" hint="Confirmed removed" />
        <StatCard
          label="Remaining"
          value={count(progress.remaining)}
          tone="accent"
          hint={progress.failed > 0 ? `${count(progress.failed)} failed` : 'In the delete queue'}
        />
        <StatCard
          label="Time remaining"
          value={eta}
          tone="warn"
          hint={progress.finishesAt ? `Finishes ~${dateTime(progress.finishesAt)}` : 'Needs a few samples'}
        />
      </section>

      <section className="grid gap-4 lg:grid-cols-2">
        <div className="card overflow-hidden">
          <div className="border-b border-hairline px-4 py-3 text-sm font-medium text-ink">Recent activity</div>
          <div className="max-h-64 overflow-auto">
            {activity.length === 0 ? (
              <div className="px-4 py-10 text-center text-sm text-ink-faint">
                Deleted posts will appear here as the run progresses.
              </div>
            ) : (
              activity.map((item, index) => (
                <div
                  key={`${item.at}-${item.postId ?? index}`}
                  className="flex items-start gap-3 border-b border-hairline/40 px-4 py-2.5 text-sm"
                >
                  <span
                    aria-hidden="true"
                    className={item.kind === 'deleted' ? 'text-ok' : 'text-danger'}
                  >
                    {item.kind === 'deleted' ? '✓' : '✕'}
                  </span>
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-ink">
                      {truncate(item.snippet, 70) || (item.batch ? `Batch of ${item.batch} posts` : '(no text)')}
                    </div>
                    {item.message ? (
                      <div className="truncate text-xs text-danger">{truncate(item.message, 80)}</div>
                    ) : null}
                  </div>
                  <span className="shrink-0 font-mono text-xs text-ink-faint">{dateTime(item.postedAt)}</span>
                </div>
              ))
            )}
          </div>
        </div>

        <LogViewer entries={logs} maxHeight={256} onClear={clearLogs} />
      </section>

      <ConfirmDialog
        open={confirmOpen}
        destructive
        title="Permanently delete these posts?"
        confirmLabel="Delete posts"
        requireTypedCount={progress.matched > 25 ? progress.matched : 0}
        onCancel={() => setConfirmOpen(false)}
        onConfirm={() => {
          setConfirmOpen(false);
          void confirmDelete();
        }}
      >
        <p>
          <strong className="text-ink">{count(progress.matched)} posts</strong> matched your filter and will be
          deleted from your Facebook account.
        </p>
        <p>
          Facebook moves deleted posts to your Recycle Bin, where they remain for about 30 days before being
          removed for good. After that they cannot be recovered by you or by this application.
        </p>
        <p className="text-warn">
          Review the Preview tab first if you have not already. This is the last confirmation.
        </p>
      </ConfirmDialog>

      <ConfirmDialog
        open={stopOpen}
        destructive
        title="Stop the run now?"
        confirmLabel="Stop immediately"
        cancelLabel="Keep running"
        onCancel={() => setStopOpen(false)}
        onConfirm={() => {
          setStopOpen(false);
          void stop();
        }}
      >
        <p>
          The current post finishes processing, then the browser closes. Posts already deleted stay deleted —
          stopping cannot undo them.
        </p>
        <p>You can resume from where you left off on the next run.</p>
      </ConfirmDialog>
    </div>
  );
}
