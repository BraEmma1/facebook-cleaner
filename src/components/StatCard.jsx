/**
 * @file Metric tile.
 *
 * @module src/components/StatCard
 */

import React from 'react';

/**
 * A single labelled metric.
 *
 * @param {object} props
 * @param {string} props.label
 * @param {string|number} props.value
 * @param {string} [props.hint] Secondary line below the value.
 * @param {'default'|'accent'|'ok'|'danger'|'warn'} [props.tone]
 * @param {React.ReactNode} [props.icon]
 * @returns {React.ReactElement}
 */
export function StatCard({ label, value, hint, tone = 'default', icon }) {
  const toneClass = {
    default: 'text-ink',
    accent: 'text-accent',
    ok: 'text-ok',
    danger: 'text-danger',
    warn: 'text-warn',
  }[tone];

  return (
    <div className="card-pad animate-fade-up">
      <div className="flex items-start justify-between gap-2">
        <span className="label mb-0">{label}</span>
        {icon ? <span className="text-ink-faint">{icon}</span> : null}
      </div>
      <div className={`mt-2 font-mono text-2xl font-semibold tabular-nums ${toneClass}`}>{value}</div>
      {hint ? <div className="mt-1 text-xs text-ink-faint">{hint}</div> : null}
    </div>
  );
}
