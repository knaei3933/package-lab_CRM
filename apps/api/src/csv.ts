/**
 * P7 csv: the one place that decides how a value becomes a CSV cell.
 *
 * - Formula neutralisation (CSV injection): a cell that starts with = + - @ TAB
 *   or CR is prefixed with an apostrophe, so a spreadsheet reads text, not a formula.
 * - RFC 4180 quoting: a cell with a comma, a double quote, CR or LF is wrapped in
 *   double quotes and its quotes are doubled. Rows end with CRLF.
 * - The file starts with a UTF-8 BOM so Excel opens Japanese text correctly.
 */
export const CSV_BOM = '\uFEFF';
export const CSV_LINE_END = '\r\n';

const FORMULA_LEADERS = new Set(['=', '+', '-', '@', '\t', '\r']);

/** Text of one cell, before quoting. null / undefined are empty; an object is JSON. */
export function csvCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (value instanceof Date) text = Number.isNaN(value.getTime()) ? '' : value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  return text !== '' && FORMULA_LEADERS.has(text[0]!) ? `'${text}` : text;
}

/** One cell, neutralised and quoted. */
export function csvCell(value: unknown): string {
  const text = csvCellText(value);
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function csvLine(values: readonly unknown[]): string {
  return values.map(csvCell).join(',') + CSV_LINE_END;
}

/** A file-name part that is only ASCII letters, digits, '_' and '-'. */
export function safeFilenamePart(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 40);
  return cleaned === '' ? 'export' : cleaned;
}

export const DEFAULT_EXPORT_MAX_ROWS = 10_000;

/** KANEI_EXPORT_MAX_ROWS (positive integer) or 10000. Read per request. */
export function exportMaxRows(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.KANEI_EXPORT_MAX_ROWS;
  return raw !== undefined && /^[1-9][0-9]{0,8}$/.test(raw) ? Number(raw) : DEFAULT_EXPORT_MAX_ROWS;
}

/**
 * The CSV body as a stream: the BOM and header first, then rows pulled in
 * batches. Only one batch is in memory at a time. `fetchBatch(after)` returns up
 * to `batchSize` rows after the key `after` (null = from the start) and the key
 * of the last row; an empty batch ends the file. `maxRows` is a second guard: the
 * stream stops there even if the table grew after the count.
 */
export function csvStream<TRow, TKey>(options: {
  header: readonly string[];
  fetchBatch: (after: TKey | null, size: number) => Promise<{ rows: readonly TRow[]; last: TKey | null }>;
  toCells: (row: TRow) => readonly unknown[];
  maxRows: number;
  batchSize?: number;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const batchSize = options.batchSize ?? 500;
  let after: TKey | null = null;
  let sent = 0;
  let started = false;
  let done = false;
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (!started) {
        started = true;
        controller.enqueue(encoder.encode(CSV_BOM + csvLine(options.header)));
        return;
      }
      if (done) {
        controller.close();
        return;
      }
      const size = Math.min(batchSize, options.maxRows - sent);
      if (size <= 0) {
        done = true;
        controller.close();
        return;
      }
      const batch = await options.fetchBatch(after, size);
      if (batch.rows.length === 0 || batch.last === null) {
        done = true;
        controller.close();
        return;
      }
      sent += batch.rows.length;
      after = batch.last;
      controller.enqueue(encoder.encode(batch.rows.map((row) => csvLine(options.toCells(row))).join('')));
    }
  });
}
