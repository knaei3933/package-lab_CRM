import { describe, expect, it } from 'vitest';
import { CSV_BOM, csvCell, csvLine, csvStream, exportMaxRows, safeFilenamePart } from '../apps/api/src/csv.js';
import {
  exportHref,
  exportRefusalForStatus,
  exportRefusalLocation,
  exportRefusalMessage,
  exportUpstreamPath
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

describe('p7 csv: the web relay helpers', () => {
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
