/**
 * @file Filter builder.
 *
 * @module src/pages/Filters
 */

import React, { useMemo } from 'react';
import { count } from '../lib/format.js';

/** Selectable post types with their labels. */
const TYPES = [
  { id: 'status', label: 'Status updates' },
  { id: 'photo', label: 'Photos' },
  { id: 'video', label: 'Videos' },
  { id: 'shared', label: 'Shared posts' },
  { id: 'checkin', label: 'Check-ins' },
  { id: 'life_event', label: 'Life events' },
  { id: 'link', label: 'Links' },
  { id: 'unknown', label: 'Unclassified' },
];

/** Month labels, 1-indexed by position. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * Filter configuration screen.
 *
 * @param {object} props
 * @param {Record<string, any>} props.filter
 * @param {(next: Record<string, any>) => void} props.onChange
 * @param {(dryRun: boolean) => void} props.onRun
 * @param {boolean} props.canRun
 * @returns {React.ReactElement}
 */
export function Filters({ filter, onChange, onRun, canRun }) {
  const years = useMemo(() => {
    const now = new Date().getFullYear();
    // Facebook launched publicly in 2004; nothing predates that.
    return Array.from({ length: now - 2003 }, (_, i) => now - i);
  }, []);

  /**
   * Merge a partial change into the filter.
   *
   * @param {Record<string, any>} patch
   * @returns {void}
   */
  const set = (patch) => onChange({ ...filter, ...patch });

  /**
   * Toggle membership of a value in one of the array-valued fields.
   *
   * @param {string} key
   * @param {string|number} value
   * @returns {void}
   */
  const toggleIn = (key, value) => {
    const current = filter[key] ?? [];
    const next = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
    set({ [key]: next });
  };

  /**
   * Convert a date input value to epoch milliseconds.
   *
   * @param {string} value `YYYY-MM-DD`.
   * @param {boolean} endOfDay
   * @returns {number|null}
   */
  const toEpoch = (value, endOfDay) => {
    if (!value) return null;
    const [y, m, d] = value.split('-').map(Number);
    if (!y || !m || !d) return null;
    return endOfDay
      ? new Date(y, m - 1, d, 23, 59, 59, 999).getTime()
      : new Date(y, m - 1, d, 0, 0, 0, 0).getTime();
  };

  /**
   * Convert epoch milliseconds to a date input value.
   *
   * @param {number|null} value
   * @returns {string}
   */
  const toInputDate = (value) => {
    if (!value) return '';
    const d = new Date(value);
    const pad = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const activeCount =
    (filter.dateFrom || filter.dateTo ? 1 : 0) +
    (filter.years?.length ? 1 : 0) +
    (filter.months?.length ? 1 : 0) +
    (filter.keyword ? 1 : 0) +
    (filter.types?.length ? 1 : 0) +
    (filter.excludeTypes?.length ? 1 : 0) +
    (filter.containsText !== null ? 1 : 0) +
    (filter.limit ? 1 : 0);

  return (
    <div className="space-y-5">
      <div className="card-pad">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink">Choose what to delete</h2>
            <p className="mt-1 text-sm text-ink-muted">
              All criteria combine with AND. Leaving a section untouched means it places no restriction.
            </p>
          </div>
          <div className="flex items-center gap-2">
            <span className="chip">{activeCount === 0 ? 'No filters — matches everything' : `${activeCount} active`}</span>
            <button
              type="button"
              className="btn-quiet"
              onClick={() =>
                onChange({
                  dateFrom: null, dateTo: null, years: [], months: [],
                  keyword: '', keywordMode: 'contains', caseSensitive: false,
                  containsText: null, types: [], excludeTypes: [], limit: 0,
                })
              }
            >
              Clear all
            </button>
          </div>
        </div>

        {activeCount === 0 ? (
          <div className="mt-4 rounded-lg border border-warn/40 bg-warn-soft px-4 py-3 text-sm text-warn">
            With no filters set, every post found in your activity log will be matched. Run a dry run first.
          </div>
        ) : null}
      </div>

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Date range</h3>
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="date-from">From</label>
              <input
                id="date-from"
                type="date"
                className="input"
                value={toInputDate(filter.dateFrom)}
                onChange={(e) => set({ dateFrom: toEpoch(e.target.value, false) })}
              />
            </div>
            <div>
              <label className="label" htmlFor="date-to">To</label>
              <input
                id="date-to"
                type="date"
                className="input"
                value={toInputDate(filter.dateTo)}
                onChange={(e) => set({ dateTo: toEpoch(e.target.value, true) })}
              />
            </div>
          </div>

          <h4 className="label mt-5">Specific years</h4>
          <div className="flex max-h-32 flex-wrap gap-1.5 overflow-auto">
            {years.map((year) => (
              <button
                key={year}
                type="button"
                onClick={() => toggleIn('years', year)}
                className={`chip transition-colors ${filter.years?.includes(year) ? 'chip-active' : 'hover:border-ink-faint'}`}
              >
                {year}
              </button>
            ))}
          </div>

          <h4 className="label mt-5">Specific months</h4>
          <div className="flex flex-wrap gap-1.5">
            {MONTHS.map((label, index) => (
              <button
                key={label}
                type="button"
                onClick={() => toggleIn('months', index + 1)}
                className={`chip transition-colors ${filter.months?.includes(index + 1) ? 'chip-active' : 'hover:border-ink-faint'}`}
              >
                {label}
              </button>
            ))}
          </div>
        </section>

        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Text</h3>

          <label className="label" htmlFor="keyword">Keyword</label>
          <input
            id="keyword"
            className="input"
            placeholder="e.g. throwback"
            value={filter.keyword ?? ''}
            onChange={(e) => set({ keyword: e.target.value })}
          />

          <div className="mt-3 grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="keyword-mode">Match mode</label>
              <select
                id="keyword-mode"
                className="input"
                value={filter.keywordMode ?? 'contains'}
                onChange={(e) => set({ keywordMode: e.target.value })}
              >
                <option value="contains">Contains</option>
                <option value="exact">Whole word</option>
                <option value="any_word">Any of these words</option>
                <option value="regex">Regular expression</option>
              </select>
            </div>
            <div className="flex items-end pb-2">
              <label className="flex cursor-pointer items-center gap-2 text-sm text-ink-muted">
                <input
                  type="checkbox"
                  className="h-4 w-4 accent-cyan-400"
                  checked={Boolean(filter.caseSensitive)}
                  onChange={(e) => set({ caseSensitive: e.target.checked })}
                />
                Case sensitive
              </label>
            </div>
          </div>

          <h4 className="label mt-5">Body text</h4>
          <div className="flex gap-1.5">
            {[
              { value: null, label: 'Any' },
              { value: true, label: 'Has text' },
              { value: false, label: 'No text' },
            ].map((option) => (
              <button
                key={String(option.value)}
                type="button"
                onClick={() => set({ containsText: option.value })}
                className={`chip transition-colors ${filter.containsText === option.value ? 'chip-active' : 'hover:border-ink-faint'}`}
              >
                {option.label}
              </button>
            ))}
          </div>

          <div className="mt-5">
            <label className="label" htmlFor="limit">Maximum posts to delete (0 = no limit)</label>
            <input
              id="limit"
              type="number"
              min={0}
              className="input font-mono"
              value={filter.limit ?? 0}
              onChange={(e) => set({ limit: Math.max(0, Number(e.target.value) || 0) })}
            />
          </div>
        </section>
      </div>

      <section className="card-pad">
        <h3 className="mb-4 text-sm font-semibold text-ink">Post types</h3>

        <h4 className="label">Include only these types</h4>
        <div className="flex flex-wrap gap-1.5">
          {TYPES.map((type) => (
            <button
              key={type.id}
              type="button"
              onClick={() => toggleIn('types', type.id)}
              className={`chip transition-colors ${filter.types?.includes(type.id) ? 'chip-active' : 'hover:border-ink-faint'}`}
            >
              {type.label}
            </button>
          ))}
        </div>

        <h4 className="label mt-5">Never delete these types</h4>
        <div className="flex flex-wrap gap-1.5">
          {TYPES.map((type) => (
            <button
              key={type.id}
              type="button"
              onClick={() => toggleIn('excludeTypes', type.id)}
              className={`chip transition-colors ${
                filter.excludeTypes?.includes(type.id) ? 'border-danger/50 bg-danger-soft text-danger' : 'hover:border-ink-faint'
              }`}
            >
              {type.label}
            </button>
          ))}
        </div>
      </section>

      <div className="flex flex-wrap justify-end gap-2">
        <button type="button" className="btn-ghost" disabled={!canRun} onClick={() => onRun(true)}>
          Preview matches (dry run)
        </button>
        <button type="button" className="btn-primary" disabled={!canRun} onClick={() => onRun(false)}>
          Start deletion run
        </button>
      </div>
      {!canRun ? (
        <p className="text-right text-xs text-ink-faint">
          A run is already in progress. Stop or reset it before starting another.
        </p>
      ) : null}
    </div>
  );
}
