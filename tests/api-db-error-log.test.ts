/**
 * p7/sigterm4 item 8 (p7-sigterm3-accept, out of scope note): when the database was down, the API's log line was
 * `[api] DB_UNAVAILABLE: Failed query: <sql> params: <values>` — drizzle's error message carries the query text and its bound
 * values, here the session lookup's `sessions.token_hash` (64 hex characters, a secret of the session). Queries of login, sessions
 * and customers (addresses, phone numbers) bind personal data and secrets the same way. A database error is now logged by its
 * classification, its SQLSTATE and the names of the errors only; the answer body is unchanged.
 *
 * Every console.error / console.warn / console.log call and every process.stderr / process.stdout write of the API code under test is
 * captured; the fixed probe values (a session token and its hash, a mail address, a phone number, an address, a password) must not
 * appear in any of them. Nothing here writes to a database: the refused database is a closed local port, the timeout runs one
 * pg_sleep on the isolated test database, and the other failures come from queries that fail before they change anything.
 */
import { createHash } from 'node:crypto';
import net from 'node:net';
import { format } from 'node:util';
import { sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import pg from 'pg';
import { createDatabase } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';
import { ERROR_MESSAGES_JA } from '../apps/api/src/error-codes.js';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const testUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(testUrl)) {
  throw new Error('api-db-error-log tests require kanei_crm_mvp_test');
}

// Fixed probe values: none of them may reach a log line.
const PROBE_TOKEN = 'probe-session-token-p7-sigterm4-item8';
const PROBE_TOKEN_HASH = createHash('sha256').update(PROBE_TOKEN, 'utf8').digest('hex');
const PROBE_MAIL = 'probe.person.item8@example.invalid';
const PROBE_PHONE = '03-5555-0188';
const PROBE_ADDRESS = '東京都千代田区プローブ町1-2-3';
const PROBE_PASSWORD = 'probe-password-item8-Zx9';
const PROBES = { token: PROBE_TOKEN, tokenHash: PROBE_TOKEN_HASH, mail: PROBE_MAIL, phone: PROBE_PHONE, address: PROBE_ADDRESS, password: PROBE_PASSWORD };

let closedPort = 0;
const pools: Array<{ end: () => Promise<void> }> = [];
let lines: string[] = [];

