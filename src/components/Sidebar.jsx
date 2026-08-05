/**
 * @file Application navigation rail.
 *
 * @module src/components/Sidebar
 */

import React from 'react';
import { StatusPill } from './StatusPill.jsx';

/** Navigation entries in display order. */
const NAV = [
  { id: 'dashboard', label: 'Dashboard', icon: '◈' },
  { id: 'filters', label: 'Filters', icon: '⛃' },
  { id: 'preview', label: 'Preview', icon: '☰' },
  { id: 'logs', label: 'Logs', icon: '⌗' },
  { id: 'settings', label: 'Settings', icon: '⚙' },
];

/**
 * Left navigation rail.
 *
 * @param {object} props
 * @param {string} props.active
 * @param {(id: string) => void} props.onNavigate
 * @param {string} props.state Run state, shown as a pill.
 * @param {Record<string, any>} props.session
 * @returns {React.ReactElement}
 */
export function Sidebar({ active, onNavigate, state, session }) {
  return (
    <nav className="flex w-60 flex-col border-r border-hairline bg-surface" aria-label="Main">
      <div className="border-b border-hairline px-5 py-5">
        <div className="flex items-center gap-2.5">
          <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <span aria-hidden="true" className="text-lg leading-none">
              ⌦
            </span>
          </div>
          <div>
            <div className="text-sm font-semibold leading-tight text-ink">FB Cleaner</div>
            <div className="text-[11px] leading-tight text-ink-faint">Bulk post removal</div>
          </div>
        </div>
      </div>

      <ul className="flex-1 space-y-1 p-3">
        {NAV.map((item) => {
          const isActive = active === item.id;
          return (
            <li key={item.id}>
              <button
                type="button"
                onClick={() => onNavigate(item.id)}
                aria-current={isActive ? 'page' : undefined}
                className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-sm transition-colors ${
                  isActive
                    ? 'bg-accent-soft font-medium text-accent'
                    : 'text-ink-muted hover:bg-elevated hover:text-ink'
                }`}
              >
                <span aria-hidden="true" className="w-4 text-center opacity-70">
                  {item.icon}
                </span>
                {item.label}
              </button>
            </li>
          );
        })}
      </ul>

      <div className="space-y-3 border-t border-hairline p-4">
        <StatusPill state={state} size="sm" />
        <div className="text-xs">
          <div className="text-ink-faint">Signed in as</div>
          <div className="truncate font-medium text-ink" title={session.displayName ?? ''}>
            {session.authenticated ? session.displayName || 'Facebook account' : 'Not signed in'}
          </div>
        </div>
      </div>
    </nav>
  );
}
