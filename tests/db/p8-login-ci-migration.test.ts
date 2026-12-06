/**
 * p8/login-ci 0036 on scratch databases only. Every database this file creates
 * is named kanei_crm_mvp_migration_p8ci_* on the test server and is dropped in
 * afterAll; kanei_crm_mvp_test_* itself is only used to derive the connection.
 *
 * Covers: an upgrade from 0035 whose rows already overlap stops with 0036's
 * own message, records nothing and renames nothing (users by letter case,
 * accounts by full-width / half-width form within a role); once a person
 * renames one row of each group, the same run applies 0036; rows that only
 * share a name across roles, or differ in more than case / width, never stop it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { cp, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isIsolatedTestDatabaseUrl } from '../setup.js';

const { Pool } = pg;
const SCRATCH_PREFIX = 'kanei_crm_mvp_migration_p8ci_';

const sourceUrl = (() => {
  const url = new URL(process.env.DATABASE_URL!);
  if (!isIsolatedTestDatabaseUrl(url.toString())) {
    throw new Error('p8 login-ci migration tests require an isolated kanei_crm_mvp_test database');
  }
  return url.toString();
})();

function urlFor(database: string): string {
  const url = new URL(sourceUrl);
  url.pathname = `/${database}`;
  return url.toString();
}

const createdDatabases: string[] = [];
const openPools: pg.Pool[] = [];
let tempRoot = '';
let fullFolder = '';
let through0035Folder = '';

async function createScratchDatabase(suffix: string): Promise<pg.Pool> {
  const name = `${SCRATCH_PREFIX}${suffix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  if (!name.startsWith(SCRATCH_PREFIX) || !/^[a-z0-9_]+$/.test(name) || name.length > 63) {
    throw new Error(`refusing scratch database name ${name}`);
  }
  const admin = new Pool({ connectionString: urlFor('postgres') });
  try {
    await admin.query(`create database "${name}"`);
    createdDatabases.push(name);
  } finally {
    await admin.end();
  }
  const pool = new Pool({ connectionString: urlFor(name), max: 2 });
  openPools.push(pool);
  return pool;
}

async function dropScratchDatabase(name: string): Promise<void> {
  if (!name.startsWith(SCRATCH_PREFIX)) throw new Error(`refusing to drop ${name}`);
  const admin = new Pool({ connectionString: urlFor('postgres') });
  try {
    await admin.query(`drop database if exists "${name}" with (force)`);
  } finally {
    await admin.end();
  }
}

async function copyMigrations(target: string): Promise<void> {
  await cp(path.resolve(process.cwd(), 'packages/db/drizzle'), target, {
    recursive: true, filter: (candidate) => !candidate.split(path.sep).includes('.omc')
  });
}

async function migrationCount(pool: pg.Pool): Promise<number> {
  return (await pool.query('select count(*)::int as n from drizzle.__drizzle_migrations')).rows[0].n as number;
}

async function migrationError(pool: pg.Pool): Promise<{ message: string; code?: string }> {
  try {
    await migrate(drizzle(pool), { migrationsFolder: fullFolder });
  } catch (error) {
    let current: unknown = error;
    while (current && typeof current === 'object') {
      const candidate = current as { message?: string; code?: string; cause?: unknown };
      if (typeof candidate.code === 'string') return { message: candidate.message ?? '', code: candidate.code };
      current = candidate.cause;
    }
    return { message: String(error) };
  }
  return { message: 'no error' };
}

const indexNames = async (pool: pg.Pool) => (await pool.query(
  `select indexname from pg_indexes where indexname in ('users_username_lower_unique', 'accounts_role_name_nfkc_unique') order by indexname`
)).rows.map((row) => row.indexname as string);

async function addUser(pool: pg.Pool, username: string): Promise<string> {
  const id = randomUUID();
  await pool.query(`insert into users (id, username, password_hash, display_name, role) values ($1, $2, 'not-a-login-hash', '合成移行P8CI', 'staff')`, [id, username]);
  return id;
}

async function addAccount(pool: pg.Pool, name: string, role: string, deleted = false): Promise<string> {
  const id = randomUUID();
  await pool.query(`insert into accounts (id, name, role, deleted_at) values ($1, $2, $3::account_role, ${deleted ? 'now()' : 'null'})`, [id, name, role]);
  return id;
}

beforeAll(async () => {
  tempRoot = await mkdtemp(path.join(tmpdir(), 'kanei-p8ci-migration-'));
  fullFolder = path.join(tempRoot, 'full');
  through0035Folder = path.join(tempRoot, 'through-0035');
  await copyMigrations(fullFolder);
  await copyMigrations(through0035Folder);
  const journalPath = path.join(through0035Folder, 'meta/_journal.json');
  const journal = JSON.parse(await readFile(journalPath, 'utf8')) as { entries: Array<{ idx: number }> };
  journal.entries = journal.entries.filter((entry) => entry.idx <= 35);
  await writeFile(journalPath, JSON.stringify(journal, null, 2));
});

afterAll(async () => {
  for (const pool of openPools) await pool.end().catch(() => undefined);
  for (const name of createdDatabases) await dropScratchDatabase(name);
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

describe('0036 on a database whose login names overlap by letter case', () => {
  let pool: pg.Pool;
  let lowerId = '';
  let upperId = '';

  beforeAll(async () => {
    pool = await createScratchDatabase('users');
    await migrate(drizzle(pool), { migrationsFolder: through0035Folder });
    lowerId = await addUser(pool, 'tanaka');
    upperId = await addUser(pool, 'Tanaka');
    await addUser(pool, 'tanaka2');
  });

  it('starts from 36 migrations with both rows in place (0035 allowed the overlap)', async () => {
    expect(await migrationCount(pool)).toBe(36);
    expect((await pool.query(`select count(*)::int as n from users where lower(username) = 'tanaka'`)).rows[0].n).toBe(2);
  });

  it('stops with 0036\'s own message, records nothing, adds no index and renames nothing', async () => {
    const error = await migrationError(pool);
    expect(error.code).toBe('23505');
    expect(error.message).toBe('0036 stopped: 1 login name group(s) in users differ only in letter case');
    expect(await migrationCount(pool)).toBe(36);
    expect(await indexNames(pool)).toEqual([]);
    const { rows } = await pool.query('select id, username from users where id = any($1::uuid[]) order by username', [[lowerId, upperId]]);
    expect(rows).toEqual([{ id: upperId, username: 'Tanaka' }, { id: lowerId, username: 'tanaka' }]);
  });

  it('applies 0036 once a person renames one of them, and from then on the database refuses the overlap', async () => {
    await pool.query(`update users set username = 'tanaka_old' where id = $1`, [upperId]);
    await migrate(drizzle(pool), { migrationsFolder: fullFolder });
    expect(await migrationCount(pool)).toBe(37);
    expect(await indexNames(pool)).toEqual(['accounts_role_name_nfkc_unique', 'users_username_lower_unique']);
    await expect(addUser(pool, 'TANAKA')).rejects.toMatchObject({ code: '23505', constraint: 'users_username_lower_unique' });
  });
});

describe('0036 on a database whose partner names overlap by full-width / half-width form', () => {
  let pool: pg.Pool;
  let fullWidthId = '';

  beforeAll(async () => {
    pool = await createScratchDatabase('accounts');
    await migrate(drizzle(pool), { migrationsFolder: through0035Folder });
    await addAccount(pool, '合成顧客A', 'end_customer');
    // A soft-deleted row counts, as it does for the older exact-name constraint.
    fullWidthId = await addAccount(pool, '合成顧客Ａ', 'end_customer', true);
    await addAccount(pool, 'ｺﾞｳｾｲ製作所', 'maker');
    await addAccount(pool, 'ゴウセイ製作所', 'maker');
    // Not overlaps: the same name under another role, and a different letter case.
    await addAccount(pool, '合成顧客A', 'maker');
    await addAccount(pool, '合成顧客a', 'end_customer');
  });

  it('stops with 0036\'s own message naming two groups, and records nothing', async () => {
    const error = await migrationError(pool);
    expect(error.code).toBe('23505');
    expect(error.message).toBe('0036 stopped: 2 partner name group(s) in accounts differ only in full-width / half-width form');
    expect(await migrationCount(pool)).toBe(36);
    expect(await indexNames(pool)).toEqual([]);
    expect((await pool.query('select name from accounts where id = $1', [fullWidthId])).rows[0].name).toBe('合成顧客Ａ');
  });

  it('still stops while one group remains, and applies once both are renamed', async () => {
    await pool.query(`update accounts set name = '合成顧客Ａ（旧）' where id = $1`, [fullWidthId]);
    const error = await migrationError(pool);
    expect(error.message).toBe('0036 stopped: 1 partner name group(s) in accounts differ only in full-width / half-width form');
    expect(await migrationCount(pool)).toBe(36);
    await pool.query(`update accounts set name = 'ゴウセイ製作所（第二）' where name = 'ゴウセイ製作所'`);
    await migrate(drizzle(pool), { migrationsFolder: fullFolder });
    expect(await migrationCount(pool)).toBe(37);
    await expect(addAccount(pool, 'ｺﾞｳｾｲ製作所（第二）', 'maker')).rejects.toMatchObject({ code: '23505', constraint: 'accounts_role_name_nfkc_unique' });
  });
});
