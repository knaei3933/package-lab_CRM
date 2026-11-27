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

/**
 * Characters a spreadsheet reads as the start of a formula: ASCII = + - @, TAB and CR, and the
 * full-width ＝ ＋ － ＠ plus the minus sign − (some locales and input methods fold these to ASCII).
 */
const FORMULA_LEADERS = new Set(['=', '+', '-', '@', '\t', '\r', '\uFF1D', '\uFF0B', '\uFF0D', '\uFF20', '\u2212']);
/** White space a spreadsheet skips before it decides a cell is a formula. */
const LEADING_SPACE = /^[\s\u00A0\u3000]*/u;

function startsLikeFormula(text: string): boolean {
  if (text === '') return false;
  if (FORMULA_LEADERS.has(text[0]!)) return true;
  const rest = text.slice(LEADING_SPACE.exec(text)?.[0].length ?? 0);
  const first = rest === '' ? undefined : [...rest][0];
  return first !== undefined && FORMULA_LEADERS.has(first);
}

/** Text of one cell, before quoting. null / undefined are empty; an object is JSON. */
export function csvCellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  let text: string;
  if (value instanceof Date) text = Number.isNaN(value.getTime()) ? '' : value.toISOString();
  else if (typeof value === 'object') text = JSON.stringify(value);
  else text = String(value);
  return startsLikeFormula(text) ? `'${text}` : text;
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

const MAX_ROWS_PATTERN = /^[1-9][0-9]{0,8}$/;

/** KANEI_EXPORT_MAX_ROWS (positive integer, at most 9 digits) or 10000. Read per request. */
export function exportMaxRows(env: Readonly<Record<string, string | undefined>> = process.env): number {
  const raw = env.KANEI_EXPORT_MAX_ROWS;
  return raw !== undefined && MAX_ROWS_PATTERN.test(raw) ? Number(raw) : DEFAULT_EXPORT_MAX_ROWS;
}

/**
 * A set but unusable KANEI_EXPORT_MAX_ROWS falls back to 10000 — say so, once at start-up, so the
 * operator who typed 1e5 or 0 sees that the limit is not what they wrote. The value is not a secret.
 */
export function exportMaxRowsWarning(env: Readonly<Record<string, string | undefined>> = process.env): string | null {
  const raw = env.KANEI_EXPORT_MAX_ROWS;
  if (raw === undefined || raw === '' || MAX_ROWS_PATTERN.test(raw)) return null;
  return `KANEI_EXPORT_MAX_ROWS=${JSON.stringify(raw)} is not a positive integer of at most 9 digits; the CSV export limit stays at ${DEFAULT_EXPORT_MAX_ROWS} rows`;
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
  /** Called once when the stream ends, fails or is cancelled (release the snapshot here). */
  onClose?: () => void;
  /**
   * Registers a listener that fails the stream from outside (the snapshot's connection was lost). The stream is
   * errored at once, not at the next read: a consumer that has stopped reading (its socket buffer is full)
   * would otherwise keep the HTTP response — and its memory — open until it reads again.
   */
  onFailure?: (listener: (error: Error) => void) => void;
}): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  const batchSize = options.batchSize ?? 500;
  let after: TKey | null = null;
  let sent = 0;
  let started = false;
  let done = false;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    options.onClose?.();
  };

  async function step(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
    if (!started) {
      started = true;
      controller.enqueue(encoder.encode(CSV_BOM + csvLine(options.header)));
      return;
    }
    if (done) {
      controller.close();
      close();
      return;
    }
    const size = Math.min(batchSize, options.maxRows - sent);
    if (size <= 0) {
      done = true;
      controller.close();
      close();
      return;
    }
    const batch = await options.fetchBatch(after, size);
    if (batch.rows.length === 0 || batch.last === null) {
      done = true;
      controller.close();
      close();
      return;
    }
    sent += batch.rows.length;
    after = batch.last;
    controller.enqueue(encoder.encode(batch.rows.map((row) => csvLine(options.toCells(row))).join('')));
  }

  return new ReadableStream<Uint8Array>({
    start(controller) {
      options.onFailure?.((error) => {
        if (closed) return;
        done = true;
        close();
        controller.error(error);
      });
    },
    cancel() {
      close();
    },
    async pull(controller) {
      try {
        await step(controller);
      } catch (error) {
        close();
        throw error;
      }
    }
  });
}
