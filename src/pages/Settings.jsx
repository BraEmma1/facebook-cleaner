/**
 * @file Application settings.
 *
 * @module src/pages/Settings
 */

import React, { useEffect, useState } from 'react';
import { api, errorMessage } from '../lib/api.js';
import { ConfirmDialog } from '../components/ConfirmDialog.jsx';

/**
 * Labelled numeric field.
 *
 * @param {object} props
 * @param {string} props.id
 * @param {string} props.label
 * @param {number} props.value
 * @param {(value: number) => void} props.onChange
 * @param {number} [props.min]
 * @param {number} [props.max]
 * @param {number} [props.step]
 * @param {string} [props.hint]
 * @returns {React.ReactElement}
 */
function NumberField({ id, label, value, onChange, min = 0, max = 999999, step = 1, hint }) {
  return (
    <div>
      <label className="label" htmlFor={id}>{label}</label>
      <input
        id={id}
        type="number"
        className="input font-mono"
        value={value ?? 0}
        min={min}
        max={max}
        step={step}
        onChange={(e) => onChange(Number(e.target.value))}
      />
      {hint ? <p className="mt-1 text-xs text-ink-faint">{hint}</p> : null}
    </div>
  );
}

/**
 * Labelled toggle.
 *
 * @param {object} props
 * @param {string} props.label
 * @param {boolean} props.value
 * @param {(value: boolean) => void} props.onChange
 * @param {string} [props.hint]
 * @returns {React.ReactElement}
 */
function Toggle({ label, value, onChange, hint }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 py-2">
      <input
        type="checkbox"
        className="mt-0.5 h-4 w-4 shrink-0 accent-cyan-400"
        checked={Boolean(value)}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="block text-sm text-ink">{label}</span>
        {hint ? <span className="mt-0.5 block text-xs text-ink-faint">{hint}</span> : null}
      </span>
    </label>
  );
}

/**
 * Settings screen.
 *
 * @param {object} props
 * @param {Record<string, any>} props.settings
 * @param {(patch: Record<string, any>) => Promise<any>} props.onUpdate
 * @param {Record<string, any>} props.session
 * @param {() => Promise<any>} props.onLogout
 * @returns {React.ReactElement}
 */
