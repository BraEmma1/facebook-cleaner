/**
 * @file Destructive-action confirmation modal.
 *
 * ## Friction is the feature
 *
 * This is the last thing standing between the operator and irreversible
 * deletion of their own history. It therefore does more than a yes/no prompt:
 * it restates the exact count, and for large batches requires the number to be
 * typed. That deliberately prevents a reflexive Enter press from destroying
 * thousands of posts.
 *
 * @module src/components/ConfirmDialog
 */

import React, { useEffect, useRef, useState } from 'react';
import { count as fmtCount } from '../lib/format.js';

/**
 * Modal confirmation dialog.
 *
 * @param {object} props
 * @param {boolean} props.open
 * @param {string} props.title
 * @param {React.ReactNode} props.children Body content.
 * @param {string} [props.confirmLabel]
 * @param {string} [props.cancelLabel]
 * @param {number} [props.requireTypedCount] When set, the operator must type
 *   this number before confirming.
 * @param {boolean} [props.destructive]
 * @param {() => void} props.onConfirm
 * @param {() => void} props.onCancel
 * @returns {React.ReactElement|null}
 */
export function ConfirmDialog({
  open,
  title,
  children,
  confirmLabel = 'Confirm',
  cancelLabel = 'Cancel',
  requireTypedCount = 0,
  destructive = false,
  onConfirm,
  onCancel,
}) {
  const [typed, setTyped] = useState('');
  const cancelRef = useRef(/** @type {HTMLButtonElement|null} */ (null));

  useEffect(() => {
    if (open) {
      setTyped('');
      // Focus lands on Cancel, not Confirm: the safe option should be the one
      // a stray Enter press hits.
      cancelRef.current?.focus();
    }
  }, [open]);

  useEffect(() => {
    if (!open) return undefined;
    /** @param {KeyboardEvent} event */
    const onKey = (event) => {
      if (event.key === 'Escape') onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [open, onCancel]);

  if (!open) return null;

  const needsTyping = requireTypedCount > 0;
  const canConfirm = !needsTyping || typed.trim() === String(requireTypedCount);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-6 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="confirm-title"
    >
      <div className="card w-full max-w-lg animate-fade-up p-6 shadow-2xl">
        <h2 id="confirm-title" className={`text-lg font-semibold ${destructive ? 'text-danger' : 'text-ink'}`}>
          {title}
        </h2>

        <div className="mt-3 space-y-3 text-sm text-ink-muted">{children}</div>

        {needsTyping ? (
          <div className="mt-5">
            <label className="label" htmlFor="confirm-count">
              Type <span className="font-mono text-ink">{fmtCount(requireTypedCount)}</span> to continue
            </label>
            <input
              id="confirm-count"
              className="input font-mono"
              value={typed}
              onChange={(e) => setTyped(e.target.value)}
              placeholder={String(requireTypedCount)}
              autoComplete="off"
              spellCheck={false}
            />
          </div>
        ) : null}

        <div className="mt-6 flex justify-end gap-2">
          <button type="button" ref={cancelRef} className="btn-ghost" onClick={onCancel}>
            {cancelLabel}
          </button>
          <button
            type="button"
            className={destructive ? 'btn-danger' : 'btn-primary'}
            disabled={!canConfirm}
            onClick={onConfirm}
          >
            {confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
