import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';

const execFileAsync = promisify(execFile);
const repo = process.cwd();
const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test(\?|$)/.test(databaseUrl)) {
  throw new Error('runtime backup tests require the isolated local PostgreSQL test connection');
}
const runId = `${process.pid}${Date.now()}`;
const sourceDb = `kanei_backup_runtime_${runId}`;
const verifyDb = `kanei_backup_verify_${runId}`;
const corruptDb = `kanei_backup_verify_${runId}_broken`;
const adminUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = '/postgres';
  return url.toString();
})();
const sourceUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = `/${sourceDb}`;
  return url.toString();
})();
const verifyUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = `/${verifyDb}`;
  return url.toString();
})();
const corruptUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = `/${corruptDb}`;
  return url.toString();
})();
let root = '';
let gpgHome = '';
let primaryKey = '';
let documents = '';
let primary = '';
let secondary = '';
let state = '';
let alertFile = '';
let alertCommand = '';
let successTimestamp = '';
let successArtifacts: { database: string; documents: string; manifest: string };

function fileHash(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
async function createDatabase(name: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    if (!/^kanei_(backup|restore)_/.test(name)) throw new Error(`refusing scratch database name: ${name}`);
    await client.query(`create database "${name}" template template0 encoding 'UTF8'`);
  } finally {
    await client.end();
  }
}
async function dropDatabase(name: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    if (!/^kanei_(backup|restore)_/.test(name)) throw new Error(`refusing scratch database name: ${name}`);
    await client.query(`drop database if exists "${name}" with (force)`);
  } finally {
    await client.end();
  }
}
async function migrateDatabase(url: string) {
  await execFileAsync('npx', ['drizzle-kit', 'migrate'], {
    cwd: repo,
    env: { ...process.env, DATABASE_URL: url },
    timeout: 60_000
  });
}
async function runBackup(extra: Record<string, string> = {}) {
  try {
    return await execFileAsync(path.join(repo, 'scripts/backup-kanei.sh'), [], {
      cwd: repo,
      env: {
      ...process.env,
      DATABASE_URL: sourceUrl,
      DOCUMENT_STORAGE_DIR: documents,
      BACKUP_ROOT: primary,
      BACKUP_SECONDARY_ROOT: secondary,
      BACKUP_STATE_DIR: state,
      BACKUP_GPG_PUBLIC_KEY: primaryKey,
      BACKUP_GPG_HOMEDIR: gpgHome,
      BACKUP_VERIFY_DATABASE_URL: verifyUrl,
      BACKUP_ALERT_CMD: alertCommand,
      BACKUP_DAILY_KEEP: '7',
      BACKUP_WEEKLY_KEEP: '4',
      BACKUP_MIN_FREE_MB: '1',
      PATH: process.env.PATH!,
      ...extra
      },
      timeout: 60_000
    });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    console.error(`backup stdout:\n${failure.stdout ?? ''}\nbackup stderr:\n${failure.stderr ?? ''}`);
    throw error;
  }
}
async function lastAttempt() {
  return JSON.parse(await readFile(path.join(state, 'last-attempt.json'), 'utf8'));
}
async function failedAlertCount() {
  if (!existsSync(alertFile)) return 0;
  return ((await readFile(alertFile, 'utf8')).match(/FAILED/g) ?? []).length;
}
async function expectNoSuccess() {
  if (!existsSync(path.join(state, 'last-success.json'))) {
    expect((await readdir(primary)).filter(name => name.endsWith('.gpg'))).toHaveLength(0);
    return;
  }
  const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
  expect(success.timestamp).toBe(successTimestamp);
  expect((await readdir(primary)).filter(name => name.includes(success.timestamp))).toHaveLength(3);
  expect((await readdir(secondary)).filter(name => name.includes(success.timestamp))).toHaveLength(3);
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'kanei-backup-runtime-'));
  gpgHome = path.join(root, 'gpg');
  documents = path.join(root, 'documents');
  primary = path.join(root, 'primary');
  secondary = path.join(root, 'secondary');
  state = path.join(root, 'state');
  alertFile = path.join(root, 'alerts.txt');
  alertCommand = path.join(root, 'alert.sh');
  primaryKey = path.join(root, 'public.asc');
  for (const directory of [gpgHome, documents, primary, secondary, state]) await mkdir(directory, { mode: 0o700 });
  await chmod(gpgHome, 0o700);
  await execFileAsync('gpg', [
    '--batch', '--homedir', gpgHome, '--passphrase', '', '--quick-generate-key',
    'Kanei Backup Test <backup@test.invalid>', 'rsa3072', 'sign,cert,encr', '0'
  ], { timeout: 30_000 });
  await execFileAsync('gpg', ['--armor', '--homedir', gpgHome, '--export', 'backup@test.invalid'], {})
    .then(async value => writeFile(primaryKey, value.stdout, { mode: 0o600 }));
  await writeFile(alertCommand, [
    '#!/bin/sh',
    'cat >> ' + JSON.stringify(alertFile),
  ].join('\n'), { mode: 0o700 });
  await createDatabase(sourceDb);
  await migrateDatabase(sourceUrl);
  await execFileAsync('node', [
    'scripts/create-synthetic-restore-data.mjs', '--storage-root', documents, '--report',
    path.join(root, 'synthetic.json'), '--projects', '3', '--documents-per-project', '2', '--bytes', '2048'
  ], {
    cwd: repo,
    env: { ...process.env, PGDATABASE: sourceDb, PGHOST: '127.0.0.1', PGPORT: '5434', PGUSER: new URL(databaseUrl).username, PGPASSWORD: decodeURIComponent(new URL(databaseUrl).password) },
    timeout: 30_000
  });
}, 180_000);

