/**
 * @file Paginated post table.
 *
 * @module src/components/PostTable
 */

import React from 'react';
import { dateTime, truncate, count as fmtCount } from '../lib/format.js';

/** Display labels for post types. */
const TYPE_LABELS = {
  status: 'Status',
  photo: 'Photo',
  video: 'Video',
  shared: 'Shared',
  checkin: 'Check-in',
  life_event: 'Life event',
  link: 'Link',
  unknown: 'Unknown',
};

/** Badge colouring per status. */
const STATUS_TONE = {
  discovered: 'text-ink-muted border-hairline',
  matched: 'text-accent border-accent/40 bg-accent-soft',
  deleting: 'text-warn border-warn/40 bg-warn-soft',
  deleted: 'text-ok border-ok/40 bg-ok-soft',
  skipped: 'text-ink-faint border-hairline',
  failed: 'text-danger border-danger/40 bg-danger-soft',
};

/**
 * Table of posts with pagination.
 *
 * @param {object} props
 * @param {Array<Record<string, any>>} props.rows
 * @param {number} props.total
 * @param {number} props.offset
 * @param {number} props.limit
 * @param {(offset: number) => void} props.onOffsetChange
 * @param {boolean} [props.loading]
 * @param {string} [props.emptyMessage]
 * @returns {React.ReactElement}
 */
export function PostTable({ rows, total, offset, limit, onOffsetChange, loading = false, emptyMessage = 'No posts to show.' }) {
  const from = total === 0 ? 0 : offset + 1;
  const to = Math.min(offset + limit, total);

  /**
   * Open a post's permalink in the operator's real browser.
   *
   * @param {string} url
   * @returns {void}
   */
  const openPost = (url) => {
    if (!url) return;
    // `window.open` is intercepted by the main process, which routes external
    // URLs to the system browser and denies in-app navigation.
    window.open(url, '_blank', 'noopener');
  };

  return (
    <div className="card overflow-hidden">
      <div className="max-h-[46vh] overflow-auto">
        <table className="w-full border-collapse text-left">
          <thead className="sticky top-0 z-10 bg-elevated/95 backdrop-blur">
            <tr className="border-b border-hairline">
              <th className="table-cell w-40 font-medium text-ink-muted">Date</th>
              <th className="table-cell w-28 font-medium text-ink-muted">Type</th>
              <th className="table-cell font-medium text-ink-muted">Snippet</th>
              <th className="table-cell w-28 font-medium text-ink-muted">Status</th>
              <th className="table-cell w-20 font-medium text-ink-muted">Link</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={5} className="table-cell text-center text-ink-faint">
                  Loading…
                </td>
              </tr>
            ) : rows.length === 0 ? (
              <tr>
                <td colSpan={5} className="table-cell py-10 text-center text-ink-faint">
                  {emptyMessage}
                </td>
              </tr>
            ) : (
              rows.map((post) => (
                <tr key={post.id} className="border-b border-hairline/60 transition-colors hover:bg-elevated/60">
                  <td className="table-cell whitespace-nowrap font-mono text-xs text-ink-muted">
                    {dateTime(post.postedAt)}
                  </td>
                  <td className="table-cell">
                    <span className="chip">{TYPE_LABELS[post.type] ?? post.type}</span>
                  </td>
                  <td className="table-cell text-ink">
                    {truncate(post.snippet || post.rawText, 110) || (
                      <span className="text-ink-faint">(no text)</span>
                    )}
                    {post.errorMessage ? (
                      <div className="mt-1 text-xs text-danger">{truncate(post.errorMessage, 90)}</div>
                    ) : null}
                  </td>
                  <td className="table-cell">
                    <span
                      className={`inline-flex rounded-full border px-2 py-0.5 text-xs font-medium ${
                        STATUS_TONE[post.status] ?? STATUS_TONE.discovered
                      }`}
                    >
                      {post.status}
                    </span>
                  </td>
                  <td className="table-cell">
                    {post.permalink ? (
                      <button
                        type="button"
                        className="text-xs text-accent hover:underline"
                        onClick={() => openPost(post.permalink)}
                      >
                        Open
                      </button>
                    ) : (
                      <span className="text-xs text-ink-faint">--</span>
                    )}
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      <div className="flex items-center justify-between border-t border-hairline px-4 py-3 text-xs text-ink-muted">
        <span>
          {total === 0 ? 'No results' : `Showing ${fmtCount(from)}-${fmtCount(to)} of ${fmtCount(total)}`}
        </span>
        <div className="flex gap-2">
          <button
            type="button"
            className="btn-quiet px-3 py-1"
            disabled={offset === 0}
            onClick={() => onOffsetChange(Math.max(0, offset - limit))}
          >
            Previous
          </button>
          <button
            type="button"
            className="btn-quiet px-3 py-1"
            disabled={offset + limit >= total}
            onClick={() => onOffsetChange(offset + limit)}
          >
            Next
          </button>
        </div>
      </div>
    </div>
  );
}
