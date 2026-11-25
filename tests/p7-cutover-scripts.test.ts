import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const repo = process.cwd();
const cutover = path.join(repo, 'scripts/nas-cutover.sh');
const rollback = path.join(repo, 'scripts/nas-cutover-rollback.sh');
const health = path.join(repo, 'scripts/nas-cutover-health.sh');
const scratchDb = 'kanei_crm_p7cutover_20261125';
const restoreDb = 'kanei_restore_drill_p7cutover_test';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required before test module loading');
const secretsToLeak = [new URL(process.env.DATABASE_URL).password, 'postgresql://'].filter(Boolean) as string[];

const testUrl = () => {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
  const url = new URL(process.env.DATABASE_URL);
  if (url.search) throw new Error('DATABASE_URL must not contain a query in these tests');
  return url;
};
const databaseUrl = (name: string) => {
  const url = testUrl();
  url.pathname = `/${name}`;
  return url.toString();
};
const syntheticUrl = () => databaseUrl(scratchDb);
const identifier = (name: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) throw new Error(`unsafe database identifier: ${name}`);
  return `"${name}"`;
};

function baseEnv(extra: Record<string, string> = {}, targetUrl = syntheticUrl()): NodeJS.ProcessEnv {
  const root = extra.__root!;
  const target = new URL(targetUrl);
  return {
    ...process.env,
    DATABASE_URL: targetUrl,
    CUTOVER_TARGET_DB: decodeURIComponent(target.pathname.slice(1)),
    DOCUMENT_STORAGE_DIR: path.join(root, 'documents'),
    BACKUP_ROOT: path.join(root, 'backup-primary'),
    BACKUP_SECONDARY_ROOT: path.join(root, 'backup-secondary'),
    BACKUP_STATE_DIR: path.join(root, 'backup-state'),
    CUTOVER_REPORT_DIR: path.join(root, 'report'),
    CUTOVER_MIN_FREE_MB: '1',
    ...extra,
    __root: undefined
  };
}

function prepareFakeCutover(root: string) {
  for (const name of ['documents', 'backup-primary', 'backup-secondary', 'backup-state', 'report']) {
    mkdirSync(path.join(root, name), { recursive: true, mode: 0o700 });
  }
  writeFileSync(path.join(root, 'backup-state/last-success.json'), '{}\n', { mode: 0o600 });
}

async function snapshot(root: string) {
  const values: Record<string, string> = {};
  const walk = (relative = '') => {
    const absolute = path.join(root, relative);
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const child = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(child);
      else values[child] = createHash('sha256').update(readFileSync(path.join(root, child))).digest('hex');
    }
  };
  walk();
  return values;
}

async function createScratch() {
  const adminUrl = testUrl();
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(`drop database if exists ${identifier(scratchDb)} with (force)`);
    await client.query(`create database ${identifier(scratchDb)} template template0 encoding 'UTF8'`);
  } finally {
    await client.end();
  }
}

async function dropScratch() {
  const adminUrl = testUrl();
  adminUrl.pathname = '/postgres';
  const client = new pg.Client({ connectionString: adminUrl.toString() });
  await client.connect();
  try {
    await client.query(`drop database if exists ${identifier(scratchDb)} with (force)`);
  } finally {
    await client.end();
  }
}

async function ledgerRows(connectionString: string) {
  const client = new pg.Client({ connectionString });
  await client.connect();
  try {
    const result = await client.query('select hash, created_at::text as "createdAt" from drizzle.__drizzle_migrations order by id');
    return result.rows as Array<{ hash: string; createdAt: string }>;
  } finally {
    await client.end();
  }
}

let root = '';

beforeAll(async () => {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL! });
  await client.connect();
  try {
    const before = await client.query('select count(*)::int as n from drizzle.__drizzle_migrations');
    expect(before.rows[0]?.n).toBe(35);
  } finally {
    await client.end();
  }
  await createScratch();
  root = await (await import('node:fs/promises')).mkdtemp(path.join(tmpdir(), 'kanei-cutover-scripts-'));
});

afterAll(async () => {
  await dropScratch();
  if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL! });
  await client.connect();
  try {
    const after = await client.query('select count(*)::int as n from drizzle.__drizzle_migrations');
    expect(after.rows[0]?.n).toBe(35);
  } finally {
    await client.end();
  }
});

