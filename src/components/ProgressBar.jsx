/**
 * @file Animated progress bar.
 *
 * @module src/components/ProgressBar
 */

import React from 'react';

/**
 * A determinate progress bar with an optional indeterminate shimmer.
 *
 * Discovery has no known total — the number of posts is exactly what it is
 * trying to find out — so it renders as a moving shimmer rather than a bar
 * stuck at 0%, which would read as "nothing is happening".
 *
 * @param {object} props
 * @param {number} props.percent 0-100.
 * @param {boolean} [props.indeterminate]
 * @param {'accent'|'ok'|'danger'} [props.tone]
 * @param {string} [props.label] Accessible label.
 * @returns {React.ReactElement}
 */
export function ProgressBar({ percent, indeterminate = false, tone = 'accent', label = 'Progress' }) {
  const clamped = Math.max(0, Math.min(100, Number(percent) || 0));

  const fill = {
    accent: 'bg-accent',
    ok: 'bg-ok',
    danger: 'bg-danger',
  }[tone];

  if (indeterminate) {
    return (
      <div
        className="h-2 w-full overflow-hidden rounded-full bg-hairline"
        role="progressbar"
        aria-label={label}
        aria-busy="true"
      >
        <div
          className="h-full w-1/3 animate-shimmer rounded-full"
          style={{
            background: 'linear-gradient(90deg, transparent, rgb(34 211 238 / 0.9), transparent)',
            backgroundSize: '480px 100%',
          }}
        />
      </div>
    );
  }

  return (
    <div
      className="h-2 w-full overflow-hidden rounded-full bg-hairline"
      role="progressbar"
      aria-label={label}
      aria-valuenow={Math.round(clamped)}
      aria-valuemin={0}
      aria-valuemax={100}
    >
      <div
        className={`h-full rounded-full transition-[width] duration-500 ease-out ${fill}`}
        style={{ width: `${clamped}%` }}
      />
    </div>
  );
}
