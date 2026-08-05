/**
 * @file RFC 4180 CSV serialisation.
 *
 * @module core/utils/csv
 */

/**
 * Escape one field per RFC 4180.
 *
 * Also neutralises spreadsheet formula injection: a field beginning with `=`,
 * `+`, `-`, `@`, tab, or CR is prefixed with a single quote. Post text is
 * attacker-influenced (anyone can write on your wall), and these exports are
 * opened in Excel, so a raw `=cmd|...` cell is a real risk.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeCsvField(value) {
  if (value === null || value === undefined) return '';

  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;

  if (/[",\r\n]/.test(text)) {
    return `"${text.replace(/"/g, '""')}"`;
  }
  return text;
}

/**
 * Serialise rows to a CSV document.
 *
 * @param {ReadonlyArray<Record<string, unknown>>} rows
 * @param {ReadonlyArray<{key: string, label: string, format?: (v: unknown, row: Record<string, unknown>) => unknown}>} columns
 *   Column definitions in output order.
 * @param {object} [options]
 * @param {boolean} [options.bom] Prepend a UTF-8 BOM so Excel detects the
 *   encoding. Defaults to `true` — without it, non-ASCII post text is mojibake
 *   in Excel on Windows.
 * @param {string} [options.eol] Line terminator. Defaults to CRLF per spec.
 * @returns {string}
 */
export function toCsv(rows, columns, { bom = true, eol = '\r\n' } = {}) {
  const lines = [columns.map((c) => escapeCsvField(c.label)).join(',')];

  for (const row of rows) {
    const cells = columns.map((col) => {
      const raw = row[col.key];
      const value = col.format ? col.format(raw, row) : raw;
      return escapeCsvField(value);
    });
    lines.push(cells.join(','));
  }

  return (bom ? '﻿' : '') + lines.join(eol) + eol;
}
