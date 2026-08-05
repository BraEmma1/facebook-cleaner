/**
 * @file Persisted log history, run history and failure screenshots.
 *
 * @module src/pages/Logs
 */

import React, { useCallback, useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { clockTime, dateTime, duration, count, fileSize, truncate } from '../lib/format.js';

const PAGE_SIZE = 150;

/** Colour per severity. */
const LEVEL_TONE = {
  debug: 'text-ink-faint',
  info: 'text-ink-muted',
  warn: 'text-warn',
  error: 'text-danger',
};

/**
 * Historical logs and diagnostics.
 *
 * @param {object} props
 * @param {number|null} props.runId Current run, used as the default filter.
 * @returns {React.ReactElement}
 */
export function Logs({ runId }) {
  const [tab, setTab] = useState('logs');
  const [level, setLevel] = useState('');
  const [search, setSearch] = useState('');
  const [scope, setScope] = useState(/** @type {number|null} */ (runId));
  const [offset, setOffset] = useState(0);

  const [entries, setEntries] = useState([]);
  const [total, setTotal] = useState(0);
  const [runs, setRuns] = useState([]);
  const [shots, setShots] = useState([]);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (tab === 'logs') {
        const page = await api.logs.query({ runId: scope, level, search, limit: PAGE_SIZE, offset });
        setEntries(page.rows);
        setTotal(page.total);
      } else if (tab === 'runs') {
        setRuns(await api.runs.history(50));
      } else {
        setShots(await api.files.screenshots(120));
      }
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [tab, scope, level, search, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  /**
   * Export logs to a CSV chosen by the operator.
   *
   * @returns {Promise<void>}
   */
  const handleExport = async () => {
    setNotice('');
    try {
      const chosen = await api.exports.choosePath('fbcleaner-logs.csv');
      if (chosen.canceled) return;
      const result = await api.exports.run({ kind: 'logs', runId: scope, destination: chosen.path });
      setNotice(`Exported ${count(result.rows)} log entries to ${result.path}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  /** @returns {Promise<void>} */
  const handlePrune = async () => {
    setNotice('');
    try {
      const result = await api.logs.prune();
      setNotice(`Removed ${count(result.events)} log entries and ${count(result.screenshots)} screenshots.`);
      await load();
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  return (
    <div className="space-y-5">
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex gap-1 rounded-lg border border-hairline bg-elevated p-1">
          {[
            { id: 'logs', label: 'Log entries' },
            { id: 'runs', label: 'Run history' },
            { id: 'screenshots', label: 'Screenshots' },
          ].map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => {
                setTab(option.id);
                setOffset(0);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                tab === option.id ? 'bg-accent text-canvas' : 'text-ink-muted hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>

        {tab === 'logs' ? (
          <>
            <select
              className="input h-9 w-32"
              value={level}
              onChange={(e) => {
                setLevel(e.target.value);
                setOffset(0);
              }}
              aria-label="Minimum log level"
            >
              <option value="">All levels</option>
              <option value="debug">Debug+</option>
              <option value="info">Info+</option>
              <option value="warn">Warnings+</option>
              <option value="error">Errors</option>
            </select>

            <select
              className="input h-9 w-36"
              value={scope === null ? '' : String(scope)}
              onChange={(e) => {
                setScope(e.target.value === '' ? null : Number(e.target.value));
                setOffset(0);
              }}
              aria-label="Run scope"
            >
              <option value="">All runs</option>
              {runId !== null ? <option value={String(runId)}>Current run #{runId}</option> : null}
            </select>

            <input
              className="input h-9 w-56"
              placeholder="Search messages…"
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setOffset(0);
              }}
              aria-label="Search log messages"
            />
          </>
        ) : null}

        <div className="ml-auto flex gap-2">
          <button type="button" className="btn-quiet" onClick={handleExport}>
            Export logs
          </button>
          <button type="button" className="btn-quiet" onClick={handlePrune}>
            Prune old data
          </button>
        </div>
      </div>

      {error ? (
        <div className="card border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger">{error}</div>
      ) : null}
      {notice ? (
        <div className="card border-ok/40 bg-ok-soft px-4 py-3 text-sm text-ok">{notice}</div>
      ) : null}

      {tab === 'logs' ? (
        <div className="card overflow-hidden">
          <div className="max-h-[58vh] overflow-auto font-mono text-xs">
            {loading ? (
              <div className="px-4 py-10 text-center text-ink-faint">Loading…</div>
            ) : entries.length === 0 ? (
              <div className="px-4 py-10 text-center text-ink-faint">No log entries match.</div>
            ) : (
              entries.map((entry) => (
                <div key={entry.id} className="border-b border-hairline/40 px-4 py-1.5 hover:bg-elevated/50">
                  <div className="flex gap-3">
                    <span className="shrink-0 text-ink-faint">{dateTime(entry.at)} {clockTime(entry.at).slice(-2)}</span>
                    <span className={`w-12 shrink-0 uppercase ${LEVEL_TONE[entry.level] ?? ''}`}>{entry.level}</span>
                    <span className="w-24 shrink-0 truncate text-ink-faint">{entry.scope}</span>
                    <span className="min-w-0 flex-1 break-words text-ink">{entry.message}</span>
                  </div>
                  {entry.data ? (
                    <pre className="ml-[13.5rem] mt-1 overflow-x-auto text-[11px] text-ink-faint">
                      {JSON.stringify(entry.data)}
                    </pre>
                  ) : null}
                </div>
              ))
            )}
          </div>

          <div className="flex items-center justify-between border-t border-hairline px-4 py-3 text-xs text-ink-muted">
            <span>{count(total)} entries</span>
            <div className="flex gap-2">
              <button
                type="button"
                className="btn-quiet px-3 py-1"
                disabled={offset === 0}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                Previous
              </button>
              <button
                type="button"
                className="btn-quiet px-3 py-1"
                disabled={offset + PAGE_SIZE >= total}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {tab === 'runs' ? (
        <div className="card overflow-hidden">
          <table className="w-full text-left text-sm">
            <thead className="bg-elevated">
              <tr className="border-b border-hairline">
                <th className="table-cell font-medium text-ink-muted">Run</th>
                <th className="table-cell font-medium text-ink-muted">Started</th>
                <th className="table-cell font-medium text-ink-muted">Duration</th>
                <th className="table-cell font-medium text-ink-muted">State</th>
                <th className="table-cell font-medium text-ink-muted">Found</th>
                <th className="table-cell font-medium text-ink-muted">Deleted</th>
                <th className="table-cell font-medium text-ink-muted">Failed</th>
              </tr>
            </thead>
            <tbody>
              {runs.length === 0 ? (
                <tr>
                  <td colSpan={7} className="table-cell py-10 text-center text-ink-faint">
                    No runs recorded yet.
                  </td>
                </tr>
              ) : (
                runs.map((run) => (
                  <tr key={run.id} className="border-b border-hairline/60 hover:bg-elevated/50">
                    <td className="table-cell font-mono text-xs">
                      #{run.id}
                      {run.dryRun ? <span className="ml-2 chip">dry</span> : null}
                    </td>
                    <td className="table-cell text-ink-muted">{dateTime(run.startedAt)}</td>
                    <td className="table-cell font-mono text-xs text-ink-muted">
                      {run.finishedAt ? duration(run.finishedAt - run.startedAt) : '--'}
                    </td>
                    <td className="table-cell">
                      <span className={run.state === 'completed' ? 'text-ok' : run.state === 'failed' ? 'text-danger' : 'text-warn'}>
                        {run.state}
                      </span>
                      {run.errorMessage ? (
                        <div className="text-xs text-danger">{truncate(run.errorMessage, 60)}</div>
                      ) : null}
                    </td>
                    <td className="table-cell font-mono text-xs">{count(run.discoveredCount)}</td>
                    <td className="table-cell font-mono text-xs text-ok">{count(run.deletedCount)}</td>
                    <td className="table-cell font-mono text-xs text-danger">{count(run.failedCount)}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      ) : null}

      {tab === 'screenshots' ? (
        <div className="card-pad">
          {shots.length === 0 ? (
            <p className="py-10 text-center text-sm text-ink-faint">
              No screenshots captured. They are saved automatically when a deletion fails or Facebook shows a
              verification challenge.
            </p>
          ) : (
            <ul className="divide-y divide-hairline/60">
              {shots.map((shot) => (
                <li key={shot.path} className="flex items-center gap-3 py-2.5 text-sm">
                  <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-muted">{shot.name}</span>
                  <span className="shrink-0 text-xs text-ink-faint">{fileSize(shot.size)}</span>
                  <span className="shrink-0 text-xs text-ink-faint">{dateTime(shot.at)}</span>
                  <button
                    type="button"
                    className="btn-quiet px-3 py-1 text-xs"
                    onClick={() => api.files.open(shot.path).catch((err) => setError(errorMessage(err)))}
                  >
                    Open
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}