beforeAll(async () => {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', () => resolve()));
  closedPort = (probe.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
});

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

/** No probe value, no long hex run and no query text in anything logged. */
function expectNothingSecretLogged(what: string) {
  const text = lines.join('\n');
  for (const [name, value] of Object.entries(PROBES)) {
    expect(text.includes(value), `${what}: the ${name} is not in the log`).toBe(false);
  }
  expect(text, `${what}: no 32+ hex characters in the log`).not.toMatch(/[0-9a-f]{32,}/i);
  expect(text, `${what}: no query text in the log`).not.toMatch(/Failed query|params:|select |insert into|token_hash/i);
}

/** A db whose every query rejects with `failure` (the shape p0-server-outage uses for DB_TIMEOUT). */
function rejectingDb(failure: unknown) {
  const chain: any = new Proxy(() => chain, {
    get: (_target, prop) => (prop === 'then'
      ? (_resolve: unknown, reject: (error: unknown) => void) => reject(failure)
      : () => chain)
  });
  return new Proxy({}, { get: () => () => chain }) as any;
}

function refusedDatabase() {
  const url = new URL(testUrl);
  url.port = String(closedPort);
  url.pathname = '/none';
  const { db, pool } = createDatabase(url.toString(), { connectionTimeoutMillis: 300 });
  pools.push(pool);
  return { db, pool };
}

/** The drizzle error of a query that binds the probe values, against the refused database. */
async function refusedQueryError() {
  const { db } = refusedDatabase();
  const failure = await db.execute(sql`select ${PROBE_TOKEN_HASH}::text as h, ${PROBE_MAIL}::text as m, ${PROBE_PHONE}::text as p, ${PROBE_ADDRESS}::text as a`)
    .then(() => null, (error: unknown) => error);
  expect(failure, 'the query against the refused database failed').not.toBeNull();
  // the error itself does carry them (this is what used to be logged)
  expect(String((failure as Error).message)).toContain(PROBE_MAIL);
  return failure;
}

describe('a database error is logged without the query and its bound values (p7/sigterm4 item 8)', () => {
  it('a refused database: /api/me with a session cookie answers 503 DB_UNAVAILABLE as before, and logs no token hash', async () => {
    const { db } = refusedDatabase();
    const app = createApp({ db, port: 3096 });
    const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${PROBE_TOKEN}` } });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: ERROR_MESSAGES_JA.DB_UNAVAILABLE, code: 'DB_UNAVAILABLE' });
    expectNothingSecretLogged('/api/me on a refused database');
    expect(lines.join('\n'), 'the outage is still logged, with its classification').toMatch(/\[api\] DB_UNAVAILABLE /);
  });

  it('a refused database: a login answers 503 DB_UNAVAILABLE and logs neither the name nor the password', async () => {
    const { db } = refusedDatabase();
    const app = createApp({ db, port: 3096, loginTimeoutMs: 5_000 });
    const response = await app.request('/api/auth/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: PROBE_MAIL, password: PROBE_PASSWORD })
    });
    expect(response.status).toBe(503);
    expect(((await response.json()) as { code: string }).code).toBe('DB_UNAVAILABLE');
    expectNothingSecretLogged('login on a refused database');
  });

  it('a query binding a hash, a mail address, a phone number and an address fails at a refused database: the log line has the class, SQLSTATE and error names only', async () => {
    const failure = await refusedQueryError();
    lines = [];
    const app = createApp({ db: rejectingDb(failure) });
    const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${PROBE_TOKEN}` } });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: ERROR_MESSAGES_JA.DB_UNAVAILABLE, code: 'DB_UNAVAILABLE' });
    expectNothingSecretLogged('a refused query with personal values');
    const logged = lines.filter(line => line.includes('[api] DB_UNAVAILABLE'));
    expect(logged, 'one outage line').toHaveLength(1);
    // p7/sigterm5 item 7: a refused connection has no SQLSTATE (no server answered); its socket code is code=, not sqlstate=
    expect(logged[0]).toMatch(/^\[api\] DB_UNAVAILABLE sqlstate=none code=[0-9A-Z_]+ error=[A-Za-z][A-Za-z0-9_]*(<-[A-Za-z][A-Za-z0-9_]*)*$/);
  });

  it('a statement cancelled by statement_timeout (DB_TIMEOUT) with the probe values bound: 503 DB_TIMEOUT, SQLSTATE 57014, no values logged', async () => {
    const { db, pool } = createDatabase(testUrl, { statementTimeoutMs: 150 });
    pools.push(pool);
    const failure = await db.execute(sql`select pg_sleep(1), ${PROBE_TOKEN_HASH}::text, ${PROBE_MAIL}::text, ${PROBE_PHONE}::text`)
      .then(() => null, (error: unknown) => error);
    expect(failure, 'the slow query was cancelled').not.toBeNull();
    lines = [];
    const app = createApp({ db: rejectingDb(failure) });
    const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${PROBE_TOKEN}` } });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: ERROR_MESSAGES_JA.DB_TIMEOUT, code: 'DB_TIMEOUT' });
    expectNothingSecretLogged('a cancelled query with personal values');
    expect(lines.join('\n')).toMatch(/\[api\] DB_TIMEOUT sqlstate=57014 error=/);
  });

  it('another database error (an unknown table, 42P01) answered 500: logged by SQLSTATE and names, not the query and values', async () => {
    const { db, pool } = createDatabase(testUrl);
    pools.push(pool);
    const failure = await db.execute(sql`select * from p7_sigterm4_no_such_table where mail = ${PROBE_MAIL} and phone = ${PROBE_PHONE}`)
      .then(() => null, (error: unknown) => error);
    expect(failure, 'the query failed').not.toBeNull();
    lines = [];
    const app = createApp({ db: rejectingDb(failure) });
    const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${PROBE_TOKEN}` } });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: 'サーバーエラーが発生しました', code: 'INTERNAL_ERROR' });
    expectNothingSecretLogged('an unknown-table query with personal values');
    expect(lines.join('\n')).toMatch(/\[api\] INTERNAL_ERROR database sqlstate=42P01 error=/);
  });

  it('an idle pool client error is logged by SQLSTATE and name, not its message', async () => {
    const { pool } = refusedDatabase();
    lines = [];
    // p7/sigterm5 item 7: a SQLSTATE is written only for an error the server sent (pg's DatabaseError, as for an admin shutdown)
    pool.emit('error', Object.assign(new pg.DatabaseError(`terminating connection; key=${PROBE_TOKEN_HASH} mail=${PROBE_MAIL}`, 0, 'error'), { code: '57P01' }));
    expectNothingSecretLogged('an idle client error');
    expect(lines.join('\n')).toMatch(/\[db\] idle client error: sqlstate=57P01 error=DatabaseError$/m);
  });
});
