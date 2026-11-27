import { readFileSync, readdirSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { CSV_BOM, csvCell, csvLine, csvStream, exportMaxRows, exportMaxRowsWarning, safeFilenamePart } from '../apps/api/src/csv.js';
import {
  exportHref,
  exportRefusalForStatus,
  exportRefusalLocation,
  exportRefusalMessage,
  exportUpstreamPath,
  isOwnSiteRequest
} from '../apps/web/src/lib/export-download.js';

const PROJECT = '01a1ec53-af67-75da-a932-e03a00000009';

describe('p7 csv: cell neutralisation and quoting', () => {
  it.each([
    ['=1+1', "'=1+1"],
    ['+SUM(A1)', "'+SUM(A1)"],
    ['-2+3', "'-2+3"],
    ['@cmd', "'@cmd"],
    ['\tTAB', "'\tTAB"],
    ['\rCR', "\"'\rCR\""]
  ])('a cell starting with %j cannot be a formula', (value, expected) => {
    expect(csvCell(value)).toBe(expected);
  });

  it.each([
    [' =1+1', "' =1+1"],
    ['  +SUM(A1)', "'  +SUM(A1)"],
    ['\u3000-2', "'\u3000-2"],
    ['\u00A0@cmd', "'\u00A0@cmd"],
    ['\t\t=x', "'\t\t=x"],
    ['\n=cmd', "\"'\n=cmd\""],
    ['\r\n+1', "\"'\r\n+1\""],
    ['\uFF1Dx', "'\uFF1Dx"],
    ['\uFF0Bx', "'\uFF0Bx"],
    ['\uFF0Dx', "'\uFF0Dx"],
    ['\uFF20x', "'\uFF20x"],
    ['\u2212x', "'\u2212x"],
    [' \uFF1Dx', "' \uFF1Dx"]
  ])('L-2: a cell that only starts like a formula after blanks or in full width is neutralised too (%j)', (value, expected) => {
    expect(csvCell(value)).toBe(expected);
  });

  it('L-2: leaves text that merely starts with blanks, or has a formula character later, alone', () => {
    expect(csvCell(' hello')).toBe(' hello');
    expect(csvCell('\u3000会社')).toBe('\u3000会社');
    expect(csvCell('全角ＡＢ＝')).toBe('全角ＡＢ＝');
    expect(csvCell('   ')).toBe('   ');
  });

  it('leaves ordinary text, digits and dates alone', () => {
    expect(csvCell('FSO-001')).toBe('FSO-001');
    expect(csvCell(12)).toBe('12');
    expect(csvCell('2026-11-27')).toBe('2026-11-27');
    expect(csvCell(null)).toBe('');
    expect(csvCell(undefined)).toBe('');
  });

  it('does not touch a formula character that is not the first character', () => {
    expect(csvCell('a=b')).toBe('a=b');
    expect(csvCell('x-y')).toBe('x-y');
  });

  it('quotes a comma, a double quote and a line break, doubling the quotes', () => {
    expect(csvCell('a,b')).toBe('"a,b"');
    expect(csvCell('say "hi"')).toBe('"say ""hi"""');
    expect(csvCell('l1\nl2')).toBe('"l1\nl2"');
    expect(csvCell('l1\r\nl2')).toBe('"l1\r\nl2"');
  });

  it('neutralises first and then quotes a formula that also needs quoting', () => {
    expect(csvCell('=HYPERLINK("http://x","y")')).toBe('"\'=HYPERLINK(""http://x"",""y"")"');
  });

  it('writes an object as JSON text (quoted, because JSON holds commas and quotes)', () => {
    expect(csvCell({ a: 1, b: 'x' })).toBe('"{""a"":1,""b"":""x""}"');
  });

  it('ends every row with CRLF', () => {
    expect(csvLine(['a', 'b,c'])).toBe('a,"b,c"\r\n');
  });
});

describe('p7 csv: file name, limit, stream', () => {
  it('keeps only ASCII letters, digits, _ and - in a file name part', () => {
    expect(safeFilenamePart('P7.MAIN/../x"y\r\nz')).toBe('P7_MAIN_x_y_z');
    expect(safeFilenamePart('案件')).toBe('export');
  });

  it('reads the row limit from KANEI_EXPORT_MAX_ROWS and falls back to 10000', () => {
    expect(exportMaxRows({})).toBe(10000);
    expect(exportMaxRows({ KANEI_EXPORT_MAX_ROWS: '25' })).toBe(25);
    expect(exportMaxRows({ KANEI_EXPORT_MAX_ROWS: '0' })).toBe(10000);
    expect(exportMaxRows({ KANEI_EXPORT_MAX_ROWS: '1e3' })).toBe(10000);
    expect(exportMaxRows({ KANEI_EXPORT_MAX_ROWS: '-5' })).toBe(10000);
  });

  it('L-4: a set but unusable limit is explained (with the value), a good or absent one is not', () => {
    expect(exportMaxRowsWarning({})).toBeNull();
    expect(exportMaxRowsWarning({ KANEI_EXPORT_MAX_ROWS: '' })).toBeNull();
    expect(exportMaxRowsWarning({ KANEI_EXPORT_MAX_ROWS: '25' })).toBeNull();
    for (const bad of ['1e5', '0', '-5', '1234567890', 'ten', '12.5']) {
      const warning = exportMaxRowsWarning({ KANEI_EXPORT_MAX_ROWS: bad });
      expect(warning, bad).toContain(JSON.stringify(bad));
      expect(warning, bad).toContain('10000');
      expect(exportMaxRows({ KANEI_EXPORT_MAX_ROWS: bad })).toBe(10000);
    }
  });

  async function read(stream: ReadableStream<Uint8Array>): Promise<string> {
    const reader = stream.getReader();
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    let text = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text;
      text += decoder.decode(value, { stream: true });
    }
  }

  it('starts with a BOM and the header, then streams rows in batches without loading them all', async () => {
    const calls: Array<{ after: number | null; size: number }> = [];
    const stream = csvStream<number, number>({
      header: ['n'],
      maxRows: 1000,
      batchSize: 3,
      fetchBatch: async (after, size) => {
        calls.push({ after, size });
        const start = (after ?? 0) + 1;
        const rows = Array.from({ length: Math.min(size, 8 - start) }, (_, i) => start + i).filter((n) => n < 8);
        return { rows, last: rows.at(-1) ?? null };
      },
      toCells: (n) => [n]
    });
    const text = await read(stream);
    expect(text.startsWith(CSV_BOM + 'n\r\n')).toBe(true);
    expect(text).toBe(`${CSV_BOM}n\r\n1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n`);
    expect(Math.max(...calls.map((call) => call.size))).toBe(3);
    expect(calls.length).toBeGreaterThanOrEqual(3);
  });

  it('stops at maxRows even if the source has more (second guard behind the count)', async () => {
    const stream = csvStream<number, number>({
      header: ['n'],
      maxRows: 5,
      batchSize: 2,
      fetchBatch: async (after, size) => {
        const start = (after ?? 0) + 1;
        const rows = Array.from({ length: size }, (_, i) => start + i);
        return { rows, last: rows.at(-1) ?? null };
      },
      toCells: (n) => [n]
    });
    expect(await read(stream)).toBe(`${CSV_BOM}n\r\n1\r\n2\r\n3\r\n4\r\n5\r\n`);
  });
});

