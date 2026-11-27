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
  /** Every .ts/.mjs/.sql file under the folders, any depth; node_modules, .next, dist and dot-folders are not read. */
  function filesUnder(dir: string): string[] {
    const found: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.next' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
      const path = `${dir}/${entry.name}`;
      if (entry.isDirectory()) found.push(...filesUnder(path));
      else if (/\.(ts|mjs|sql)$/.test(entry.name)) found.push(path);
    }
    return found;
  }

  /** Splits at top-level commas (not inside quotes or brackets). */
  function splitTopLevel(text: string): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote: string | null = null;
    let current = '';
    for (const char of text) {
      if (quote !== null) {
        current += char;
        if (char === quote) quote = null;
      } else if (char === "'" || char === '"') {
        quote = char;
        current += char;
      } else if (char === '(' || char === '[') {
        depth += 1;
        current += char;
      } else if (char === ')' || char === ']') {
        depth -= 1;
        current += char;
      } else if (char === ',' && depth === 0) {
        parts.push(current.trim());
        current = '';
      } else current += char;
    }
    parts.push(current.trim());
    return parts;
  }

  /** The text of the parenthesised group that starts at `open` (an index of '('), and the index after it. */
  function group(text: string, open: number): { inner: string; end: number } {
    let depth = 0;
    let quote: string | null = null;
    for (let index = open; index < text.length; index += 1) {
      const char = text[index]!;
      if (quote !== null) {
        if (char === quote) quote = null;
      } else if (char === "'" || char === '"') quote = char;
      else if (char === '(') depth += 1;
      else if (char === ')') {
        depth -= 1;
        if (depth === 0) return { inner: text.slice(open + 1, index), end: index + 1 };
      }
    }
    return { inner: text.slice(open + 1), end: text.length };
  }

  /**
   * Every lower-case snake_case string literal in the expression after `entityType:` / `entityType =` — a plain
   * literal, but also both arms of a ternary, `a ?? 'x'`, a union type… The expression ends at a top-level `,`
   * `;` or at the bracket that closes the enclosing object.
   */
  function entityTypeLiterals(source: string): string[] {
    const found: string[] = [];
    for (const match of source.matchAll(/\bentityType\s*(?::|=(?!=))/g)) {
      // the column definition in the schema (`entityType: text('entity_type')`) names a column, it writes no value
      if (/^\s*text\(/.test(source.slice(match.index! + match[0].length, match.index! + match[0].length + 12))) continue;
      let depth = 0;
      let quote: string | null = null;
      let literal = '';
      for (let index = match.index! + match[0].length; index < source.length; index += 1) {
        const char = source[index]!;
        if (quote !== null) {
          if (char === quote) {
            if (/^[a-z_]+$/.test(literal)) found.push(literal);
            quote = null;
            literal = '';
          } else literal += char;
          continue;
        }
        if (char === "'" || char === '"' || char === '`') { quote = char; literal = ''; continue; }
        if (char === '(' || char === '[' || char === '{') depth += 1;
        else if (char === ')' || char === ']' || char === '}') {
          if (depth === 0) break;
          depth -= 1;
        } else if ((char === ',' || char === ';') && depth === 0) break;
      }
    }
    return found;
  }

  /** entity_type literals written by `insert into audit_events (…cols…) values (…) / select …` statements. */
  function sqlEntityTypes(source: string): string[] {
    const types: string[] = [];
    for (const match of source.matchAll(/insert\s+into\s+audit_events\s*\(/gi)) {
      const columns = group(source, match.index! + match[0].length - 1);
      const column = splitTopLevel(columns.inner).map((name) => name.trim().toLowerCase()).indexOf('entity_type');
      if (column < 0) continue;
      const rest = source.slice(columns.end);
      const values = /^\s*values\s*\(/i.exec(rest);
      let cells: string[] | null = null;
      if (values) cells = splitTopLevel(group(rest, values[0].length - 1).inner);
      else {
        const select = /^\s*select\b/i.exec(rest);
        if (select) cells = splitTopLevel(rest.slice(select[0].length).split(/\bfrom\b/i)[0]!);
      }
      const literal = cells?.[column]?.match(/^'([a-z_]+)'(?:::\w+)?$/i);
      if (literal) types.push(literal[1]!);
    }
    return types;
  }

  it('lists every entity type the application, packages and scripts write to the audit record', async () => {
    const { AUDIT_ENTITY_TYPES } = await import('../apps/api/src/audit-entity-types.js');
    const written = new Set<string>();
    const viaSql = new Set<string>();
    for (const dir of ['apps', 'packages', 'scripts']) {
      for (const file of filesUnder(dir)) {
        const source = readFileSync(file, 'utf8');
        for (const type of entityTypeLiterals(source)) written.add(type);
        for (const type of sqlEntityTypes(source)) viaSql.add(type);
      }
    }
    // the scan really sees the script writers (SQL in .mjs, and an INSERT … SELECT in .sql), not nothing
    expect([...viaSql]).toEqual(expect.arrayContaining(['project', 'login_guard', 'film_supply_order_line']));
    expect(written.size).toBeGreaterThan(15);
    for (const type of [...written, ...viaSql]) expect(AUDIT_ENTITY_TYPES, type).toContain(type);
    for (const type of AUDIT_ENTITY_TYPES) expect(/^[a-z_]+$/.test(type), type).toBe(true);
  });

  it('reads every literal of the expression after entityType: (ternary arms, fallbacks, unions), not only the first', () => {
    expect(entityTypeLiterals("x({ entityType: 'a_one', entityId: 'zzz' })")).toEqual(['a_one']);
    expect(entityTypeLiterals("x({ entityType: input.poId === null ? 'film_supply_order' : 'maker_po_recheck', entityId: 'zzz' })")).toEqual(['film_supply_order', 'maker_po_recheck']);
    expect(entityTypeLiterals("const row = { entityType: kind ?? 'fallback_type' }")).toEqual(['fallback_type']);
    expect(entityTypeLiterals("entityType: cond\n  ? 'multi_a'\n  : 'multi_b',\n  entityId: 'no'")).toEqual(['multi_a', 'multi_b']);
    expect(entityTypeLiterals("interface X { entityType: string; entityId: 'not_this' }")).toEqual([]);
    expect(entityTypeLiterals("let entityType = 'assigned_type'; other('skip_me')")).toEqual(['assigned_type']);
    expect(entityTypeLiterals("entityType: text('entity_type').notNull(),")).toEqual([]);
  });

  it('walks folders below the first level, and skips node_modules / .next / dist', () => {
    const files = filesUnder('packages');
    expect(files.some((file) => file.startsWith('packages/db/drizzle/') && file.endsWith('.sql'))).toBe(true);
    expect(files.some((file) => file.includes('/node_modules/') || file.includes('/.next/') || file.includes('/dist/'))).toBe(false);
  });

  it('reads the entity_type cell of VALUES and of INSERT … SELECT statements', () => {
    expect(sqlEntityTypes("insert into audit_events (id, action, entity_type, entity_id) values ($1,'A','kind_one',$2)")).toEqual(['kind_one']);
    expect(sqlEntityTypes("INSERT INTO audit_events (\n id,\n entity_type,\n x\n) SELECT gen_random_uuid(), 'kind_two', m.id::text FROM t m")).toEqual(['kind_two']);
    expect(sqlEntityTypes("insert into audit_events(a,b,entity_type) values(null,'x, y','kind_three')")).toEqual(['kind_three']);
  });
});

describe('p7 csv: a failed snapshot errors the stream at once (Low-4)', () => {
  it('errors the stream when the failure listener fires, without any read, and releases once', async () => {
    let fire: ((error: Error) => void) | undefined;
    const onClose = vi.fn();
    const stream = csvStream({
      header: ['n'], maxRows: 10, batchSize: 2,
      fetchBatch: async () => ({ rows: [], last: null }),
      toCells: (n: number) => [n],
      onClose,
      onFailure: (listener) => { fire = listener; }
    });
    const reader = stream.getReader();
    expect(fire).toBeDefined();
    fire!(new Error('snapshot lost'));
    expect(onClose).toHaveBeenCalledTimes(1);
    await expect(reader.read()).rejects.toThrow('snapshot lost');
    await expect(reader.closed).rejects.toThrow('snapshot lost');
  });

  it('ignores a failure that arrives after the file ended', async () => {
    let fire: ((error: Error) => void) | undefined;
    const stream = csvStream({ header: ['n'], maxRows: 1, fetchBatch: async () => ({ rows: [], last: null }), toCells: (n: number) => [n], onFailure: (listener) => { fire = listener; } });
    const reader = stream.getReader();
    for (;;) if ((await reader.read()).done) break;
    expect(() => fire!(new Error('late'))).not.toThrow();
  });
});

describe('p7 csv: the two 429 notices (Low-6)', () => {
  it('tells "you already have an export running" from "the system is busy"', () => {
    expect(exportRefusalForStatus(429, 'EXPORT_ALREADY_RUNNING')).toBe('busy_own');
    expect(exportRefusalForStatus(429, 'TOO_MANY_REQUESTS')).toBe('busy');
    expect(exportRefusalForStatus(429, null)).toBe('busy');
    expect(exportRefusalMessage('busy_own')).toContain('すでに書き出し中');
    expect(exportRefusalMessage('busy')).toContain('混み合っています');
    expect(exportRefusalMessage('busy_own')).not.toBe(exportRefusalMessage('busy'));
  });
});
