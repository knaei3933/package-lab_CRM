/**
 * p7/sigterm5 items 4, 5 and 7: how a database error is logged (never its message, query or bound values).
 * Every console.error / console.warn / console.log call and every process.stderr / process.stdout write of the code under test is
 * captured; the fixed probe values must not appear in any of them. Nothing here writes to a database: the failures come from a
 * query on a table that does not exist (on the isolated test database) and from a closed local port.
 */
import { format } from 'node:util';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDatabase } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';

const testUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(testUrl)) {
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
