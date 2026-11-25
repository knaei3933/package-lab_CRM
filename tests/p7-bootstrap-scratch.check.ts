import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDatabase } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';

const execFileAsync = promisify(execFile);
const repo = process.cwd();
const configuredAdminDatabaseUrl = process.env.BOOTSTRAP_SCRATCH_ADMIN_DATABASE_URL;
if (typeof configuredAdminDatabaseUrl !== 'string'
  || !/^postgresql:\/\/[^/@]+:[^/@]+@127\.0\.0\.1:5434\/postgres$/.test(configuredAdminDatabaseUrl)) {
  throw new Error('scratch bootstrap checks require an explicit postgres admin URL on 127.0.0.1:5434');
}
const adminDatabaseUrl: string = configuredAdminDatabaseUrl;
const migratedDb = `kanei_bootstrap_scratch_${process.pid}`;
const unmigratedDb = `kanei_bootstrap_scratch_nomigrate_${process.pid}`;
const rollbackDb = `kanei_bootstrap_scratch_rollback_${process.pid}`;
const commitFailureDb = `kanei_bootstrap_scratch_commit_${process.pid}`;
const username = `scratch-ceo-${process.pid}`;
const cliArguments = (database: string) => [
  `${repo}/scripts/bootstrap-admin.ts`,
  '--confirm-database', database,
  '--login-name', username,
  '--display-name', 'スクラッチ代表'
];