describe('p7 csv: the stream releases what it holds (M-2 snapshot)', () => {
  const source = (rows: number[], fail = false) => async (after: number | null, size: number) => {
    if (fail) throw new Error('db gone');
    const start = after ?? 0;
    const batch = rows.filter((n) => n > start).slice(0, size);
    return { rows: batch, last: batch.at(-1) ?? null };
  };
  async function drain(stream: ReadableStream<Uint8Array>) {
    const reader = stream.getReader();
    for (;;) if ((await reader.read()).done) return;
  }

  it('calls onClose once when the file ends', async () => {
    const onClose = vi.fn();
    await drain(csvStream({ header: ['n'], maxRows: 10, batchSize: 2, fetchBatch: source([1, 2, 3]), toCells: (n: number) => [n], onClose }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose once when the reader cancels (client went away)', async () => {
    const onClose = vi.fn();
    const stream = csvStream({ header: ['n'], maxRows: 10, batchSize: 2, fetchBatch: source([1, 2, 3, 4, 5]), toCells: (n: number) => [n], onClose });
    const reader = stream.getReader();
    await reader.read();
    await reader.cancel();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose once and fails loudly when a batch cannot be read', async () => {
    const onClose = vi.fn();
    const stream = csvStream({ header: ['n'], maxRows: 10, batchSize: 2, fetchBatch: source([1], true), toCells: (n: number) => [n], onClose });
    await expect(drain(stream)).rejects.toThrow('db gone');
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it('calls onClose when the row ceiling ends the file', async () => {
    const onClose = vi.fn();
    await drain(csvStream({ header: ['n'], maxRows: 2, batchSize: 2, fetchBatch: source([1, 2, 3, 4]), toCells: (n: number) => [n], onClose }));
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('p7 csv: the web relay helpers', () => {
  const at = (headers: Record<string, string>) => {
    const url = new URL('http://web/api/exports/audit-events');
    return isOwnSiteRequest(new Request(url, { headers }), url);
  };

  it('L-3: decides by Sec-Fetch-Site, then Origin, then Referer', () => {
    expect(at({ 'sec-fetch-site': 'same-origin' })).toBe(true);
    expect(at({ 'sec-fetch-site': 'none' })).toBe(true);
    expect(at({ 'sec-fetch-site': 'cross-site' })).toBe(false);
    expect(at({ 'sec-fetch-site': 'cross-site', origin: 'http://web' })).toBe(false);
    expect(at({ 'sec-fetch-site': 'same-site' })).toBe(false);
    expect(at({ 'sec-fetch-site': 'same-site', origin: 'http://web' })).toBe(true);
    expect(at({ 'sec-fetch-site': 'same-site', origin: 'http://web:3999' })).toBe(false);
    expect(at({ 'sec-fetch-site': 'same-site', origin: 'http://evil.example' })).toBe(false);
    expect(at({ 'sec-fetch-site': 'same-site', origin: 'null' })).toBe(false);
    expect(at({ origin: 'http://web' })).toBe(true);
    expect(at({ origin: 'http://evil.example' })).toBe(false);
    expect(at({ referer: 'http://web/p/PRJ/orders' })).toBe(true);
    expect(at({ referer: 'http://evil.example/p/PRJ/orders' })).toBe(false);
    expect(at({ origin: 'http://evil.example', referer: 'http://web/p/PRJ/orders' })).toBe(false);
    expect(at({})).toBe(false);
    expect(at({ referer: 'not a url' })).toBe(false);
  });

  it('builds the same-origin link with the project id and code only', () => {
    expect(exportHref('film-supply-orders', PROJECT, 'P7.MAIN')).toBe(`/api/exports/film-supply-orders?projectId=${PROJECT}&code=P7.MAIN`);
  });

  it('passes only the filters of that file to the API and refuses a malformed project', () => {
    const orders = exportUpstreamPath('film-supply-orders', new URLSearchParams({ projectId: PROJECT, code: 'P7.MAIN', status: 'DRAFT', from: '2026-01-01' }));
    expect(orders).toBe(`/api/projects/${PROJECT}/exports/film-supply-orders.csv?status=DRAFT`);
    const audit = exportUpstreamPath('audit-events', new URLSearchParams({ projectId: PROJECT, code: 'P7.MAIN', from: '2026-01-01', to: '2026-01-31', status: 'DRAFT' }));
    expect(audit).toBe(`/api/projects/${PROJECT}/exports/audit-events.csv?from=2026-01-01&to=2026-01-31`);
    expect(exportUpstreamPath('audit-events', new URLSearchParams({ projectId: 'x/../y', code: 'P7.MAIN' }))).toBeNull();
    expect(exportUpstreamPath('audit-events', new URLSearchParams({ projectId: PROJECT, code: '../x' }))).toBeNull();
  });

  it('maps the API refusals to notices, EXPORT_TOO_LARGE apart from other 422s', () => {
    expect(exportRefusalForStatus(422, 'EXPORT_TOO_LARGE')).toBe('too_large');
    expect(exportRefusalForStatus(422, 'VALIDATION_FAILED')).toBe('invalid');
    expect(exportRefusalForStatus(403, null)).toBe('forbidden');
    expect(exportRefusalForStatus(401, null)).toBe('login');
    expect(exportRefusalForStatus(500, null)).toBe('unavailable');
    expect(exportRefusalMessage('too_large')).toContain('絞りこんで');
    expect(exportRefusalMessage('<script>')).toBeNull();
    expect(exportRefusalLocation('too_large', 'P7.MAIN')).toBe('/p/P7.MAIN/orders?export=too_large');
    expect(exportRefusalLocation('invalid', '../x')).toBe('/?export=invalid');
  });
});

describe('p7 csv: the audit entity-type allowlist (L-1b) stays in step with the code', () => {
  it('lists every entityType literal the application writes to the audit record', async () => {
    const { AUDIT_ENTITY_TYPES } = await import('../apps/api/src/export-routes.js');
    const written = new Set<string>();
    for (const dir of ['apps/api/src', 'packages/core/src', 'packages/db/src']) {
      for (const name of readdirSync(dir).filter((file) => file.endsWith('.ts'))) {
        for (const match of readFileSync(`${dir}/${name}`, 'utf8').matchAll(/entityType: '([a-z_]+)'/g)) written.add(match[1]!);
      }
    }
    expect(written.size).toBeGreaterThan(15);
    for (const type of written) expect(AUDIT_ENTITY_TYPES, type).toContain(type);
    for (const type of AUDIT_ENTITY_TYPES) expect(/^[a-z_]+$/.test(type), type).toBe(true);
  });
});
