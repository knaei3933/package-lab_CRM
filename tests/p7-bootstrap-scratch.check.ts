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
const adminUrl = new URL(adminDatabaseUrl);
const migratedDb = `kanei_bootstrap_scratch_${process.pid}`;
const unmigratedDb = `kanei_bootstrap_scratch_nomigrate_${process.pid}`;
const rollbackDb = `kanei_bootstrap_scratch_rollback_${process.pid}`;

function scratchUrl(name: string) {
  const url = new URL(adminDatabaseUrl);
  url.pathname = `/${name}`;
  return url.toString();
}

async function psql(database: string, sql: string) {
  if (database !== 'postgres' && !/^kanei_bootstrap_scratch_/.test(database)) {
    throw new Error(`refusing database target: ${database}`);
  }
  await execFileAsync('docker', [
    'exec', 'kanei-crm-mvp-postgres', 'psql', '-U', 'kanei', '-d', database, '-v', 'ON_ERROR_STOP=1', '-c', sql
  ], { timeout: 15_000 });
}

async function runCli(database: string, extraArguments: string[] = []) {
  return execFileAsync(`${repo}/node_modules/.bin/tsx`, [
    `${repo}/scripts/bootstrap-admin.ts`,
    '--confirm-database', database,
    '--login-name', `scratch-ceo-${process.pid}`,
    '--display-name', 'スクラッチ代表',
    '--allow-stdout-redirect',
    ...extraArguments
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: scratchUrl(database) },
    timeout: 30_000
  });
}

async function runCliWithEnv(database: string, env: Record<string, string | undefined>) {
  return execFileAsync(`${repo}/node_modules/.bin/tsx`, [
    `${repo}/scripts/bootstrap-admin.ts`,
    '--confirm-database', database,
    '--login-name', `scratch-ceo-${process.pid}`,
    '--display-name', 'スクラッチ代表',
    '--allow-stdout-redirect'
  ], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 30_000
  });
}

async function migrateScratch(database: string) {
  await execFileAsync('npx', ['drizzle-kit', 'migrate'], {
    cwd: repo,
    env: { ...process.env, DATABASE_URL: scratchUrl(database) },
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

beforeAll(async () => {
  await Promise.all([createScratch(migratedDb), createScratch(unmigratedDb), createScratch(rollbackDb)]);
  await Promise.all([migrateScratch(migratedDb), migrateScratch(rollbackDb)]);
});

afterAll(async () => {
  await Promise.all([dropScratch(migratedDb), dropScratch(unmigratedDb), dropScratch(rollbackDb)]);
});

describe('bootstrap admin against isolated scratch databases', () => {
  it('succeeds on a migrated empty database, emits only the password on stdout, and permits login', async () => {
    const answer = await runCli(migratedDb);
    // Promisified execFile resolves only for exit code 0.
    const stdoutLines = answer.stdout.trim().split('\n');
    expect(stdoutLines).toHaveLength(1);
    const password = stdoutLines[0];
    expect(password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(answer.stderr).toContain(`database=${migratedDb}`);
    expect(answer.stderr).toContain('password=***');
    expect(answer.stderr).not.toContain(password);

    const { db, pool } = createDatabase(scratchUrl(migratedDb));
    try {
      const app = createApp({ db });
      const login = await app.request('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: `scratch-ceo-${process.pid}`, password })
      });
      expect(login.status).toBe(201);
      expect(login.headers.get('set-cookie')).toContain(`${SESSION_COOKIE}=`);
    } finally {
      await pool.end();
    }
  });

  it('refuses an unmigrated database with exit code 3 and writes nothing', async () => {
    let caught: unknown;
    try {
      await runCli(unmigratedDb);
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.code).toBe(3);
    expect(failure?.stderr).toContain('no migration ledger');
    const client = new (await import('pg')).Client({ connectionString: scratchUrl(unmigratedDb) });
    await client.connect();
    try {
      const users = await client.query('select to_regclass(\'public.users\') as present');
      expect(users.rows[0]).toEqual({ present: null });
    } finally {
      await client.end();
    }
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
      await runCli(rollbackDb);
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure).toBeDefined();
    expect(failure?.code).toBe(4);
    expect(failure?.stderr).toContain('DB 操作に失敗しました');
    const client = new (await import('pg')).Client({ connectionString: scratchUrl(rollbackDb) });
    await client.connect();
    try {
      const counts = await client.query(
        'select (select count(*)::int from users) as users, (select count(*)::int from audit_events) as audits'
      );
      expect(counts.rows[0]).toEqual({ users: 0, audits: 0 });
    } finally {
      await client.end();
    }
  });

  it('uses usage exit code 2 when DATABASE_URL is absent', async () => {
    let caught: unknown;
    try {
      await runCliWithEnv(migratedDb, { DATABASE_URL: undefined });
    } catch (error) {
      caught = error;
    }
    const failure = caught as { code: number; stderr: string } | undefined;
    expect(failure?.code).toBe(2);
    expect(failure?.stderr).toContain('DATABASE_URL が指定されていません');
  });
});