export function Settings({ settings, onUpdate, session, onLogout }) {
  const [draft, setDraft] = useState(settings);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');
  const [resetOpen, setResetOpen] = useState(false);
  const [logoutOpen, setLogoutOpen] = useState(false);
  const [appInfo, setAppInfo] = useState(/** @type {Record<string, any>|null} */ (null));
  const [paths, setPaths] = useState(/** @type {Record<string, string>|null} */ (null));

  useEffect(() => setDraft(settings), [settings]);

  useEffect(() => {
    api.app.info().then(setAppInfo).catch(() => {});
    api.app.paths().then(setPaths).catch(() => {});
  }, []);

  const dirty = JSON.stringify(draft) !== JSON.stringify(settings);

  /**
   * @param {Record<string, any>} patch
   * @returns {void}
   */
  const set = (patch) => setDraft((prev) => ({ ...prev, ...patch }));

  /** @returns {Promise<void>} */
  const save = async () => {
    setSaving(true);
    setNotice('');
    setError('');
    try {
      await onUpdate(draft);
      setNotice('Settings saved.');
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-5 pb-8">
      {error ? <div className="card border-danger/40 bg-danger-soft px-4 py-3 text-sm text-danger">{error}</div> : null}
      {notice ? <div className="card border-ok/40 bg-ok-soft px-4 py-3 text-sm text-ok">{notice}</div> : null}

      <div className="grid gap-4 lg:grid-cols-2">
        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Pacing &amp; humanisation</h3>

          <div className="grid grid-cols-2 gap-3">
            <NumberField
              id="min-delay"
              label="Min delay (ms)"
              value={draft.minDelayMs}
              min={250}
              max={600000}
              step={100}
              onChange={(v) => set({ minDelayMs: v })}
            />
            <NumberField
              id="max-delay"
              label="Max delay (ms)"
              value={draft.maxDelayMs}
              min={250}
              max={600000}
              step={100}
              onChange={(v) => set({ maxDelayMs: v })}
            />
          </div>
          <p className="mt-1 text-xs text-ink-faint">
            Delays are drawn from a bell curve across this range, not uniformly — uniform timing is one of the
            clearest automation signatures.
          </p>

          <div className="mt-4">
            <label className="label" htmlFor="humanization">Humanisation level</label>
            <select
              id="humanization"
              className="input"
              value={draft.humanizationLevel ?? 'medium'}
              onChange={(e) => set({ humanizationLevel: e.target.value })}
            >
              <option value="low">Low — fastest, most mechanical</option>
              <option value="medium">Medium — balanced (recommended)</option>
              <option value="high">High — slower, more natural</option>
              <option value="paranoid">Paranoid — very slow, long idle breaks</option>
            </select>
          </div>

          <div className="mt-4">
            <label className="label" htmlFor="delete-mode">Deletion strategy</label>
            <select
              id="delete-mode"
              className="input"
              value={draft.deleteMode ?? 'sequential'}
              onChange={(e) => set({ deleteMode: e.target.value })}
            >
              <option value="sequential">One at a time — slowest, most reliable</option>
              <option value="bulk">Bulk select — much faster for large jobs</option>
            </select>
            <p className="mt-1 text-xs text-ink-faint">
              Bulk mode uses Facebook&apos;s own Manage Activity checkboxes. It falls back to one-at-a-time
              automatically if that interface is unavailable.
            </p>
          </div>

          {draft.deleteMode === 'bulk' ? (
            <div className="mt-4">
              <NumberField
                id="batch-size"
                label="Posts per batch"
                value={draft.bulkBatchSize}
                min={1}
                max={50}
                onChange={(v) => set({ bulkBatchSize: v })}
                hint="Facebook caps selection at 50."
              />
            </div>
          ) : null}
        </section>

        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Reliability</h3>

          <div className="grid grid-cols-2 gap-3">
            <NumberField
              id="max-retries"
              label="Max retries"
              value={draft.maxRetries}
              min={0}
              max={10}
              onChange={(v) => set({ maxRetries: v })}
            />
            <NumberField
              id="retry-delay"
              label="Retry delay (ms)"
              value={draft.retryDelayMs}
              min={0}
              max={120000}
              step={250}
              onChange={(v) => set({ retryDelayMs: v })}
            />
          </div>

          <div className="mt-3 grid grid-cols-2 gap-3">
            <NumberField
              id="nav-timeout"
              label="Navigation timeout (ms)"
              value={draft.navigationTimeoutMs}
              min={5000}
              max={300000}
              step={1000}
              onChange={(v) => set({ navigationTimeoutMs: v })}
            />
            <NumberField
              id="action-timeout"
              label="Action timeout (ms)"
              value={draft.actionTimeoutMs}
              min={1000}
              max={120000}
              step={500}
              onChange={(v) => set({ actionTimeoutMs: v })}
            />
          </div>

          <div className="mt-4 space-y-1 border-t border-hairline pt-3">
            <Toggle
              label="Stop when Facebook asks for verification"
              value={draft.stopOnCheckpoint}
              onChange={(v) => set({ stopOnCheckpoint: v })}
              hint="Strongly recommended. Pushing through a checkpoint risks a temporary account block."
            />
            <Toggle
              label="Confirm before deleting"
              value={draft.confirmBeforeDelete}
              onChange={(v) => set({ confirmBeforeDelete: v })}
              hint="Pauses after discovery so you can review the preview first."
            />
            <Toggle
              label="Screenshot on failure"
              value={draft.screenshotOnFailure}
              onChange={(v) => set({ screenshotOnFailure: v })}
            />
            <Toggle
              label="Screenshot on verification prompt"
              value={draft.screenshotOnCheckpoint}
              onChange={(v) => set({ screenshotOnCheckpoint: v })}
            />
          </div>
        </section>

        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Browser</h3>

          <Toggle
            label="Headless mode"
            value={draft.headless}
            onChange={(v) => set({ headless: v })}
            hint="Hides the browser window. You cannot complete a login or a verification prompt while headless."
          />

          <div className="mt-3 grid grid-cols-2 gap-3">
            <NumberField
              id="viewport-w"
              label="Viewport width"
              value={draft.viewportWidth}
              min={1024}
              max={3840}
              onChange={(v) => set({ viewportWidth: v })}
            />
            <NumberField
              id="viewport-h"
              label="Viewport height"
              value={draft.viewportHeight}
              min={720}
              max={2160}
              onChange={(v) => set({ viewportHeight: v })}
            />
          </div>

          <div className="mt-3">
            <label className="label" htmlFor="locale">Locale</label>
            <input
              id="locale"
              className="input"
              value={draft.locale ?? 'en-US'}
              onChange={(e) => set({ locale: e.target.value })}
            />
            <p className="mt-1 text-xs text-ink-faint">
              The shipped selector pack matches English menu labels. Change this only alongside a matching
              selector pack.
            </p>
          </div>

          <div className="mt-3">
            <label className="label" htmlFor="proxy">Proxy URL (optional)</label>
            <input
              id="proxy"
              className="input font-mono text-xs"
              placeholder="http://host:port"
              value={draft.proxyUrl ?? ''}
              onChange={(e) => set({ proxyUrl: e.target.value })}
            />
          </div>
        </section>

        <section className="card-pad">
          <h3 className="mb-4 text-sm font-semibold text-ink">Limits &amp; retention</h3>

          <div className="grid grid-cols-2 gap-3">
            <NumberField
              id="max-posts"
              label="Max posts per run"
              value={draft.maxPostsPerRun}
              min={0}
              max={100000}
              onChange={(v) => set({ maxPostsPerRun: v })}
              hint="0 = no limit"
            />
            <NumberField
              id="scroll-limit"
              label="Max scroll passes"
              value={draft.scanScrollLimit}
              min={0}
              max={10000}
              onChange={(v) => set({ scanScrollLimit: v })}
              hint="0 = until the log ends"
            />
          </div>

          <div className="mt-3 grid grid-cols-2 gap-3">
            <div>
              <label className="label" htmlFor="log-level">Log level</label>
              <select
                id="log-level"
                className="input"
                value={draft.logLevel ?? 'info'}
                onChange={(e) => set({ logLevel: e.target.value })}
              >
                <option value="debug">Debug</option>
                <option value="info">Info</option>
                <option value="warn">Warnings</option>
                <option value="error">Errors</option>
              </select>
            </div>
            <NumberField
              id="retention"
              label="Retention (days)"
              value={draft.logRetentionDays}
              min={1}
              max={365}
              onChange={(v) => set({ logRetentionDays: v })}
            />
          </div>
        </section>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button type="button" className="btn-primary" disabled={!dirty || saving} onClick={save}>
          {saving ? 'Saving…' : 'Save settings'}
        </button>
        <button type="button" className="btn-ghost" disabled={!dirty} onClick={() => setDraft(settings)}>
          Discard changes
        </button>
        <button type="button" className="btn-quiet" onClick={() => setResetOpen(true)}>
          Restore defaults
        </button>

        <div className="ml-auto flex gap-2">
          {session.hasSavedSession || session.authenticated ? (
            <button type="button" className="btn-danger" onClick={() => setLogoutOpen(true)}>
              Log out of Facebook
            </button>
          ) : null}
        </div>
      </div>

      <section className="card-pad">
        <h3 className="mb-3 text-sm font-semibold text-ink">About</h3>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1.5 text-xs md:grid-cols-4">
          {appInfo
            ? Object.entries(appInfo).map(([key, value]) => (
                <div key={key}>
                  <dt className="text-ink-faint">{key}</dt>
                  <dd className="font-mono text-ink-muted">{String(value ?? '--')}</dd>
                </div>
              ))
            : null}
        </dl>

        {paths ? (
          <div className="mt-4 border-t border-hairline pt-3">
            <h4 className="label">Data locations</h4>
            <ul className="space-y-1 text-xs">
              {['root', 'database', 'screenshotDir', 'exportDir'].map((key) => (
                <li key={key} className="flex items-center gap-2">
                  <span className="w-24 shrink-0 text-ink-faint">{key}</span>
                  <span className="min-w-0 flex-1 truncate font-mono text-ink-muted" title={paths[key]}>
                    {paths[key]}
                  </span>
                  <button
                    type="button"
                    className="btn-quiet shrink-0 px-2 py-0.5 text-xs"
                    onClick={() => api.files.open(paths[key], true).catch(() => {})}
                  >
                    Reveal
                  </button>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
      </section>

      <ConfirmDialog
        open={resetOpen}
        title="Restore default settings?"
        confirmLabel="Restore defaults"
        onCancel={() => setResetOpen(false)}
        onConfirm={async () => {
          setResetOpen(false);
          try {
            const next = await api.settings.reset();
            setDraft(next);
            setNotice('Settings restored to defaults.');
          } catch (err) {
            setError(errorMessage(err));
          }
        }}
      >
        <p>Every setting returns to its shipped value. Your saved Facebook session and run history are untouched.</p>
      </ConfirmDialog>

      <ConfirmDialog
        open={logoutOpen}
        destructive
        title="Log out of Facebook?"
        confirmLabel="Log out"
        onCancel={() => setLogoutOpen(false)}
        onConfirm={async () => {
          setLogoutOpen(false);
          await onLogout();
          setNotice('Signed out and stored session removed.');
        }}
      >
        <p>
          FB Cleaner signs out through Facebook&apos;s own interface and then deletes the saved session file from
          this computer. You will need to log in again for the next run.
        </p>
      </ConfirmDialog>
    </div>
  );
}
