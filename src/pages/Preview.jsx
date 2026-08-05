/**
 * @file Preview / dry-run results.
 *
 * @module src/pages/Preview
 */

import React, { useCallback, useEffect, useState } from 'react';
import { PostTable } from '../components/PostTable.jsx';
import { api, errorMessage } from '../lib/api.js';
import { count } from '../lib/format.js';

const PAGE_SIZE = 50;

/** Status groupings offered in the segmented control. */
const VIEWS = [
  { id: 'matched', label: 'Will be deleted', statuses: ['matched', 'deleting'] },
  { id: 'deleted', label: 'Deleted', statuses: ['deleted'] },
  { id: 'skipped', label: 'Skipped', statuses: ['skipped'] },
  { id: 'failed', label: 'Failed', statuses: ['failed'] },
  { id: 'all', label: 'Everything found', statuses: [] },
];

/**
 * Browse the posts a run discovered and how they were classified.
 *
 * @param {object} props
 * @param {number|null} props.runId
 * @param {string} props.state Current run state.
 * @param {() => void} props.onConfirmDelete
 * @returns {React.ReactElement}
 */
export function Preview({ runId, state, onConfirmDelete }) {
  const [view, setView] = useState('matched');
  const [search, setSearch] = useState('');
  const [offset, setOffset] = useState(0);
  const [rows, setRows] = useState([]);
  const [total, setTotal] = useState(0);
  const [summary, setSummary] = useState(/** @type {Record<string, any>|null} */ (null));
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [exportMessage, setExportMessage] = useState('');

  const load = useCallback(async () => {
    if (runId === null) {
      setRows([]);
      setTotal(0);
      setSummary(null);
      return;
    }

    setLoading(true);
    setError('');
    try {
      const statuses = VIEWS.find((v) => v.id === view)?.statuses ?? [];
      const [page, nextSummary] = await Promise.all([
        api.posts.query({
          runId,
          status: statuses,
          search,
          limit: PAGE_SIZE,
          offset,
          orderBy: 'posted_at',
          orderDir: 'desc',
        }),
        api.posts.summary(runId),
      ]);
      setRows(page.rows);
      setTotal(page.total);
      setSummary(nextSummary);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, [runId, view, search, offset]);

  useEffect(() => {
    void load();
  }, [load]);

  // Refresh as the run progresses so counts stay live, but only while it is
  // actually moving — polling a finished run is pure waste.
  useEffect(() => {
    if (!['discovering', 'deleting'].includes(state)) return undefined;
    const timer = setInterval(() => void load(), 2500);
    return () => clearInterval(timer);
  }, [state, load]);

  /**
   * Export the current view to CSV.
   *
   * @param {string} kind
   * @returns {Promise<void>}
   */
  const handleExport = async (kind) => {
    setExportMessage('');
    try {
      const chosen = await api.exports.choosePath(`fbcleaner-${kind}.csv`);
      if (chosen.canceled) return;
      const result = await api.exports.run({ kind, runId, destination: chosen.path });
      setExportMessage(`Exported ${count(result.rows)} rows to ${result.path}`);
    } catch (err) {
      setError(errorMessage(err));
    }
  };

  const byStatus = summary?.byStatus ?? {};
  const matchedTotal = (byStatus.matched ?? 0) + (byStatus.deleting ?? 0);

  return (
    <div className="space-y-5">
      <div className="card-pad">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink">
              {runId === null ? 'No run yet' : `Run #${runId}`}
            </h2>
            <p className="mt-1 text-sm text-ink-muted">
              {runId === null
                ? 'Start a dry run to see exactly which posts would be deleted, without touching anything.'
                : 'Review every post the scan found and how the filter classified it.'}
            </p>
          </div>

          {state === 'preview_ready' ? (
            <button type="button" className="btn-danger" onClick={onConfirmDelete}>
              Delete {count(matchedTotal)} matched posts
            </button>
          ) : null}
        </div>

        {summary ? (
          <div className="mt-4 flex flex-wrap gap-2">
            {Object.entries(byStatus)
              .filter(([, n]) => n > 0)
              .map(([status, n]) => (
                <span key={status} className="chip">
                  {status}: <span className="font-mono text-ink">{count(n)}</span>
                </span>
              ))}
            {(summary.byType ?? []).map((entry) => (
              <span key={entry.type} className="chip">
                {entry.type}: <span className="font-mono text-ink">{count(entry.count)}</span>
              </span>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1 rounded-lg border border-hairline bg-elevated p-1">
          {VIEWS.map((option) => (
            <button
              key={option.id}
              type="button"
              onClick={() => {
                setView(option.id);
                setOffset(0);
              }}
              className={`rounded-md px-3 py-1.5 text-xs font-medium transition-colors ${
                view === option.id ? 'bg-accent text-canvas' : 'text-ink-muted hover:text-ink'
              }`}
            >
              {option.label}
            </button>
          ))}
        </div>

        <input
          className="input h-9 w-56"
          placeholder="Search post text…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setOffset(0);
          }}
          aria-label="Search post text"
        />

        <div className="ml-auto flex gap-2">
          <button type="button" className="btn-quiet" disabled={runId === null} onClick={() => handleExport('deleted')}>
            Export deleted
          </button>
          <button type="button" className="btn-quiet" disabled={runId === null} onClick={() => handleExport('discovered')}>
            Export all
          </button>
        </div>
      </div>

      {error ? (
        <div className="card border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger">{error}</div>
      ) : null}
      {exportMessage ? (
        <div className="card border-ok/40 bg-ok-soft px-4 py-3 text-sm text-ok">{exportMessage}</div>
      ) : null}

      <PostTable
        rows={rows}
        total={total}
        offset={offset}
        limit={PAGE_SIZE}
        loading={loading}
        onOffsetChange={setOffset}
        emptyMessage={
          runId === null ? 'Run a scan to populate this table.' : 'No posts in this category.'
        }
      />
    </div>
  );
}
