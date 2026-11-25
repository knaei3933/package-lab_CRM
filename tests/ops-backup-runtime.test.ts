import { execFile, spawn } from 'node:child_process';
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
const rowDb = `kanei_backup_verify_${runId}_rowdel`;
const rowTargetDb = `kanei_backup_verify_${runId}_rowtarget`;
const drillDb = `kanei_restore_drill_${runId}`;
const drillUrl = (() => {
  const url = new URL(databaseUrl);
  url.pathname = `/${drillDb}`;
  return url.toString();
})();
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
const runtimeRoot = path.resolve(repo, '../work');
const gpgHome = `/tmp/k7opsfix-gpg-${runId}`;
let root = '';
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
async function databaseExists(name: string) {
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try {
    const result = await client.query('select 1 from pg_database where datname=$1', [name]);
    return result.rowCount === 1;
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
  root = await mkdtemp(path.join(runtimeRoot, 'kanei-backup-runtime-'));
  documents = path.join(root, 'documents');
  primary = path.join(root, 'primary');
  secondary = path.join(root, 'secondary');
  state = path.join(root, 'state');
  alertFile = path.join(root, 'alerts.txt');
  alertCommand = path.join(root, 'alert.sh');
  primaryKey = path.join(root, 'public.asc');
  await rm(gpgHome, { recursive: true, force: true });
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
  await Promise.allSettled([
    dropDatabase(sourceDb), dropDatabase(verifyDb), dropDatabase(corruptDb), dropDatabase(rowDb),
    dropDatabase(rowTargetDb)
  ]);
  await Promise.allSettled([
    root ? rm(root, { recursive: true, force: true }) : Promise.resolve(),
    rm(gpgHome, { recursive: true, force: true })
  ]);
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
    expect(report.expected_table_rows.projects).toBe(3);
    expect(report.row_count_mismatches).toEqual([]);
    expect(report.documents.checked).toBe(6);
    expect(report.documents.missing_or_mismatch).toBe(0);
    expect(await databaseExists(verifyDb)).toBe(false);
    expect((await readFile(alertFile, 'utf8')).includes('completed')).toBe(true);
    expect(await stat(path.join(state, 'backup.lock')).then(value => value.isFile())).toBe(true);
  }, 120_000);

  it('retains current verified backups and plans rather than silently deleting old sets', async () => {
    await execFileAsync(path.join(repo, 'scripts/prune-kanei-backups.sh'), ['--timestamp', successTimestamp], {
      cwd: repo,
      env: { ...process.env, BACKUP_ROOT: primary, BACKUP_SECONDARY_ROOT: secondary, BACKUP_STATE_DIR: state, BACKUP_DAILY_KEEP: '1', BACKUP_WEEKLY_KEEP: '1' },
      timeout: 30_000
    });
    expect(existsSync(successArtifacts.database)).toBe(true);
    expect(existsSync(successArtifacts.documents)).toBe(true);
    expect(existsSync(successArtifacts.manifest)).toBe(true);
  }, 30_000);

  it('keeps a published set when retention execution fails', async () => {
    const oldTimestamp = '20260101000000';
    for (const destination of [primary, secondary]) {
      await writeFile(path.join(destination, `kanei-database-${oldTimestamp}.dump.gpg`), Buffer.from('old db'), { mode: 0o600 });
      await writeFile(path.join(destination, `kanei-documents-${oldTimestamp}.tar.gpg`), Buffer.from('old documents'), { mode: 0o600 });
      await writeFile(path.join(destination, `kanei-manifest-${oldTimestamp}.json.gpg`), Buffer.from('old manifest'), { mode: 0o600 });
    }
    await expect(runBackup({ BACKUP_PRUNE_MAX_DELETE: '0' })).rejects.toMatchObject({ code: 2 });
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    const publishedArtifacts: { database: string; documents: string; manifest: string } = success.primary;
    for (const artifact of Object.values(publishedArtifacts)) {
      expect(existsSync(artifact)).toBe(true);
      const basename = path.basename(artifact);
      expect(existsSync(path.join(secondary, basename))).toBe(true);
    }
    expect((await lastAttempt()).status).not.toBe('success');
    expect((await lastAttempt()).status).toBe('retention_cleanup_failed');
    expect((await lastAttempt()).backup_succeeded).toBe(true);
    expect(await databaseExists(verifyDb)).toBe(false);
    expect((await readdir(path.dirname(root))).filter(name => name === path.basename(root))).toHaveLength(1);
    successTimestamp = success.timestamp;
    successArtifacts = publishedArtifacts;
  }, 120_000);

  it('cleans a restore drill database and work folder on success', async () => {
    const report = path.join(root, 'drill-success.json');
    await execFileAsync(path.join(repo, 'scripts/run-restore-drill.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        RESTORE_DATABASE_URL: drillUrl,
        RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
        BACKUP_DATABASE_GPG: successArtifacts.database,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents,
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        RESTORE_GPG_HOMEDIR: gpgHome,
        RESTORE_SOURCE_STORAGE_DIR: documents,
        DRILL_REPORT: report,
        TMPDIR: root
      },
      timeout: 60_000
    });
    const drill = JSON.parse(await readFile(report, 'utf8'));
    expect(drill.passed).toBe(true);
    expect(drill.row_count_mismatches).toEqual([]);
    expect(await databaseExists(drillDb)).toBe(false);
    expect((await readdir(root)).filter(name => name.startsWith('kanei-restore-drill-'))).toHaveLength(0);
  }, 60_000);

  it('cleans a restore drill database after a failed restore', async () => {
    const corruptDatabase = path.join(root, 'drill-corrupt.dump.gpg');
    await writeFile(corruptDatabase, Buffer.concat([
      await readFile(successArtifacts.database), Buffer.from('drill corruption')
    ]), { mode: 0o600 });
    await expect(execFileAsync(path.join(repo, 'scripts/run-restore-drill.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        RESTORE_DATABASE_URL: drillUrl,
        RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
        BACKUP_DATABASE_GPG: corruptDatabase,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents,
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        RESTORE_GPG_HOMEDIR: gpgHome,
        RESTORE_SOURCE_STORAGE_DIR: documents,
        DRILL_REPORT: path.join(root, 'drill-failed.json'),
        TMPDIR: root
      },
      timeout: 60_000
    })).rejects.toMatchObject({ code: 1 });
    expect(await databaseExists(drillDb)).toBe(false);
    expect((await readdir(root)).filter(name => name.startsWith('kanei-restore-drill-'))).toHaveLength(0);
  }, 60_000);

  it('accepts a CI-shaped passwordless URL when PGPASSWORD is supplied', async () => {
    const ciUrl = new URL(sourceUrl);
    ciUrl.password = '';
    await runBackup({ DATABASE_URL: ciUrl.toString(), PGPASSWORD: decodeURIComponent(new URL(databaseUrl).password) });
    const ciSuccess = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(ciSuccess.status).toBe('success');
    expect(await databaseExists(verifyDb)).toBe(false);
    successTimestamp = ciSuccess.timestamp;
    successArtifacts = ciSuccess.primary;
  }, 120_000);

  it('fails when a restored table has fewer rows than the backup manifest', async () => {
    await dropDatabase(rowDb);
    await createDatabase(rowDb);
    await dropDatabase(rowTargetDb);
    await createDatabase(rowTargetDb);
    await rm(path.join(root, 'row-deleted-report.json'), { force: true });
    await rm(path.join(root, 'row-deleted-schema.json'), { force: true });
    const rowUrl = (() => { const url = new URL(databaseUrl); url.pathname = `/${rowTargetDb}`; return url.toString(); })();
    const plainOriginal = path.join(root, 'original.dump');
    const plainModified = path.join(root, 'row-deleted.dump');
    const encryptedModified = path.join(root, 'row-deleted.dump.gpg');
    const rowRestored = path.join(root, 'row-deleted-restored');
    await mkdir(rowRestored, { mode: 0o700 });
    const restoreEnv = {
      ...process.env,
      PGDATABASE: rowDb,
      PGHOST: '127.0.0.1',
      PGPORT: '5434',
      PGUSER: new URL(databaseUrl).username,
      PGPASSWORD: decodeURIComponent(new URL(databaseUrl).password)
    };
    await execFileAsync('gpg', [
      '--homedir', gpgHome, '--batch', '--quiet', '--output', plainOriginal,
      '--decrypt', successArtifacts.database
    ], { timeout: 30_000 });
    await execFileAsync('pg_restore', [`--dbname=${rowDb}`, '--no-owner', '--exit-on-error', plainOriginal], { env: restoreEnv, timeout: 30_000 });
    await execFileAsync('psql', [`--dbname=${rowDb}`, '--tuples-only', '--no-align', '--command',
      'begin; alter table audit_events disable trigger audit_events_no_delete; delete from audit_events where ctid in (select ctid from audit_events limit 1); alter table audit_events enable trigger audit_events_no_delete; commit;'
    ], { env: restoreEnv, timeout: 30_000 });
    await execFileAsync('pg_dump', ['--format=custom', '--file', plainModified, rowDb], { env: restoreEnv, timeout: 30_000 });
    await execFileAsync('gpg', [
      '--homedir', gpgHome, '--batch', '--yes', '--trust-model', 'always',
      '--recipient-file', primaryKey, '--output', encryptedModified, '--encrypt', plainModified
    ], { timeout: 30_000 });
    const restoreError = await execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...restoreEnv,
        RESTORE_DATABASE_URL: rowUrl,
        RESTORE_TARGET_DB: rowTargetDb,
        RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
        BACKUP_DATABASE_GPG: encryptedModified,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents,
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        RESTORE_GPG_HOMEDIR: gpgHome,
        RESTORED_STORAGE_DIR: rowRestored,
        RESTORE_SOURCE_STORAGE_DIR: documents,
        RESTORE_REPORT: path.join(root, 'row-deleted-report.json'),
        RESTORE_SCHEMA_REPORT: path.join(root, 'row-deleted-schema.json')
      },
      timeout: 60_000
    }).then(() => null, (error: { code?: number; stderr?: string }) => error);
    expect(restoreError).not.toBeNull();
    expect([1, 2]).toContain(restoreError?.code);
    const report = JSON.parse(await readFile(path.join(root, 'row-deleted-report.json'), 'utf8'));
    expect(report.passed).toBe(false);
    expect(report.row_count_mismatches).toContain('audit_events');
    await dropDatabase(rowDb);
  }, 180_000);

  it('records SIGTERM as failed, alerts, cleans work and verification database', async () => {
    const slowDump = path.join(root, 'slow-dump.sh');
    await writeFile(slowDump, [
      '#!/bin/sh',
      'if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.16"; exit 0; fi',
      'sleep 30',
      'exit 29'
    ].join('\n'), { mode: 0o700 });
    const child = spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        DATABASE_URL: sourceUrl,
        PG_DUMP_CMD: slowDump,
        TMPDIR: root,
        BACKUP_ROOT: primary,
        BACKUP_SECONDARY_ROOT: secondary,
        BACKUP_STATE_DIR: state,
        DOCUMENT_STORAGE_DIR: documents,
        BACKUP_GPG_PUBLIC_KEY: primaryKey,
        BACKUP_GPG_HOMEDIR: gpgHome,
        BACKUP_VERIFY_DATABASE_URL: verifyUrl,
        BACKUP_ALERT_CMD: alertCommand
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    const alertsBefore = await failedAlertCount();
    let verifyCreated = false;
    for (let second = 0; second < 100 && !verifyCreated; second += 1) {
      await new Promise(resolve => setTimeout(resolve, 100));
      verifyCreated = await databaseExists(verifyDb);
    }
    expect(verifyCreated).toBe(true);
    const childCode = new Promise<number | null>(resolve => child.once('exit', (code, signal) => resolve(signal === 'SIGTERM' ? 143 : code)));
    child.kill('SIGTERM');
    expect(await childCode).toBe(143);
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toContain('SIGTERM');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    expect(await databaseExists(verifyDb)).toBe(false);
    expect((await readdir(path.dirname(root))).filter(name => name === path.basename(root))).toHaveLength(1);
  }, 60_000);

  it('removes exact owned stale work folders at startup', async () => {
    const staleDir = path.join(root, 'kanei-backup-work-20260101000000.abcd12');
    await mkdir(staleDir, { mode: 0o700 });
    await writeFile(path.join(staleDir, 'pgpass'), 'fixture-only', { mode: 0o600 });
    await writeFile(path.join(staleDir, 'pgpass.password'), 'fixture-only', { mode: 0o600 });
    await expect(runBackup({ BACKUP_GPG_PUBLIC_KEY: path.join(root, 'missing-public.asc'), TMPDIR: root })).rejects.toBeTruthy();
    expect(existsSync(staleDir)).toBe(false);
  }, 60_000);

  it('rejects document hash drift before publishing and preserves the prior success', async () => {
    let documentPath = '';
    for (const candidate of await readdir(documents, { recursive: true })) {
      const candidatePath = path.join(documents, candidate);
      if ((await stat(candidatePath)).isFile() && path.extname(candidatePath) === '.bin') {
        documentPath = candidatePath;
        break;
      }
    }
    expect(documentPath).not.toBe('');
    if (!documentPath) throw new Error('no synthetic document fixture');
    const original = await readFile(documentPath);
    const drifted = Buffer.from(original);
    drifted[0] = (drifted.at(0) ?? 0) ^ 0xff;
    await writeFile(documentPath, drifted, { mode: 0o600 });
    await expect(runBackup({ BACKUP_PRUNE_ENABLED: 'false' })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect((await lastAttempt()).reason).toContain('isolated restore verification failed');
    await writeFile(documentPath, original, { mode: 0o600 });
  }, 120_000);

  it('rejects protected restore target names in shell and mjs guards', async () => {
    const protectedName: string = 'prod_guard_scratch';
    const protectedUrl = new URL(databaseUrl);
    protectedUrl.pathname = `/${protectedName}`;
    await expect(execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...process.env, RESTORE_DATABASE_URL: protectedUrl.toString(), RESTORE_TARGET_DB: protectedName,
        RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119', BACKUP_DATABASE_GPG: successArtifacts.database,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents, BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        RESTORE_GPG_HOMEDIR: gpgHome, RESTORED_STORAGE_DIR: root, RESTORE_SOURCE_STORAGE_DIR: documents
      },
      timeout: 30_000
    })).rejects.toMatchObject({ code: 2, stderr: expect.stringContaining('refusing protected restore target') });
    await expect(execFileAsync('node', [
      path.join(repo, 'scripts/restore-verification.mjs'), '--database', protectedName,
      '--restored', root, '--source', documents, '--started', '0',
      '--report', path.join(root, 'no-report.json'), '--schema-report', path.join(root, 'no-schema.json'),
      '--expected-manifest', successArtifacts.manifest
    ], { cwd: repo })).rejects.toMatchObject({
      code: 2, stderr: expect.stringContaining('refusing protected restore target')
    });
  }, 30_000);

  it('rejects a backup when the verification target is not a scratch database', async () => {
    await expect(runBackup({ BACKUP_VERIFY_DATABASE_URL: databaseUrl })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect((await lastAttempt()).reason).toContain('restore verification target must be a kanei_backup_verify_ scratch database');
  }, 60_000);

  it('fails health inspection when the verified success is stale', async () => {
    await runBackup({ BACKUP_PRUNE_ENABLED: 'false' });
    const successfulBaseline = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    successTimestamp = successfulBaseline.timestamp;
    successArtifacts = successfulBaseline.primary;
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

  it('prunes complete primary and secondary sets only after every verified gate', async () => {
    const createFixture = async (name: string, options: { verified?: boolean; corruptPrimary?: boolean; corruptSecondary?: boolean }) => {
      const fixtureRoot = path.join(root, name);
      const fixturePrimary = path.join(fixtureRoot, 'primary');
      const fixtureSecondary = path.join(fixtureRoot, 'secondary');
      const fixtureState = path.join(fixtureRoot, 'state');
      for (const directory of [fixturePrimary, fixtureSecondary, fixtureState]) await mkdir(directory, { recursive: true, mode: 0o700 });
      const timestamp = '20261125000000';
      const oldTimestamp = '20260101000000';
      const hashes: Record<string, string> = {};
      for (const [kind, suffix] of [['database', 'dump.gpg'], ['documents', 'tar.gpg'], ['manifest', 'json.gpg']] as const) {
        for (const [stamp, value] of [[timestamp, `${name}-${kind}`], [oldTimestamp, `old-${name}-${kind}`]] as const) {
          const prefix = `kanei-${kind}-${stamp}.`;
          const bytes = Buffer.from(value);
          await writeFile(path.join(fixturePrimary, `${prefix}${suffix}`), bytes, { mode: 0o600 });
          await writeFile(path.join(fixtureSecondary, `${prefix}${suffix}`), options.corruptSecondary && stamp === timestamp ? Buffer.from('wrong') : bytes, { mode: 0o600 });
          if (stamp === timestamp) {
            hashes[kind] = fileHash(path.join(fixturePrimary, `${prefix}${suffix}`));
            if (options.corruptPrimary) await writeFile(path.join(fixturePrimary, `${prefix}${suffix}`), Buffer.from('changed'), { mode: 0o600 });
          }
        }
      }
      const state = {
        status: 'success', verified: options.verified === false ? false : true, secondary_copied: true,
        timestamp, primary: {
          database: path.join(fixturePrimary, `kanei-database-${timestamp}.dump.gpg`),
          documents: path.join(fixturePrimary, `kanei-documents-${timestamp}.tar.gpg`),
          manifest: path.join(fixturePrimary, `kanei-manifest-${timestamp}.json.gpg`)
        },
        secondary: {
          database: path.join(fixtureSecondary, `kanei-database-${timestamp}.dump.gpg`),
          documents: path.join(fixtureSecondary, `kanei-documents-${timestamp}.tar.gpg`),
          manifest: path.join(fixtureSecondary, `kanei-manifest-${timestamp}.json.gpg`)
        },
        hashes
      };
      await writeFile(path.join(fixtureState, 'last-success.json'), JSON.stringify(state, null, 2), { mode: 0o600 });
      await writeFile(path.join(fixtureState, `restore-${timestamp}.json.verified`), JSON.stringify({ passed: true }), { mode: 0o600 });
      return { fixtureRoot, fixturePrimary, fixtureSecondary, fixtureState, timestamp };
    };

    const valid = await createFixture('prune-valid', {});
    await execFileAsync(path.join(repo, 'scripts/prune-kanei-backups.sh'), ['--execute', '--timestamp', valid.timestamp], {
      cwd: repo,
      env: { ...process.env, BACKUP_ROOT: valid.fixturePrimary, BACKUP_SECONDARY_ROOT: valid.fixtureSecondary, BACKUP_STATE_DIR: valid.fixtureState },
      timeout: 30_000
    });
    expect(await readdir(valid.fixturePrimary)).toEqual([
      `kanei-database-${valid.timestamp}.dump.gpg`,
      `kanei-documents-${valid.timestamp}.tar.gpg`,
      `kanei-manifest-${valid.timestamp}.json.gpg`
    ]);
    expect(await readdir(valid.fixtureSecondary)).toEqual([
      `kanei-database-${valid.timestamp}.dump.gpg`,
      `kanei-documents-${valid.timestamp}.tar.gpg`,
      `kanei-manifest-${valid.timestamp}.json.gpg`
    ]);

    for (const [name, options] of [['prune-unverified', { verified: false }], ['prune-primary-corrupt', { corruptPrimary: true }], ['prune-secondary-corrupt', { corruptSecondary: true }]] as const) {
      const fixture = await createFixture(name, options);
      await expect(execFileAsync(path.join(repo, 'scripts/prune-kanei-backups.sh'), ['--execute', '--timestamp', fixture.timestamp], {
        cwd: repo,
        env: { ...process.env, BACKUP_ROOT: fixture.fixturePrimary, BACKUP_SECONDARY_ROOT: fixture.fixtureSecondary, BACKUP_STATE_DIR: fixture.fixtureState },
        timeout: 30_000
      })).rejects.toBeTruthy();
      expect((await readdir(fixture.fixturePrimary)).length).toBe(6);
      expect((await readdir(fixture.fixtureSecondary)).length).toBe(6);
    }
  }, 60_000);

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
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        BACKUP_DOCUMENTS_GPG: successArtifacts.documents
      },
      timeout: 60_000
    })).rejects.toBeTruthy();
    await expect(execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
      cwd: repo,
      env: {
        ...process.env,
        ...common, RESTORE_TARGET_DB: corruptDb, BACKUP_DATABASE_GPG: truncatedDb,
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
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
        BACKUP_MANIFEST_GPG: successArtifacts.manifest,
        BACKUP_DATABASE_GPG: successArtifacts.database, BACKUP_DOCUMENTS_GPG: successArtifacts.documents
      },
      timeout: 60_000
    })).rejects.toBeTruthy();
    expect(existsSync(path.join(fixtures, 'report.json'))).toBe(false);
  }, 180_000);
});
