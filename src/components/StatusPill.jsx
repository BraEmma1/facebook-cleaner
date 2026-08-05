/**
 * @file Run-state indicator.
 *
 * @module src/components/StatusPill
 */

import React from 'react';

/** Presentation for each run state. */
const STATE_STYLE = {
  idle: { label: 'Idle', dot: 'bg-ink-faint', text: 'text-ink-muted', pulse: false },
  launching: { label: 'Launching browser', dot: 'bg-accent', text: 'text-accent', pulse: true },
  authenticating: { label: 'Signing in', dot: 'bg-accent', text: 'text-accent', pulse: true },
  discovering: { label: 'Discovering posts', dot: 'bg-accent', text: 'text-accent', pulse: true },
  preview_ready: { label: 'Preview ready', dot: 'bg-warn', text: 'text-warn', pulse: false },
  deleting: { label: 'Deleting', dot: 'bg-danger', text: 'text-danger', pulse: true },
  paused: { label: 'Paused', dot: 'bg-warn', text: 'text-warn', pulse: false },
  stopping: { label: 'Stopping', dot: 'bg-warn', text: 'text-warn', pulse: true },
  completed: { label: 'Completed', dot: 'bg-ok', text: 'text-ok', pulse: false },
  failed: { label: 'Failed', dot: 'bg-danger', text: 'text-danger', pulse: false },
  checkpoint: { label: 'Verification required', dot: 'bg-danger', text: 'text-danger', pulse: true },
};

/**
 * Coloured pill showing the current run state.
 *
 * @param {object} props
 * @param {string} props.state
 * @param {'sm'|'md'} [props.size]
 * @returns {React.ReactElement}
 */
export function StatusPill({ state, size = 'md' }) {
  const style = STATE_STYLE[state] ?? STATE_STYLE.idle;
  const padding = size === 'sm' ? 'px-2.5 py-1 text-xs' : 'px-3 py-1.5 text-sm';

  return (
    <span
      className={`inline-flex items-center gap-2 rounded-full border border-hairline bg-elevated font-medium ${padding} ${style.text}`}
    >
      <span className="relative flex h-2 w-2">
        {style.pulse ? (
          <span className={`absolute inline-flex h-full w-full animate-pulse-ring rounded-full ${style.dot}`} />
        ) : null}
        <span className={`relative inline-flex h-2 w-2 rounded-full ${style.dot}`} />
      </span>
      {style.label}
    </span>
  );
}