function scratchUrl(name: string) {
  const url = new URL(adminDatabaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

function cliEnv(databaseUrl: string, overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const value: Record<string, string | undefined> = { ...process.env, DATABASE_URL: databaseUrl, ...overrides };
  for (const name of Object.keys(value)) {
    if (name.startsWith('PG') && overrides[name] === undefined) delete value[name];
  }
  return value as NodeJS.ProcessEnv;
}

async function psql(database: string, sql: string) {
  if (database !== 'postgres' && !/^kanei_bootstrap_scratch_/.test(database)) {
    throw new Error(`refusing database target: ${database}`);
  }
  await execFileAsync('docker', [
    'exec', 'kanei-crm-mvp-postgres', 'psql', '-U', 'kanei', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', sql
  ], { timeout: 15_000 });
}

async function runNonTty(database: string, stdoutSuffix = '', env: Record<string, string | undefined> = {}) {
  const command = `set -o pipefail; ${repo}/node_modules/.bin/tsx ${cliArguments(database).map((part) => JSON.stringify(part)).join(' ')} ${stdoutSuffix}`;
  return execFileAsync('bash', ['-c', command], {
    cwd: repo,
    encoding: 'utf8',
    env: cliEnv(scratchUrl(database), env),
    timeout: 30_000
  });
}

function combinedOutput(answer?: { stdout?: string; stderr?: string }) {
  return `${answer?.stdout ?? ''}\n${answer?.stderr ?? ''}`;
}

async function runTty(database: string, env: Record<string, string | undefined> = {}) {
  const command = `${repo}/node_modules/.bin/tsx ${cliArguments(database).map((part) => JSON.stringify(part)).join(' ')}`;
  return execFileAsync('script', ['-qec', command, '/dev/null'], {
    cwd: repo,
    encoding: 'utf8',
    env: cliEnv(scratchUrl(database), env),
    timeout: 30_000
  });
}

async function runCliWithUrl(database: string, databaseUrl: string, env: Record<string, string | undefined> = {}) {
  return execFileAsync(`${repo}/node_modules/.bin/tsx`, cliArguments(database), {
    cwd: repo,
    encoding: 'utf8',
    env: cliEnv(databaseUrl, env),
    timeout: 30_000
  });
}

async function migrateScratch(database: string) {
  await execFileAsync('npx', ['drizzle-kit', 'migrate'], {
    cwd: repo,
    env: cliEnv(scratchUrl(database)),
    timeout: 60_000
  });
}

async function createScratch(name: string) {
  await psql('postgres', `drop database if exists "${name}" with (force)`);
  await psql('postgres', `create database "${name}" template template0 encoding 'UTF8'`);
}

async function dropScratch(name: string) {
  await psql('postgres', `drop database if exists "${name}" with (force)`);
}

async function resetCliRows(database: string) {
  await psql(database, 'truncate table audit_events, sessions, project_assignments, projects, users cascade');
}

async function cliCounts(database: string) {
  const { Client } = await import('pg');
  const client = new Client({ connectionString: scratchUrl(database) });
  await client.connect();
  try {
    const answer = await client.query(
      'select (select count(*)::int from users) as users, (select count(*)::int from audit_events) as audits'
    );
    return answer.rows[0] as { users: number; audits: number };
  } finally {
    await client.end();
  }
}

beforeAll(async () => {
  await Promise.all([
    createScratch(migratedDb), createScratch(unmigratedDb), createScratch(rollbackDb), createScratch(commitFailureDb)
  ]);
  await Promise.all([migrateScratch(migratedDb), migrateScratch(rollbackDb), migrateScratch(commitFailureDb)]);
});

afterAll(async () => {
  await Promise.all([
    dropScratch(migratedDb), dropScratch(unmigratedDb), dropScratch(rollbackDb), dropScratch(commitFailureDb)
  ]);
});

describe('bootstrap admin against isolated scratch databases', () => {
  it('succeeds under a fake TTY, emits one completed line, and permits login', async () => {
    const answer = await runTty(migratedDb);
    // script runs stdout and stderr on one PTY; select the password by its shape.
    const passwordLines = answer.stdout.split(/\r?\n/).filter((line) => /^[A-Za-z0-9_-]{24}$/.test(line));
    expect(passwordLines).toHaveLength(1);
    const password = passwordLines[0];
    if (password === undefined) throw new Error('one-time password stdout was empty');
    expect(combinedOutput(answer)).toContain(`database=${migratedDb}`);
    expect(combinedOutput(answer)).toContain('password=***');

    const { db, pool } = createDatabase(scratchUrl(migratedDb));
    try {
      const app = createApp({ db });
      const login = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username, password })
      });
      expect(login.status).toBe(201);
      expect(login.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    } finally {
      await pool.end();
    }
  });

  it('refuses every redirected stdout before connecting, with neither user nor audit row', async () => {
    const cases = [
      { name: '/dev/full', suffix: '> /dev/full' },
      { name: 'pipe to true', suffix: '| true' },
      { name: 'pipe to head -c0', suffix: '| head -c0' },
      { name: 'closed stdout', suffix: '>&-' }
    ];
    for (const testCase of cases) {
      await resetCliRows(migratedDb);
      let caught: unknown;
      try {
        await runNonTty(migratedDb, testCase.suffix);
      } catch (error) {
        caught = error;
      }
      const failure = caught as { code: number; stderr: string } | undefined;
      expect(failure, testCase.name).toBeDefined();
      expect(failure?.code, testCase.name).toBe(3);
      expect(failure?.stderr, testCase.name).toContain('標準出力が端末ではありません');
      expect(await cliCounts(migratedDb), testCase.name).toEqual({ users: 0, audits: 0 });
    }
  });

  it('reports a terminal password invalid and rolls back when the deferred commit fails', async () => {
    await psql(commitFailureDb, `
      create function kanei_bootstrap_scratch_fail_commit() returns trigger language plpgsql as $$
      begin
        raise exception 'scratch deferred commit test';
      end;
      $$;
      create constraint trigger kanei_bootstrap_scratch_fail_admin_commit
      after insert on users
      deferrable initially deferred
      for each row execute function kanei_bootstrap_scratch_fail_commit();
    `);
    let caught: unknown;
    try {
      await runTty(commitFailureDb);
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string; stdout: string } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.code).toBe(4);
    expect(combinedOutput(failure)).toContain('いま表示された値は無効です');
    expect(await cliCounts(commitFailureDb)).toEqual({ users: 0, audits: 0 });
  });

  it('refuses an unmigrated database with exit code 3 and writes nothing', async () => {
    let caught: unknown;
    try {
      await runTty(unmigratedDb);
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.code).toBe(3);
    expect(combinedOutput(failure)).toContain('no migration ledger');
    const { Client } = await import('pg');
    const client = new Client({ connectionString: scratchUrl(unmigratedDb) });
    await client.connect();
    try {
      const users = await client.query('select to_regclass(\'public.users\') as present');
      expect(users.rows[0]).toEqual({ present: null });
    } finally {
      await client.end();
    }
  });

  it('refuses malformed explicit URLs and PG fallbacks through a child process before connecting', { timeout: 90_000 }, async () => {
    const cases: Array<{ name: string; databaseUrl: string; env?: Record<string, string> }> = [
      { name: 'query host', databaseUrl: `${scratchUrl(migratedDb)}?host=127.0.0.2` },
      { name: 'query closed port', databaseUrl: `${scratchUrl(migratedDb)}?port=3457` },
      { name: 'query user', databaseUrl: `${scratchUrl(migratedDb)}?user=nouser` },
      { name: 'query database', databaseUrl: `${scratchUrl(migratedDb)}?database=other` },
      { name: 'query options', databaseUrl: `${scratchUrl(migratedDb)}?options=-c%20search_path%3Dother` },
      { name: 'empty query', databaseUrl: `${scratchUrl(migratedDb)}?` },
      { name: 'fragment', databaseUrl: `${scratchUrl(migratedDb)}#after` },
      { name: 'missing port', databaseUrl: scratchUrl(migratedDb).replace(':5434', '') },
      {
        name: 'PGPORT with missing port',
        databaseUrl: scratchUrl(migratedDb).replace(':5434', ''),
        env: { PGPORT: '3457' }
      },
      {
        name: 'PGHOST with complete URL',
        databaseUrl: scratchUrl(migratedDb),
        env: { PGHOST: '127.0.0.2' }
      },
      {
        name: 'PGUSER with complete URL',
        databaseUrl: scratchUrl(migratedDb),
        env: { PGUSER: 'nouser' }
      },
      {
        name: 'PGDATABASE with complete URL',
        databaseUrl: scratchUrl(migratedDb),
        env: { PGDATABASE: 'other' }
      }
    ];
    for (const testCase of cases) {
      await resetCliRows(migratedDb);
      let caught: unknown;
      try {
        await runCliWithUrl(migratedDb, testCase.databaseUrl, testCase.env);
      } catch (error) {
        caught = error;
      }
      const failure = caught as { code: number; stderr: string } | undefined;
      expect(failure, testCase.name).toBeDefined();
      expect(failure?.code, testCase.name).toBe(2);
      expect(await cliCounts(migratedDb), testCase.name).toEqual({ users: 0, audits: 0 });
    }

    for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE']) {
      await resetCliRows(migratedDb);
      let caught: unknown;
      try {
        await runCliWithUrl(migratedDb, scratchUrl(migratedDb), { [name]: 'operator-unwanted-value' });
      } catch (error) {
        caught = error;
      }
      const failure = caught as { code: number; stderr: string } | undefined;
      expect(failure, `PG environment ${name}`).toBeDefined();
      expect(failure?.code, `PG environment ${name}`).toBe(2);
      expect(await cliCounts(migratedDb), `PG environment ${name}`).toEqual({ users: 0, audits: 0 });
    }
  });

  it('rejects malformed URL shapes including whitespace, sockets, and slash database names', async () => {
    const missingPort = new URL(scratchUrl(migratedDb));
    missingPort.port = '';
    const missingHostDatabaseUrl = scratchUrl(migratedDb).replace('127.0.0.1', '');
    const missingUser = new URL(scratchUrl(migratedDb));
    missingUser.username = '';
    const cases = [
      { name: 'leading whitespace', databaseUrl: ` ${scratchUrl(migratedDb)}` },
      { name: 'trailing whitespace', databaseUrl: `${scratchUrl(migratedDb)} ` },
      { name: 'socket host', databaseUrl: scratchUrl(migratedDb).replace('127.0.0.1', '%2Fvar%2Frun') },
      { name: 'slash database', databaseUrl: `${scratchUrl(migratedDb)}/other` },
      { name: 'encoded slash database', databaseUrl: scratchUrl(migratedDb).replace(/\/[^/]+$/, '/%2F') },
      { name: 'no port', databaseUrl: missingPort.toString() },
      { name: 'no host', databaseUrl: missingHostDatabaseUrl },
      { name: 'no user', databaseUrl: missingUser.toString() }
    ];
    for (const testCase of cases) {
      await resetCliRows(migratedDb);
      let caught: unknown;
      try {
        await runCliWithUrl(migratedDb, testCase.databaseUrl);
      } catch (error) {
        caught = error;
      }
      const failure = caught as { code: number } | undefined;
      expect(failure, testCase.name).toBeDefined();
      expect(failure?.code, testCase.name).toBe(2);
      expect(await cliCounts(migratedDb), testCase.name).toEqual({ users: 0, audits: 0 });
    }
  });

  it('uses usage exit code 2 when DATABASE_URL is absent', async () => {
    let caught: unknown;
    try {
      await runNonTty(migratedDb, '', { DATABASE_URL: undefined });
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure?.code).toBe(2);
    expect(failure?.stderr).toContain('DATABASE_URL が指定されていません');
  });

  it('rolls back after an audit-write failure and exits with the database failure code', async () => {
    await psql(rollbackDb, `
      create function kanei_bootstrap_scratch_fail_audit() returns trigger language plpgsql as $$
      begin
        raise exception 'scratch rollback test';
      end;
      $$;
      create trigger kanei_bootstrap_scratch_fail_audit_insert
      before insert on audit_events
      for each row when (new.action = 'ADMIN_BOOTSTRAPPED')
      execute function kanei_bootstrap_scratch_fail_audit();
    `);
    let caught: unknown;
    try {
      await runTty(rollbackDb);
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.code).toBe(4);
    expect(combinedOutput(failure)).toContain('DB 操作に失敗しました');
    expect(await cliCounts(rollbackDb)).toEqual({ users: 0, audits: 0 });
  });
});
