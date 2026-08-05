/**
 * @file Application shell and routing.
 *
 * Routing is a `useState` switch rather than a router library: there are five
 * screens, no URLs, no deep links, and no history to manage in a desktop
 * window. A router would add a dependency and a navigation model that nothing
 * here needs.
 *
 * @module src/App
 */

import React, { useCallback, useEffect, useState } from 'react';
import { Sidebar } from './components/Sidebar.jsx';
import { Dashboard } from './pages/Dashboard.jsx';
import { Filters } from './pages/Filters.jsx';
import { Preview } from './pages/Preview.jsx';
import { Logs } from './pages/Logs.jsx';
import { Settings } from './pages/Settings.jsx';
import { useEngine } from './hooks/useEngine.js';
import { isDesktop } from './lib/api.js';

/** Starting filter: no constraints, so a dry run shows the full picture. */
const INITIAL_FILTER = {
  dateFrom: null,
  dateTo: null,
  years: [],
  months: [],
  keyword: '',
  keywordMode: 'contains',
  caseSensitive: false,
  containsText: null,
  types: [],
  excludeTypes: [],
  limit: 0,
};

/** Run states in which starting a new run is not allowed. */
const BUSY_STATES = ['launching', 'authenticating', 'discovering', 'deleting', 'paused', 'stopping', 'preview_ready'];

/**
 * Root component.
 *
 * @returns {React.ReactElement}
 */
export default function App() {
  const engine = useEngine();
  const [page, setPage] = useState('dashboard');
  const [filter, setFilter] = useState(INITIAL_FILTER);

  const { state, runId, session, settings, error, ready, dismissError, startRun, confirmDelete, logout, updateSettings } = engine;

  // Follow the run: land on Preview the moment a preview is ready, so the
  // operator reviews before confirming rather than confirming from a summary.
  useEffect(() => {
    if (state === 'preview_ready') setPage('preview');
  }, [state]);

  const handleRun = useCallback(
    (dryRun) => {
      setPage('dashboard');
      void startRun(filter, dryRun);
    },
    [filter, startRun],
  );

  if (!isDesktop) {
    return (
      <div className="flex h-full items-center justify-center p-8">
        <div className="card-pad max-w-md text-center">
          <h1 className="text-lg font-semibold text-ink">Desktop bridge unavailable</h1>
          <p className="mt-2 text-sm text-ink-muted">
            This interface is running in a plain browser. Start the full application with{' '}
            <code className="rounded bg-elevated px-1.5 py-0.5 font-mono text-xs text-accent">npm run dev</code> so
            the Electron main process is attached.
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="flex h-full overflow-hidden">
      <Sidebar active={page} onNavigate={setPage} state={state} session={session} />

      <main className="flex min-w-0 flex-1 flex-col">
        <header className="flex shrink-0 items-center justify-between border-b border-hairline px-6 py-4">
          <div>
            <h1 className="text-base font-semibold capitalize text-ink">{page}</h1>
            <p className="text-xs text-ink-faint">
              {page === 'dashboard' && 'Live status and run controls'}
              {page === 'filters' && 'Decide exactly which posts are in scope'}
              {page === 'preview' && 'Review before anything is deleted'}
              {page === 'logs' && 'History, diagnostics and exports'}
              {page === 'settings' && 'Pacing, reliability and browser behaviour'}
            </p>
          </div>
        </header>

        {error ? (
          <div className="mx-6 mt-4 flex items-start gap-3 rounded-lg border border-danger/40 bg-danger-soft px-4 py-3">
            <span aria-hidden="true" className="text-danger">⚠</span>
            <p className="min-w-0 flex-1 text-sm text-danger">{error}</p>
            <button type="button" className="shrink-0 text-xs text-ink-muted hover:text-ink" onClick={dismissError}>
              Dismiss
            </button>
          </div>
        ) : null}

        <div className="min-h-0 flex-1 overflow-auto p-6">
          {!ready ? (
            <div className="flex h-full items-center justify-center text-sm text-ink-faint">Connecting to engine…</div>
          ) : (
            <>
              {page === 'dashboard' ? (
                <Dashboard engine={engine} filter={filter} onEditFilters={() => setPage('filters')} />
              ) : null}

              {page === 'filters' ? (
                <Filters
                  filter={filter}
                  onChange={setFilter}
                  onRun={handleRun}
                  canRun={!BUSY_STATES.includes(state)}
                />
              ) : null}

              {page === 'preview' ? (
                <Preview runId={runId} state={state} onConfirmDelete={() => void confirmDelete()} />
              ) : null}

              {page === 'logs' ? <Logs runId={runId} /> : null}

              {page === 'settings' ? (
                <Settings settings={settings} onUpdate={updateSettings} session={session} onLogout={logout} />
              ) : null}
            </>
          )}
        </div>
      </main>
    </div>
  );
}
