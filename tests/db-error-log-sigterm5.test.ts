/**
 * p7/sigterm5 items 4, 5 and 7: how a database error is logged (never its message, query or bound values).
 * Every console.error / console.warn / console.log call and every process.stderr / process.stdout write of the code under test is
 * captured; the fixed probe values must not appear in any of them. Nothing here writes to a database: the failures come from a
 * query on a table that does not exist (on the isolated test database) and from a closed local port.
 */
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { format, promisify } from 'node:util';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createDatabase, databaseErrorLogFields } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const execFileAsync = promisify(execFile);
const testUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(testUrl)) {
  throw new Error('db-error-log-sigterm5 tests require kanei_crm_mvp_test');
}

const PROBE_TOKEN = 'probe-session-token-p7-sigterm5';
const PROBE_MAIL = 'probe.person.sigterm5@example.invalid';
const PROBE_PHONE = '03-5555-0195';
const PROBES = { token: PROBE_TOKEN, mail: PROBE_MAIL, phone: PROBE_PHONE };

const pools: Array<{ end: () => Promise<void> }> = [];
let lines: string[] = [];

afterAll(async () => {
  await Promise.all(pools.map((pool) => pool.end().catch(() => undefined)));
});

beforeEach(() => {
  lines = [];
  const keep = (...args: unknown[]) => { lines.push(format(...args)); };
  vi.spyOn(console, 'error').mockImplementation(keep);
  vi.spyOn(console, 'warn').mockImplementation(keep);
  vi.spyOn(console, 'log').mockImplementation(keep);
  for (const stream of [process.stderr, process.stdout]) {
    const write = stream.write.bind(stream);
    vi.spyOn(stream, 'write').mockImplementation(((chunk: unknown, ...rest: unknown[]) => {
      lines.push(String(chunk));
      return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof stream.write);
  }
});

afterEach(() => {
  vi.restoreAllMocks();
});

function expectNothingSecretLogged(what: string, text = lines.join('\n')) {
  for (const [name, value] of Object.entries(PROBES)) {
    expect(text.includes(value), `${what}: the ${name} is not in the log`).toBe(false);
  }
  expect(text, `${what}: no query text in the log`).not.toMatch(/Failed query|params:|select |insert into|p7_sigterm5_no_such_table/i);
}

/** A db whose every query rejects with `failure`. */
function rejectingDb(failure: unknown) {
  const chain: any = new Proxy(() => chain, {
    get: (_target, prop) => (prop === 'then'
      ? (_resolve: unknown, reject: (error: unknown) => void) => reject(failure)
      : () => chain)
  });
  return new Proxy({}, { get: () => () => chain }) as any;
}

/** The real drizzle error of a query on a table that does not exist (42P01), with the probe values bound. */
async function unknownTableError() {
  const { db, pool } = createDatabase(testUrl);
  pools.push(pool);
  const failure = await db.execute(sql`select * from p7_sigterm5_no_such_table where mail = ${PROBE_MAIL} and phone = ${PROBE_PHONE}`)
    .then(() => null, (error: unknown) => error);
  expect(failure, 'the query failed').not.toBeNull();
  expect(String((failure as Error).message), 'the error itself carries the bound values').toContain(PROBE_MAIL);
  return failure;
}

describe('a database error deep in the cause chain is still logged by its codes only (p7/sigterm5 item 4, accept Low-2)', () => {
  // p7-sigterm4-accept Low-2: mutant A8-cause (isDatabaseError looks at the outer error only) passed every test, though a database
  // error wrapped as the `cause` of another error would then reach `console.error(error)` on the 500 path, with the query and its
  // values. Here the real 42P01 error of drizzle is the cause of a plain Error whose own message names a probe value too.
  it('new Error(…, { cause: <42P01> }) answered 500: one line "INTERNAL_ERROR database sqlstate=42P01 …", no query and no value', async () => {
    const inner = await unknownTableError();
    const wrapped = new Error(`lookup of ${PROBE_MAIL} failed`, { cause: inner });
    lines = [];
    const app = createApp({ db: rejectingDb(wrapped) });
    const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${PROBE_TOKEN}` } });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'サーバーエラーが発生しました', code: 'INTERNAL_ERROR' });
    expectNothingSecretLogged('a wrapped unknown-table error');
    const logged = lines.filter(line => line.includes('[api] INTERNAL_ERROR'));
    expect(logged, 'one 500 line').toHaveLength(1);
    expect(logged[0]).toMatch(/^\[api\] INTERNAL_ERROR database sqlstate=42P01 error=Error<-DrizzleQueryError<-DatabaseError$/);
  });
});

describe('sqlstate= is written only for an error the PostgreSQL server sent; another code is code= (p7/sigterm5 item 7)', () => {
  // p7-sigterm4-accept out-of-scope 5: any 5-character code of the chain was written as the SQLSTATE, so Node's broken pipe was
  // logged as `sqlstate=EPIPE`. The server's errors are pg's DatabaseError; every other code (EPIPE, ECONNREFUSED, a 5-character
  // code set on a plain Error) is `code=`, still without any message or value.
  it.each([
    { what: 'a server error (pg DatabaseError 42P01)', error: () => Object.assign(new pg.DatabaseError(`relation of ${PROBE_MAIL} does not exist`, 0, 'error'), { code: '42P01' }), expected: 'sqlstate=42P01 error=DatabaseError' },
    { what: 'Node\'s EPIPE on a plain Error', error: () => Object.assign(new Error(`write EPIPE ${PROBE_MAIL}`), { code: 'EPIPE' }), expected: 'sqlstate=none code=EPIPE error=Error' },
    { what: 'a 5-character code on a plain Error (not from the server; p7/sigterm6: starts with a digit, not written)', error: () => Object.assign(new Error('x'), { code: '57P01' }), expected: 'sqlstate=none error=Error' },
    { what: 'ECONNREFUSED inside an AggregateError', error: () => new AggregateError([Object.assign(new Error(`connect ECONNREFUSED ${PROBE_PHONE}`), { code: 'ECONNREFUSED' })], 'x'), expected: 'sqlstate=none code=ECONNREFUSED error=AggregateError<-Error' },
    { what: 'a code that looks like a value is not written', error: () => Object.assign(new Error('x'), { code: PROBE_MAIL }), expected: 'sqlstate=none error=Error' },
    { what: 'a server error behind a socket error: both', error: () => new Error('x', { cause: Object.assign(new Error('y'), { code: 'ECONNRESET', cause: Object.assign(new pg.DatabaseError('z', 0, 'error'), { code: '57P01' }) }) }), expected: 'sqlstate=57P01 code=ECONNRESET error=Error<-Error<-DatabaseError' }
  ])('$what: $expected', ({ error, expected }) => {
    const fields = databaseErrorLogFields(error());
    expect(fields).toBe(expected);
    expectNothingSecretLogged('the fields', fields);
  });

  it('the real refused query (DrizzleQueryError <- AggregateError): sqlstate=none and its socket code as code=', async () => {
    // a local port that was just free (listened on, then closed): the connection is refused at once (port 1 times out on WSL)
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    const closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const { db, pool } = createDatabase((() => { const url = new URL(testUrl); url.port = String(closedPort); url.pathname = '/none'; return url.toString(); })(), { connectionTimeoutMillis: 2_000 });
    pools.push(pool);
    const failure = await db.execute(sql`select ${PROBE_MAIL}::text`).then(() => null, (error: unknown) => error);
    expect(failure).not.toBeNull();
    expect(databaseErrorLogFields(failure)).toMatch(/^sqlstate=none code=E[A-Z]+ error=DrizzleQueryError(<-[A-Za-z]+)+$/);
  });

  it('the idle client error of the pool (a socket EPIPE): "[db] idle client error: sqlstate=none code=EPIPE error=Error"', () => {
    const { pool } = createDatabase((() => { const url = new URL(testUrl); url.port = '1'; url.pathname = '/none'; return url.toString(); })());
    pools.push(pool);
    lines = [];
    pool.emit('error', Object.assign(new Error(`write EPIPE ${PROBE_MAIL}`), { code: 'EPIPE' }));
    expectNothingSecretLogged('an idle client socket error');
    expect(lines.join('\n')).toMatch(/^\[db\] idle client error: sqlstate=none code=EPIPE error=Error$/m);
  });
});

describe('the seed CLI and the API startup log a database error by its codes only (p7/sigterm5 item 5)', () => {
  // p7-sigterm4-accept out-of-scope 6: packages/db/src/seed.ts printed a failure with console.error(error), i.e. drizzle's message
  // with the query and its bound values (the seed user names); apps/api/src/server.ts did not catch a database error of the startup
  // preflight, so Node printed it with the query text. Both are run here as the CLIs they are (tsx), from an empty folder (no .env is
  // read), against a closed local port: the output has no query, no seed value, and the line of codes; the exit code is 1.
  const repo = process.cwd();
  const tsx = path.join(repo, 'node_modules', '.bin', 'tsx');
  let closedPort = 0;
  let work = '';

  beforeAll(async () => {
    const probe = net.createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
    closedPort = (probe.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    work = await mkdtemp(path.join(tmpdir(), 'kanei-sg5cli-'));
    await mkdir(path.join(work, 'documents'), { mode: 0o700 });
  });

  afterAll(async () => {
    if (work) await rm(work, { recursive: true, force: true });
  });

  function refusedUrl() {
    const url = new URL(testUrl);
    url.port = String(closedPort);
    url.pathname = '/none';
    return url.toString();
  }

  async function runCli(file: string, env: Record<string, string>) {
    const environment: NodeJS.ProcessEnv = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: work, LANG: 'C', TMPDIR: tmpdir(), NODE_ENV: 'test', ...env };
    return execFileAsync(tsx, [path.join(repo, file)], { cwd: work, env: environment, timeout: 60_000 })
      .then(value => ({ code: 0, out: `${value.stdout}\n${value.stderr}` }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? -1, out: `${error.stdout ?? ''}\n${error.stderr ?? ''}` }));
  }

  it('seed: a refused database ends with 1 and one "[seed] … sqlstate=… error=…" line, no query and no seed user name', async () => {
    const result = await runCli('packages/db/src/seed.ts', { DATABASE_URL: refusedUrl() });
    expect(result.code, 'the seed fails').toBe(1);
    expect(result.out, 'no seed value').not.toMatch(/admin_composite|staff_composite|viewer_composite|composite-(admin|staff|viewer)-pass/);
    expectNothingSecretLogged('the seed CLI', result.out);
    expect(result.out).toMatch(/^\[seed\] composite seeding failed: sqlstate=\w+( code=[0-9A-Z_]+)? error=[A-Za-z][A-Za-z0-9_]*(<-[A-Za-z][A-Za-z0-9_]*)*$/m);
  }, 90_000);

  it('API startup: a refused database at the schema preflight ends with 1 and one "[api] refusing to start" line of codes, no query', async () => {
    const result = await runCli('apps/api/src/server.ts', {
      DATABASE_URL: refusedUrl(), DOCUMENT_STORAGE_DIR: path.join(work, 'documents'), API_PORT: '3690', API_HOST: '127.0.0.1'
    });
    expect(result.code, 'the API does not start, with the code of before').toBe(1);
    expectNothingSecretLogged('the API startup', result.out);
    expect(result.out, 'no stack of the uncaught error').not.toMatch(/to_regclass|__drizzle_migrations|\n\s+at /);
    expect(result.out).toMatch(/^\[api\] refusing to start: the schema preflight could not read the database: sqlstate=\w+( code=[0-9A-Z_]+)? error=[A-Za-z][A-Za-z0-9_]*(<-[A-Za-z][A-Za-z0-9_]*)*$/m);
  }, 90_000);
});