describe('NAS cutover scripts', () => {
  it('keeps a full DRYRUN read-only and free of connection material', async () => {
    const work = path.join(root, 'dryrun');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    prepareFakeCutover(work);
    const before = await snapshot(work);
    const result = await execFileAsync(cutover, ['full'], { cwd: repo, env: baseEnv({ __root: work }) });
    const output = `${result.stdout}\n${result.stderr}`;
    expect(result.stdout).toContain('DRYRUN passed; no state was changed');
    expect(output).toContain(`target_database=${scratchDb}`);
    for (const secret of secretsToLeak) expect(output).not.toContain(secret);
    expect(await snapshot(work)).toEqual(before);
  }, 15_000);

  it('fails closed on a missing destination name', async () => {
    const work = path.join(root, 'missing');
    prepareFakeCutover(work);
    const env = baseEnv({ __root: work });
    delete env.CUTOVER_TARGET_DB;
    await expect(execFileAsync(cutover, ['full'], { cwd: repo, env }))
      .rejects.toThrow(/missing environment variable: CUTOVER_TARGET_DB/);
  });

  it.each([
    ['demo database', 'kanei_crm_mvp'],
    ['shared test database', 'kanei_crm_mvp_test']
  ])('refuses the %s', async (_title, database) => {
    const work = path.join(root, `protected-${database}`);
    prepareFakeCutover(work);
    await expect(execFileAsync(cutover, ['full'], { cwd: repo, env: baseEnv({ __root: work }, databaseUrl(database)) }))
      .rejects.toThrow(/refusing protected destination database/);
  });

  it('rejects database URLs that carry a query', async () => {
    const work = path.join(root, 'query');
    prepareFakeCutover(work);
    const url = `${syntheticUrl()}?sslmode=disable`;
    await expect(execFileAsync(cutover, ['full'], { cwd: repo, env: baseEnv({ __root: work }, url) }))
      .rejects.toThrow(/must not contain a query/);
  });

  it('does not enter the apply path without --apply and matching confirmation', async () => {
    const work = path.join(root, 'confirm');
    prepareFakeCutover(work);
    await expect(execFileAsync(cutover, ['full', '--apply'], { cwd: repo, env: baseEnv({ __root: work }) }))
      .rejects.toThrow(/confirmation database name does not match/);
    await expect(execFileAsync(cutover, ['full', '--apply', '--confirm-db', 'not-the-target'], { cwd: repo, env: baseEnv({ __root: work }) }))
      .rejects.toThrow(/confirmation database name does not match/);
    expect(existsSync(path.join(work, 'report/schema-preflight.json'))).toBe(false);
  });

  it('applies migrations only to the confirmed scratch destination and verifies 35 rows', async () => {
    const work = path.join(root, 'apply');
    prepareFakeCutover(work);
    const result = await execFileAsync(cutover, ['migrate', '--apply', '--confirm-db', scratchDb], {
      cwd: repo,
      env: baseEnv({ __root: work }),
      timeout: 60_000
    });
    const output = `${result.stdout}\n${result.stderr}`;
    for (const secret of secretsToLeak) expect(output).not.toContain(secret);
    const rows = await ledgerRows(databaseUrl(scratchDb));
    expect(rows).toHaveLength(35);
    const reports = readdirSync(path.join(work, 'report')).filter(name => name.startsWith('schema-preflight-'));
    expect(reports).toHaveLength(1);
    const report = JSON.parse(readFileSync(path.join(work, 'report', reports[0]!), 'utf8'));
    expect(report).toMatchObject({ target: scratchDb, ok: true, applied: 35, required: 35 });
  }, 70_000);

  it('requires API health to contain status ok and database ok', async () => {
    let wantedDown = false;
    const server: Server = createServer((request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/api-health') {
        response.end(JSON.stringify({ status: 'ok', app: 'api', db: wantedDown ? 'down' : 'ok' }));
      } else {
        response.end(JSON.stringify({ status: 'ok', app: 'web' }));
      }
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('test server address unavailable');
    const base = `http://127.0.0.1:${address.port}`;
    const work = path.join(root, 'health');
    mkdirSync(work, { recursive: true, mode: 0o700 });
    const report = path.join(work, 'health.json');
    const env = {
      ...process.env,
      CUTOVER_API_HEALTH_URL: `${base}/api-health`,
      CUTOVER_WEB_HEALTH_URL: `${base}/web-health`,
      CUTOVER_PUBLIC_HEALTH_URL: `${base}/web-health`,
      CUTOVER_HEALTH_TIMEOUT_MS: '2000',
      CUTOVER_HEALTH_REPORT: report
    };
    try {
      const passed = await execFileAsync(health, [], { cwd: repo, env });
      expect(passed.stdout).toContain('health ok label=api');
      const value = JSON.parse(readFileSync(report, 'utf8'));
      expect(value.passed).toBe(true);
      expect(value.results).toHaveLength(3);
      wantedDown = true;
      await expect(execFileAsync(health, [], { cwd: repo, env })).rejects.toThrow();
      const failed = JSON.parse(readFileSync(report, 'utf8'));
      expect(failed.passed).toBe(false);
      expect(failed.results[0]?.database_state).toBe('down');
    } finally {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    }
  }, 15_000);

  it('keeps a documents rollback DRYRUN unchanged', async () => {
    const work = path.join(root, 'rollback-dryrun');
    const current = path.join(work, 'documents');
    const backup = path.join(work, 'documents-before');
    const report = path.join(work, 'report');
    mkdirSync(current, { recursive: true, mode: 0o700 });
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    mkdirSync(report, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(current, 'new.txt'), 'new');
    writeFileSync(path.join(backup, 'old.txt'), 'old');
    const before = await snapshot(work);
    const result = await execFileAsync(rollback, ['documents'], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: syntheticUrl(),
        CUTOVER_TARGET_DB: scratchDb,
        DOCUMENT_STORAGE_DIR: current,
        CUTOVER_DOCUMENT_BACKUP_DIR: backup,
        CUTOVER_ROLLBACK_REPORT_DIR: report
      }
    });
    expect(result.stdout).toContain('DRYRUN passed; no state was changed');
    expect(await snapshot(work)).toEqual(before);
  });

  it('rejects a rollback apply when the typed document path differs', async () => {
    const work = path.join(root, 'rollback-confirm');
    const current = path.join(work, 'documents');
    const backup = path.join(work, 'documents-before');
    const report = path.join(work, 'report');
    mkdirSync(current, { recursive: true, mode: 0o700 });
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    mkdirSync(report, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(current, 'new.txt'), 'new');
    writeFileSync(path.join(backup, 'old.txt'), 'old');
    const before = await snapshot(work);
    await expect(execFileAsync(rollback, ['documents', '--apply', '--confirm-path', `${current}-wrong`], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: syntheticUrl(),
        CUTOVER_TARGET_DB: scratchDb,
        DOCUMENT_STORAGE_DIR: current,
        CUTOVER_DOCUMENT_BACKUP_DIR: backup,
        CUTOVER_ROLLBACK_REPORT_DIR: report
      }
    })).rejects.toThrow(/confirmation document path does not match/);
    expect(await snapshot(work)).toEqual(before);
  });

  it('swaps only the confirmed local test document paths and preserves the current copy', async () => {
    const work = path.join(root, 'rollback-apply');
    const current = path.join(work, 'documents');
    const backup = path.join(work, 'documents-before');
    const report = path.join(work, 'report');
    mkdirSync(current, { recursive: true, mode: 0o700 });
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    mkdirSync(report, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(current, 'new.txt'), 'new');
    writeFileSync(path.join(backup, 'old.txt'), 'old');
    const result = await execFileAsync(rollback, ['documents', '--apply', '--confirm-path', current], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: syntheticUrl(),
        CUTOVER_TARGET_DB: scratchDb,
        DOCUMENT_STORAGE_DIR: current,
        CUTOVER_DOCUMENT_BACKUP_DIR: backup,
        CUTOVER_ROLLBACK_REPORT_DIR: report
      }
    });
    expect(result.stdout).toContain('rollback helper mode completed: documents');
    expect(readFileSync(path.join(current, 'old.txt'), 'utf8')).toBe('old');
    expect(existsSync(path.join(current, 'new.txt'))).toBe(false);
    const kept = readdirSync(work).find(name => name.startsWith('documents.rollback-'));
    expect(kept).toBeTruthy();
    expect(readFileSync(path.join(work, kept!, 'new.txt'), 'utf8')).toBe('new');
    expect(readdirSync(report)).toHaveLength(1);
  });

  it('plans the existing restore drill without changing its inputs', async () => {
    const work = path.join(root, 'restore-dryrun');
    const restored = path.join(work, 'restored');
    const current = path.join(work, 'documents');
    const backup = path.join(work, 'documents-before');
    const report = path.join(work, 'drill.json');
    mkdirSync(restored, { recursive: true, mode: 0o700 });
    mkdirSync(current, { recursive: true, mode: 0o700 });
    mkdirSync(backup, { recursive: true, mode: 0o700 });
    writeFileSync(path.join(current, 'current.txt'), 'current');
    writeFileSync(path.join(backup, 'before.txt'), 'before');
    writeFileSync(path.join(work, 'database.gpg'), 'not-run');
    writeFileSync(path.join(work, 'documents.gpg'), 'not-run');
    const before = await snapshot(work);
    const result = await execFileAsync(rollback, ['restore-db'], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: syntheticUrl(),
        CUTOVER_TARGET_DB: scratchDb,
        DOCUMENT_STORAGE_DIR: current,
        CUTOVER_DOCUMENT_BACKUP_DIR: backup,
        RESTORE_DATABASE_URL: databaseUrl(restoreDb),
        RESTORE_TARGET_DB: restoreDb,
        RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
        BACKUP_DATABASE_GPG: path.join(work, 'database.gpg'),
        BACKUP_DOCUMENTS_GPG: path.join(work, 'documents.gpg'),
        RESTORE_GPG_HOMEDIR: work,
        RESTORED_STORAGE_DIR: restored,
        RESTORE_SOURCE_STORAGE_DIR: work,
        DRILL_REPORT: report
      }
    });
    expect(result.stdout).toContain('restore selected encrypted backup');
    expect(result.stdout).toContain('DRYRUN passed; no state was changed');
    expect(await snapshot(work)).toEqual(before);
    expect(existsSync(report)).toBe(false);
  });
});
