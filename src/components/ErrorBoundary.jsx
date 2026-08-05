/**
 * @file Top-level React error boundary.
 *
 * A render crash in Electron leaves a blank window with no indication of what
 * happened — there is no browser console open by default in a packaged build.
 * This turns that into a readable, copyable report.
 *
 * @module src/components/ErrorBoundary
 */

import React from 'react';

export class ErrorBoundary extends React.Component {
  /**
   * @param {{children: React.ReactNode}} props
   */
  constructor(props) {
    super(props);
    /** @type {{error: Error|null, info: React.ErrorInfo|null}} */
    this.state = { error: null, info: null };
  }

  /**
   * @param {Error} error
   * @returns {{error: Error}}
   */
  static getDerivedStateFromError(error) {
    return { error };
  }

  /**
   * @param {Error} error
   * @param {React.ErrorInfo} info
   * @returns {void}
   */
  componentDidCatch(error, info) {
    console.error('[renderer] Unhandled React error:', error, info);
    this.setState({ info });
  }

  /** @returns {void} */
  handleReload = () => {
    window.location.reload();
  };

  /** @returns {React.ReactNode} */
  render() {
    const { error, info } = this.state;
    if (!error) return this.props.children;

    return (
      <div className="flex h-full items-center justify-center bg-canvas p-8">
        <div className="card-pad max-w-2xl">
          <h1 className="text-lg font-semibold text-danger">The interface hit an unexpected error</h1>
          <p className="mt-2 text-sm text-ink-muted">
            Any run in progress is still managed by the background engine and has not been affected.
            Reloading the interface is safe.
          </p>

          <pre className="mt-4 max-h-64 overflow-auto rounded-lg border border-hairline bg-elevated p-3 font-mono text-xs text-ink-muted">
            {error.message}
            {info?.componentStack ? `\n${info.componentStack}` : ''}
          </pre>

          <button type="button" className="btn-primary mt-4" onClick={this.handleReload}>
            Reload interface
          </button>
        </div>
      </div>
    );
  }
}