afterAll(async () => {
  await Promise.allSettled([dropDatabase(sourceDb), dropDatabase(verifyDb), dropDatabase(corruptDb)]);
  if (root) await rm(root, { recursive: true, force: true });
}, 60_000);

describe('backup and restore runtime operations', () => {
  it('creates, copies, restore-verifies, schema-checks, and records a success', async () => {
    await runBackup();
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    expect(success.verified).toBe(true);
    expect(success.secondary_copied).toBe(true);
    successTimestamp = success.timestamp;
    successArtifacts = success.primary;
    for (const kind of ['database', 'documents', 'manifest'] as const) {
      expect(fileHash(success.primary[kind])).toBe(fileHash(success.secondary[kind]));
      expect(fileHash(success.primary[kind])).toBe(success.hashes[kind]);
    }
    const report = JSON.parse(await readFile(`${success.restore_report}.verified`, 'utf8'));
    expect(report.passed).toBe(true);
    expect(report.schema_preflight.ok).toBe(true);
    expect(report.table_rows.projects).toBe(3);
    expect(report.table_rows.documents).toBe(6);
    expect(report.table_rows.document_versions).toBe(6);
    expect(report.documents.checked).toBe(6);
    expect(report.documents.missing_or_mismatch).toBe(0);
    expect((await readFile(alertFile, 'utf8')).includes('completed')).toBe(true);
    expect(await stat(path.join(state, 'backup.lock')).then(value => value.isFile())).toBe(true);
  }, 120_000);

  it('retains current verified backups and plans rather than silently deleting old sets', async () => {
    await execFileAsync(path.join(repo, 'scripts/prune-kanei-backups.sh'), ['--timestamp', successTimestamp], {
      cwd: repo,
      env: { ...process.env, BACKUP_ROOT: primary, BACKUP_STATE_DIR: state, BACKUP_DAILY_KEEP: '1', BACKUP_WEEKLY_KEEP: '1' },
      timeout: 30_000
    });
    expect(existsSync(successArtifacts.database)).toBe(true);
    expect(existsSync(successArtifacts.documents)).toBe(true);
    expect(existsSync(successArtifacts.manifest)).toBe(true);
  }, 30_000);

  it('fails health inspection when the verified success is stale', async () => {
    await expect(execFileAsync(path.join(repo, 'scripts/backup-health-check.sh'), [], {
      cwd: repo,
      env: {
        ...process.env, BACKUP_ROOT: primary, BACKUP_STATE_DIR: state,
        BACKUP_MAX_AGE_HOURS: '0'
      },
      timeout: 30_000
    })).rejects.toBeTruthy();
    const stale = JSON.parse(await readFile(path.join(state, 'last-health.json'), 'utf8'));
    expect(stale.passed).toBe(false);
    expect(stale.problems.join(' ')).toContain('hours');
    await execFileAsync(path.join(repo, 'scripts/backup-health-check.sh'), [], {
      cwd: repo,
      env: {
        ...process.env, BACKUP_ROOT: primary, BACKUP_STATE_DIR: state,
        BACKUP_MAX_AGE_HOURS: '24'
      },
      timeout: 30_000
    });
    const healthy = JSON.parse(await readFile(path.join(state, 'last-health.json'), 'utf8'));
    expect(healthy.passed).toBe(true);
  }, 30_000);

  it('rejects pg_dump failure and leaves no success marker or published artifacts', async () => {
    const alertsBefore = await failedAlertCount();
    const dumpFail = path.join(root, 'failing-pg-dump.sh');
    await writeFile(dumpFail, '#!/bin/sh\nexit 29\n', { mode: 0o700 });
    await expect(runBackup({ PG_DUMP_CMD: dumpFail })).rejects.toBeTruthy();
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toContain('pg_dump');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, 60_000);

  it('rejects an invalid encryption key before publishing', async () => {
    const alertsBefore = await failedAlertCount();
    const invalidKey = path.join(root, 'invalid-public.asc');
    await writeFile(invalidKey, 'not an armored public key\n', { mode: 0o600 });
    await expect(runBackup({ BACKUP_GPG_PUBLIC_KEY: invalidKey })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, 60_000);

  it('rejects an unavailable secondary destination and never marks success', async () => {
    const alertsBefore = await failedAlertCount();
    await expect(runBackup({ BACKUP_SECONDARY_ROOT: '/dev/null' })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, 60_000);

  it('rejects simulated free-space exhaustion on either destination', async () => {
    const alertsBefore = await failedAlertCount();
    const lowDisk = path.join(root, 'low-df.sh');
    await writeFile(lowDisk, '#!/bin/sh\necho "/dev 1024 512 512 1% /"\n', { mode: 0o700 });
    await expect(runBackup({ BACKUP_DF_CMD: lowDisk })).rejects.toMatchObject({ code: 2 });
    expect((await lastAttempt()).status).toBe('failed');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, 60_000);

  it('rejects a corrupted archive, a truncated archive, and a wrong restore keyring', async () => {
    const fixtures = path.join(root, 'corrupt');
    const restored = path.join(root, 'corrupt-restored');
    await mkdir(fixtures, { recursive: true });
    await mkdir(restored, { mode: 0o700 });
    await createDatabase(corruptDb);
    const common = {
      RESTORE_DATABASE_URL: corruptUrl,
      RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
      RESTORE_GPG_HOMEDIR: gpgHome,
      RESTORED_STORAGE_DIR: restored,
      RESTORE_SOURCE_STORAGE_DIR: documents,
      DRILL_REPORT: path.join(fixtures, 'report.json'),
      PGHOST: '127.0.0.1', PGPORT: '5434', PGUSER: new URL(databaseUrl).username,
      PGPASSWORD: decodeURIComponent(new URL(databaseUrl).password)
    };
    const corruptedDb = path.join(fixtures, 'database.dump.gpg');
    const truncatedDb = path.join(fixtures, 'truncated.dump.gpg');
    const original = await readFile(successArtifacts.database);
    await writeFile(corruptedDb, Buffer.concat([original, Buffer.from('tail corruption')]), { mode: 0o600 });
    await writeFile(truncatedDb, original.subarray(0, Math.max(1, Math.floor(original.length / 3))), { mode: 0o600 });
    await expect(execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        ...common, RESTORE_TARGET_DB: corruptDb, BACKUP_DATABASE_GPG: corruptedDb,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents
      },
      timeout: 60_000
    })).rejects.toBeTruthy();
    await expect(execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        ...common, RESTORE_TARGET_DB: corruptDb, BACKUP_DATABASE_GPG: truncatedDb,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents
      },
      timeout: 60_000
    })).rejects.toBeTruthy();
    const wrongHome = path.join(fixtures, 'wrong-gpg');
    await mkdir(wrongHome, { mode: 0o700 });
    await execFileAsync('gpg', ['--batch', '--homedir', wrongHome, '--passphrase', '', '--quick-generate-key', 'Wrong <wrong@test.invalid>', 'rsa3072', 'sign,cert,encr', '0'], {});
    await expect(execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        ...common, RESTORE_TARGET_DB: corruptDb, RESTORE_GPG_HOMEDIR: wrongHome,
        BACKUP_DATABASE_GPG: successArtifacts.database, BACKUP_DOCUMENTS_GPG: successArtifacts.documents
      },
      timeout: 60_000
    })).rejects.toBeTruthy();
    expect(existsSync(path.join(fixtures, 'report.json'))).toBe(false);
  }, 180_000);
});
