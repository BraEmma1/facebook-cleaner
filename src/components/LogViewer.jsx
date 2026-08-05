/**
 * @file Live log tail.
 *
 * @module src/components/LogViewer
 */

import React, { useMemo, useState } from 'react';
import { clockTime } from '../lib/format.js';

/** Colour per severity. */
const LEVEL_TONE = {
  debug: 'text-ink-faint',
  info: 'text-ink-muted',
  warn: 'text-warn',
  error: 'text-danger',
};

/** Ordering for level filtering. */
const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * Scrollable, filterable log view.
 *
 * @param {object} props
 * @param {Array<Record<string, any>>} props.entries
 * @param {number} [props.maxHeight] Pixel height of the scroll area.
 * @param {() => void} [props.onClear]
 * @returns {React.ReactElement}
 */
export function LogViewer({ entries, maxHeight = 340, onClear }) {
  const [minLevel, setMinLevel] = useState('info');
  const [search, setSearch] = useState('');

  const filtered = useMemo(() => {
    const threshold = LEVEL_RANK[minLevel] ?? 1;
    const needle = search.trim().toLowerCase();

    return entries.filter((entry) => {
      if ((LEVEL_RANK[entry.level] ?? 1) < threshold) return false;
      if (!needle) return true;
      return (
        String(entry.message ?? '').toLowerCase().includes(needle) ||
        String(entry.scope ?? '').toLowerCase().includes(needle)
      );
    });
  }, [entries, minLevel, search]);

  return (
    <div className="card overflow-hidden">
      <div className="flex flex-wrap items-center gap-2 border-b border-hairline px-4 py-3">
        <span className="text-sm font-medium text-ink">Activity log</span>

        <div className="ml-auto flex items-center gap-2">
          <input
            className="input h-8 w-44 py-1 text-xs"
            placeholder="Filter…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Filter log entries"
          />
          <select
            className="input h-8 w-28 py-1 text-xs"
            value={minLevel}
            onChange={(e) => setMinLevel(e.target.value)}
            aria-label="Minimum log level"
          >
            <option value="debug">Debug+</option>
            <option value="info">Info+</option>
            <option value="warn">Warnings+</option>
            <option value="error">Errors</option>
          </select>
          {onClear ? (
            <button type="button" className="btn-quiet h-8 px-3 py-1 text-xs" onClick={onClear}>
              Clear
            </button>
          ) : null}
        </div>
      </div>

      <div className="overflow-auto font-mono text-xs" style={{ maxHeight }}>
        {filtered.length === 0 ? (
          <div className="px-4 py-10 text-center text-ink-faint">No log entries match.</div>
        ) : (
          filtered.map((entry) => (
            <div
              key={entry.key ?? `${entry.at}-${entry.message}`}
              className="flex gap-3 border-b border-hairline/40 px-4 py-1.5 hover:bg-elevated/50"
            >
              <span className="shrink-0 text-ink-faint">{clockTime(entry.at)}</span>
              <span className={`w-12 shrink-0 uppercase ${LEVEL_TONE[entry.level] ?? 'text-ink-muted'}`}>
                {entry.level}
              </span>
              <span className="w-24 shrink-0 truncate text-ink-faint">{entry.scope}</span>
              <span className="min-w-0 flex-1 break-words text-ink">{entry.message}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
