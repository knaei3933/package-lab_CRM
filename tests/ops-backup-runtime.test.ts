import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { cpus, loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const execFileAsync = promisify(execFile);
const repo = process.cwd();
const databaseUrl = process.env.DATABASE_URL!;
const expectedDatabaseName = process.env.BACKUP_TEST_DB_NAME ?? 'kanei_crm_mvp_test';
// The override exists only so a scratch database can stand in for the shared test database.
// It can never name the demo/production databases or anything that looks like them.
if (!/^kanei_crm_[a-z0-9_]+$/.test(expectedDatabaseName) || /prod|demo/.test(expectedDatabaseName)
  || expectedDatabaseName === 'kanei_crm_mvp') {
  throw new Error('BACKUP_TEST_DB_NAME must be a kanei_crm_* scratch/test database, never the demo or production database');
}
if (!isIsolatedTestDatabaseUrl(databaseUrl)
  || !new RegExp(`@127\\.0\\.0\\.1:5434\\/${expectedDatabaseName}(\\?|$)`).test(databaseUrl)) {
  throw new Error(`runtime backup tests require isolated local database ${expectedDatabaseName}`);
}
const runId = `${process.pid}${Date.now()}`;
const sourceDb = `kanei_backup_runtime_${runId}`;
const verifyDb = `kanei_backup_verify_${runId}`;
const corruptDb = `kanei_backup_verify_${runId}_broken`;
const rowDb = `kanei_backup_verify_${runId}_rowdel`;
const rowTargetDb = `kanei_backup_verify_${runId}_rowtarget`;
// p8/small Q9: the restore target whose sessions are read after the restore.
const sessionsTargetDb = `kanei_backup_verify_${runId}_sessions`;
/** p8/small Q9: the time of the source session that was already ended before the backup (kept as it was). */
const SESSION_ENDED_AT = '2026-01-02T03:04:05.000Z';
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
// Test work areas never depend on the checkout location. RUNTIME_ROOT / RUNTIME_GPG_ROOT
// choose the parents; without them the OS temp dir (TMPDIR) is used. Every run gets a fresh
// mkdtemp folder, removed on success and failure.
const runtimeParent = process.env.RUNTIME_ROOT ? path.resolve(process.env.RUNTIME_ROOT) : tmpdir();
const gpgParent = process.env.RUNTIME_GPG_ROOT ? path.resolve(process.env.RUNTIME_GPG_ROOT) : tmpdir();
process.env.KANEI_PREFLIGHT_TMPDIR ??= gpgParent; // every spawned script inherits a short socket directory
const GPG_HOME_MAX = 80; // gpg-agent socket paths are limited to 107 bytes including the socket name
let gpgHome = '';
const gpgHomes: string[] = [];
async function makeGpgHome(prefix: string) {
  const parentOk = gpgParent.length + 1 + prefix.length + 6 <= GPG_HOME_MAX;
  if (!parentOk) {
    throw new Error(
      `gpg home would exceed ${GPG_HOME_MAX} characters (gpg-agent socket limit). Set RUNTIME_GPG_ROOT to a short existing directory such as /var/tmp/kg.`
    );
  }
  await mkdir(gpgParent, { recursive: true, mode: 0o700 });
  const home = await mkdtemp(path.join(gpgParent, prefix));
  await chmod(home, 0o700);
  gpgHomes.push(home);
  return home;
}
async function removeGpgHomes() {
  for (const home of gpgHomes.splice(0)) {
    await execFileAsync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { timeout: 10_000 }).catch(() => undefined);
    await rm(home, { recursive: true, force: true });
  }
}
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
async function queryScalar(database: string, sql: string) {
  const url = new URL(databaseUrl);
  url.pathname = `/${database}`;
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    return String((await client.query(sql)).rows[0].count);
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
    // tsx (inside drizzle-kit) puts a unix socket under TMPDIR, so give this child a short, validated TMPDIR.
    env: { ...process.env, DATABASE_URL: url, TMPDIR: gpgParent },
    timeout: 60_000
  });
}
/**
 * Stops what this file's tests started and left running: a stand-in pg_dump (node) and the gpg at the other end of its pipe,
 * whose parent (the backup script) is gone. A process counts only if its command line names this run's own work folder
 * (the unique mkdtemp `root`), so nothing of another test or worker can be touched. Returns the pids it stopped.
 */
const OWN_PROGRAMS = ['node', 'gpg', 'sleep', 'sh'];

/** The pids of this run's own leftovers (see reapOwnProcesses): a process whose command line names this run's work folder. */
async function listOwnProcesses(): Promise<number[]> {
  if (!root) return [];
  const found: number[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let commandLine = '';
    try { commandLine = readFileSync(`/proc/${entry}/cmdline`, 'utf8'); } catch { continue; }
    const program = path.basename(commandLine.split('\0')[0] ?? '');
    if (commandLine.includes(root) && OWN_PROGRAMS.includes(program)) found.push(Number(entry));
  }
  return found;
}

async function reapOwnProcesses(): Promise<number[]> {
  const stopped: number[] = [];
  for (const pid of await listOwnProcesses()) {
    try { process.kill(pid, 'SIGKILL'); stopped.push(pid); } catch { /* gone */ }
  }
  return stopped;
}

/** True when nobody holds the backup run lock (the state folder's backup.lock) right now. */
async function lockIsFree(): Promise<boolean> {
  return execFileAsync('flock', ['-n', path.join(state, 'backup.lock'), 'true'], { timeout: 10_000 }).then(() => true, () => false);
}

/** p7/sigterm4 Medium-1: the processes (pid:fd) with a file descriptor open on the run lock file right now (from /proc). */
function lockHolders(): string[] {
  const lock = path.join(state, 'backup.lock');
  const found: string[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let fds: string[];
    try { fds = readdirSync(`/proc/${entry}/fd`); } catch { continue; }
    for (const fd of fds) {
      try { if (readlinkSync(`/proc/${entry}/fd/${fd}`) === lock) found.push(`${entry}:${fd}`); } catch { /* closed meanwhile */ }
    }
  }
  return found;
}

/** Waits (bounded) until the run lock is free; false when it is still held at the deadline. */
async function waitLockFree(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await lockIsFree()) return true;
    if (Date.now() >= deadline) return false;
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}

/** A pg_dump stand-in that takes `STUB_STOP_DELAY_MS` to stop after SIGTERM (a child that is slow to stop, holding the lock fd). */
async function writeSlowStopDump(file: string, startedFile: string) {
  await writeFile(file, [
    '#!/usr/bin/env node',
    "const { writeFileSync } = require('node:fs');",
    "if (process.argv[2] === '--version') { console.log('pg_dump (PostgreSQL) 16.16'); process.exit(0); }",
    `writeFileSync(${JSON.stringify(startedFile)}, String(process.pid));`,
    "process.on('SIGTERM', () => { if (process.env.STUB_IGNORE_TERM === '1') return; setTimeout(() => process.exit(29), Number(process.env.STUB_STOP_DELAY_MS ?? '2000')); });",
    'setInterval(() => undefined, 1000);'
  ].join('\n'), { mode: 0o700 });
}

/** A bash wrapper that does NOT exec its pg_dump (so the real process is a grandchild of the backup script). */
async function writeWrapperDump(file: string, stub: string) {
  await writeFile(file, [
    '#!/bin/bash',
    'if [ "$1" = "--version" ]; then echo "pg_dump (PostgreSQL) 16.16"; exit 0; fi',
    `node ${JSON.stringify(stub)} "$@"`,
    'echo wrapper-finished'
  ].join('\n'), { mode: 0o700 });
}

function processIsRunning(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  try { return !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]!.startsWith('Z'); } catch { return false; }
}

/**
 * Starts the backup script with a stand-in pg_dump, sends `signal` once the stand-in has started, and reports what is left:
 * the exit code, stderr, whether the stand-in's own process is still alive and whether the run lock is free right after the
 * script has exited (one look, not polled). A script that does not stop within 40 s is killed so a regression cannot hang the run.
 */
async function stopScenario(options: { name: string; dump: string; env?: Record<string, string>; signal?: NodeJS.Signals; waitUntilGone?: boolean }) {
  const started = path.join(root, `${options.name}-started`);
  await rm(started, { force: true });
  expect(await waitLockFree(40_000)).toBe(true); // start from a free lock, whatever the test before left
  let stderr = '';
  const child = spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], {
    cwd: repo, env: backupEnv({ PG_DUMP_CMD: options.dump, ...(options.env ?? {}) }), stdio: ['ignore', 'pipe', 'pipe']
  });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  for (let tenth = 0; tenth < 600 && !existsSync(started); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
  expect(existsSync(started)).toBe(true);
  const standInPid = Number(readFileSync(started, 'utf8'));
  const began = Date.now();
  child.kill(options.signal ?? 'SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 40_000);
  const { code, signal } = await exited;
  clearTimeout(timer);
  const elapsedMs = Date.now() - began;
  const lockFree = await lockIsFree();
  const standInAlive = processIsRunning(standInPid);
  // A stand-in that was sent TERM must end by itself (not be left running for good): look for that, bounded.
  let endedByItself = !standInAlive;
  for (let tenth = 0; options.waitUntilGone && !endedByItself && tenth < 150; tenth += 1) {
    await new Promise(resolve => setTimeout(resolve, 100));
    endedByItself = !processIsRunning(standInPid);
  }
  if (standInAlive) { try { process.kill(standInPid, 'SIGKILL'); } catch { /* gone */ } }
  return { code: signal === 'SIGKILL' ? 137 : code, stderr, lockFree, standInAlive, standInPid, elapsedMs, endedByItself };
}

function backupEnv(extra: Record<string, string>) {
  return {
    ...process.env,
    DATABASE_URL: sourceUrl,
    TMPDIR: root,
    BACKUP_ROOT: primary,
    BACKUP_SECONDARY_ROOT: secondary,
    BACKUP_STATE_DIR: state,
    DOCUMENT_STORAGE_DIR: documents,
    BACKUP_GPG_PUBLIC_KEY: primaryKey,
    BACKUP_GPG_HOMEDIR: gpgHome,
    BACKUP_VERIFY_DATABASE_URL: verifyUrl,
    BACKUP_ALERT_CMD: alertCommand,
    ...extra
  };
}

/**
 * How much slower than an idle machine this one is right now, from its own load average (measured, p7/queue 5th fix: the
 * retention test takes 5.6 s idle, 18.8 s at load ~25 and 36.8 s at load ~100 on 20 cores; the slow part is the restore proof,
 * which keeps making progress — it is slow, not stuck). From the load per core: 1 up to and including one half (an idle or lightly
 * used machine), 2 above one half, 3 above one, 4 above one and a half, 5 above two, and the cap of 6 above two and a half.
 */
function slownessFactor(): number {
  const load = Math.max(loadavg()[0]!, loadavg()[1]!) / Math.max(1, cpus().length);
  return Math.min(6, Math.max(1, Math.ceil(2 * load)));
}

/** Every line runBackup writes with its timing (kept so a test can look at what the watchdog did and did not do). */
const timingMarks: string[] = [];

/** The longest a test that runs the whole backup script may take: far above the watchdog in runBackup, which is the real limit. */
const BACKUP_TEST_CEILING_MS = 480_000;

/**
 * Runs the backup script and returns what execFile would (stdout, stderr; a failure rejects with `code`, `stdout`, `stderr`).
 * Every stage line the script prints is written at once, with the milliseconds since the start, to this process's stderr
 * (`[ops-backup-timing]`), so a run that is slow or never ends still shows WHICH stage it was in (a timed-out test keeps
 * no stdout of its own). The script is stopped (SIGTERM, then SIGKILL) after `limitMs`.
 */
async function runBackup(extra: Record<string, string> = {}, options: { limitMs?: number; script?: string } = {}) {
  // The watchdog: 60 s on an idle machine, longer in proportion to how slow the machine is right now. A script that makes
  // no end of it within that time is stopped, and the stage lines above say where it was.
  const limitMs = options.limitMs ?? 60_000 * slownessFactor();
  const began = Date.now();
  const mark = (text: string) => {
    const line = `[ops-backup-timing] +${Date.now() - began}ms ${text}`;
    timingMarks.push(line);
    process.stderr.write(`${line}\n`);
  };
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  mark(`start: load ${loadavg().map(value => value.toFixed(1)).join('/')}, ${cpus().length} cores, watchdog ${limitMs}ms`);
  const child = spawn(options.script ?? path.join(repo, 'scripts/backup-kanei.sh'), [], {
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
      KANEI_PREFLIGHT_TMPDIR: gpgParent, // short directory: tsx's unix socket must fit in 107 bytes
      PATH: process.env.PATH!,
      ...extra
    },
    // Its own process group: the last resort below (SIGKILL) takes the whole tree, so a script that is killed cannot leave its
    // pg_dump or gpg behind for the rest of the run.
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  let pending = '';
  // Made right after spawn: 'close' can fire before 'exit' resolves, and a listener added only afterwards would then wait the
  // whole 2 s fallback below (L-22: a run took ~70 s longer in total).
  const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
  child.stdout.on('data', chunk => {
    stdout += String(chunk);
    pending += String(chunk);
    for (let newline = pending.indexOf('\n'); newline >= 0; newline = pending.indexOf('\n')) {
      const line = pending.slice(0, newline);
      pending = pending.slice(newline + 1);
      if (line.startsWith('backup stage:')) mark(line);
    }
  });
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const timer = setTimeout(() => {
    mark(`limit of ${limitMs}ms reached: SIGTERM`);
    child.kill('SIGTERM');
    killTimer = setTimeout(() => {
      mark('still running 15 s after SIGTERM: SIGKILL (the whole process group)');
      try { process.kill(-child.pid!, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
      // The script's jobs are in groups of their own: this run's own leftovers (the stand-in pg_dump, its gpg) are stopped by name.
      void reapOwnProcesses();
    }, 15_000);
  }, limitMs);
  try {
    const { code, signal } = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (exitCode, exitSignal) => resolve({ code: exitCode, signal: exitSignal })));
    // The script is gone. Its output normally ends with it; a leftover of its that still holds the pipes (a stand-in pg_dump) must not keep this
    // run waiting (the test would hang until its ceiling): give the streams 2 s to end, then close them.
    await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 2_000))]);
    child.stdout.destroy();
    child.stderr.destroy();
    mark(`finished code=${code} signal=${signal ?? ''}`);
    if (code === 0) return { stdout, stderr };
    throw Object.assign(new Error(`backup exited with ${code ?? signal}`), { code, signal, killed: signal !== null, stdout, stderr });
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string };
    console.error(`backup stdout:\n${failure.stdout ?? ''}\nbackup stderr:\n${failure.stderr ?? ''}`);
    throw error;
  } finally {
    clearTimeout(timer);
    // The last resort belongs to this run: once the script has ended it must not fire (its group id could be another group's by then).
    if (killTimer) clearTimeout(killTimer);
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
  gpgHome = await makeGpgHome('kg-');
  await mkdir(runtimeParent, { recursive: true, mode: 0o700 });
  root = await mkdtemp(path.join(runtimeParent, 'kanei-backup-runtime-'));
  documents = path.join(root, 'documents');
  primary = path.join(root, 'primary');
  secondary = path.join(root, 'secondary');
  state = path.join(root, 'state');
  alertFile = path.join(root, 'alerts.txt');
  alertCommand = path.join(root, 'alert.sh');
  primaryKey = path.join(root, 'public.asc');
  for (const directory of [documents, primary, secondary, state]) await mkdir(directory, { mode: 0o700 });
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
  // p8/small Q9: the source holds three sessions — one alive, one expired but never revoked, one already ended.
  const source = new pg.Client({ connectionString: sourceUrl });
  await source.connect();
  try {
    const { rows: [user] } = await source.query('select id from users order by id limit 1');
    await source.query(
      `insert into sessions (id, user_id, token_hash, expires_at, revoked_at) values
        (gen_random_uuid(), $1, $2, now() + interval '1 day', null),
        (gen_random_uuid(), $1, $3, now() - interval '1 day', null),
        (gen_random_uuid(), $1, $4, now() + interval '1 day', $5::timestamptz)`,
      [user.id, `q9-live-${runId}`, `q9-expired-${runId}`, `q9-ended-${runId}`, SESSION_ENDED_AT]
    );
  } finally {
    await source.end();
  }
}, 180_000);

afterAll(async () => {
  await Promise.allSettled([
    dropDatabase(sourceDb), dropDatabase(verifyDb), dropDatabase(corruptDb), dropDatabase(rowDb),
    dropDatabase(rowTargetDb), dropDatabase(sessionsTargetDb)
  ]);
  await Promise.allSettled([
    root ? rm(root, { recursive: true, force: true }) : Promise.resolve(),
    removeGpgHomes()
  ]);
}, 60_000);

describe('backup and restore runtime operations', () => {
  // A test that stops the script early can leave its stand-in pg_dump and gpg behind (a TERM that did not reach them): never for the next test.
  afterEach(async () => { await reapOwnProcesses(); });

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
    // p8/small Q9: the restore proof ended the two sessions that were not ended; the source keeps its own.
    expect(report.sessions).toEqual({ ended_at_restore: 2, not_revoked: 0 });
    expect(await queryScalar(sourceDb, 'select count(*) from sessions where revoked_at is null')).toBe('2');
    expect(await databaseExists(verifyDb)).toBe(false);
    expect((await readFile(alertFile, 'utf8')).includes('completed')).toBe(true);
    expect(await stat(path.join(state, 'backup.lock')).then(value => value.isFile())).toBe(true);
  }, BACKUP_TEST_CEILING_MS);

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
    await expect(runBackup({ BACKUP_PRUNE_MAX_DELETE: '0' })).rejects.toMatchObject({ code: 3 });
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
    // N-7: health surfaces the cleanup failure as a warning without changing pass/exit.
    const health = await execFileAsync(path.join(repo, 'scripts/backup-health-check.sh'), [], {
      cwd: repo,
      env: { ...process.env, BACKUP_ROOT: primary, BACKUP_STATE_DIR: state, BACKUP_MAX_AGE_HOURS: '24' },
      timeout: 30_000
    });
    expect(health.stderr).toContain('warning: latest backup cleanup failed (retention_cleanup_failed)');
    const healthReport = JSON.parse(await readFile(path.join(state, 'last-health.json'), 'utf8'));
    expect(healthReport.passed).toBe(true);
    expect(healthReport.warnings.join(' ')).toContain('retention_cleanup_failed');
    expect(await databaseExists(verifyDb)).toBe(false);
    expect((await readdir(path.dirname(root))).filter(name => name === path.basename(root))).toHaveLength(1);
    successTimestamp = success.timestamp;
    successArtifacts = publishedArtifacts;
  }, BACKUP_TEST_CEILING_MS);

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
  }, BACKUP_TEST_CEILING_MS);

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

  it('p8/small Q9: the restore ends every restored session right after pg_restore; one ended before keeps its time; a session left usable fails the report', async () => {
    await dropDatabase(sessionsTargetDb);
    await createDatabase(sessionsTargetDb);
    const targetUrl = new URL(databaseUrl);
    targetUrl.pathname = `/${sessionsTargetDb}`;
    const restored = await mkdtemp(path.join(root, 'sessions-restored-'));
    const reportPath = path.join(root, 'sessions-report.json');
    const schemaPath = path.join(root, 'sessions-schema.json');
    const libpq = {
      PGDATABASE: sessionsTargetDb, PGHOST: '127.0.0.1', PGPORT: '5434',
      PGUSER: new URL(databaseUrl).username, PGPASSWORD: decodeURIComponent(new URL(databaseUrl).password)
    };
    const onTarget = async (text: string) => {
      const client = new pg.Client({ connectionString: targetUrl.toString() });
      await client.connect();
      try { return (await client.query(text)).rows; } finally { await client.end(); }
    };
    try {
      const result = await execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
        cwd: repo,
        env: {
          ...process.env,
          RESTORE_DATABASE_URL: targetUrl.toString(), RESTORE_TARGET_DB: sessionsTargetDb, RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
          BACKUP_DATABASE_GPG: successArtifacts.database, BACKUP_DOCUMENTS_GPG: successArtifacts.documents, BACKUP_MANIFEST_GPG: successArtifacts.manifest,
          RESTORE_GPG_HOMEDIR: gpgHome, RESTORED_STORAGE_DIR: restored, RESTORE_SOURCE_STORAGE_DIR: documents,
          RESTORE_REPORT: reportPath, RESTORE_SCHEMA_REPORT: schemaPath
        },
        timeout: 120_000
      });
      // The stage runs after the database and before the documents (nothing reads the restored database before it).
      const stages = result.stdout.split('\n').filter(line => line.startsWith('restore stage: '));
      expect(stages.slice(stages.indexOf('restore stage: database'), stages.indexOf('restore stage: documents') + 1))
        .toEqual(['restore stage: database', 'restore stage: sessions', 'restore stage: sessions ended (2)', 'restore stage: documents']);
      const report = JSON.parse(await readFile(reportPath, 'utf8'));
      expect(report.passed).toBe(true);
      expect(report.sessions).toEqual({ ended_at_restore: 2, not_revoked: 0 });
      // Revoked, not deleted: three rows, none usable, and the one ended before the backup keeps its own time.
      const rows = await onTarget('select token_hash, revoked_at from sessions order by token_hash');
      expect(rows).toHaveLength(3);
      expect(rows.every(row => row.revoked_at !== null)).toBe(true);
      const ended = rows.find(row => row.token_hash === `q9-ended-${runId}`);
      expect(new Date(ended.revoked_at).toISOString()).toBe(SESSION_ENDED_AT);
      expect(report.row_count_mismatches).toEqual([]);

      // The report fails closed: a session made usable again after the stage is counted and fails it.
      await onTarget(`update sessions set revoked_at = null where token_hash = 'q9-live-${runId}'`);
      const manifest = path.join(root, 'sessions-manifest.json');
      await execFileAsync('gpg', ['--homedir', gpgHome, '--batch', '--quiet', '--yes', '--output', manifest, '--decrypt', successArtifacts.manifest], { timeout: 30_000 });
      const failedReport = path.join(root, 'sessions-report-failed.json');
      const failure = await execFileAsync('node', [
        path.join(repo, 'scripts/restore-verification.mjs'), '--database', sessionsTargetDb, '--restored', restored, '--source', documents,
        '--started', String(Math.floor(Date.now() / 1000)), '--report', failedReport, '--schema-report', schemaPath,
        '--expected-manifest', manifest, '--sessions-revoked', '2'
      ], { cwd: repo, env: { ...process.env, ...libpq }, timeout: 60_000 }).then(() => null, (error: { code?: number }) => error);
      expect(failure?.code).toBe(1);
      const failed = JSON.parse(await readFile(failedReport, 'utf8'));
      expect(failed.passed).toBe(false);
      expect(failed.sessions).toEqual({ ended_at_restore: 2, not_revoked: 1 });
    } finally {
      await dropDatabase(sessionsTargetDb);
    }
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
    // The next test takes the same run lock: do not go on until every child of the stopped run has let it go.
    expect(await waitLockFree(40_000)).toBe(true);
  }, 90_000);

  it('SIGTERM: the run lock is free the moment the script has exited, even when a child is slow to stop', async () => {
    expect(await waitLockFree(40_000)).toBe(true); // start from a free lock, whatever the test before left
    const stub = path.join(root, 'slow-stop-dump.js');
    const started = path.join(root, 'slow-stop-started');
    await rm(started, { force: true });
    await writeSlowStopDump(stub, started);
    const alertsBefore = await failedAlertCount();
    const child = spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], {
      cwd: repo, env: backupEnv({ PG_DUMP_CMD: stub, STUB_STOP_DELAY_MS: '2000' }), stdio: ['ignore', 'pipe', 'pipe']
    });
    for (let tenth = 0; tenth < 600 && !existsSync(started); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(started)).toBe(true);
    const exited = new Promise<number | null>(resolve => child.once('exit', (code, signal) => resolve(signal === 'SIGTERM' ? 143 : code)));
    child.kill('SIGTERM');
    expect(await exited).toBe(143);
    // Not polled: the stopped script must not leave the lock to its slow child.
    expect(await lockIsFree()).toBe(true);
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toContain('SIGTERM');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    expect(await databaseExists(verifyDb)).toBe(false);
  }, 120_000);

  it('SIGTERM: a child that outlasts the stop wait is recorded on stderr, and the failure record keeps its form', async () => {
    expect(await waitLockFree(40_000)).toBe(true); // start from a free lock, whatever the test before left
    const stub = path.join(root, 'stubborn-dump.js');
    const started = path.join(root, 'stubborn-started');
    await rm(started, { force: true });
    await writeSlowStopDump(stub, started);
    let stderr = '';
    const child = spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], {
      cwd: repo, env: backupEnv({ PG_DUMP_CMD: stub, STUB_STOP_DELAY_MS: '6000', BACKUP_STOP_WAIT_SECONDS: '1' }), stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stderr.on('data', chunk => { stderr += String(chunk); });
    for (let tenth = 0; tenth < 600 && !existsSync(started); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(started)).toBe(true);
    const exited = new Promise<number | null>(resolve => child.once('exit', (code, signal) => resolve(signal === 'SIGTERM' ? 143 : code)));
    const began = Date.now();
    child.kill('SIGTERM');
    expect(await exited).toBe(143);
    expect(Date.now() - began).toBeLessThan(5_000); // it waited about one second, not for the child
    expect(stderr).toContain('still running after 1s');
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toBe('terminated by SIGTERM');
    expect(await waitLockFree(40_000)).toBe(true); // the stubborn child ends by itself; the next test needs the lock
  }, 120_000);

  it.each([
    ['1.5'], ['10s'], ['abc'], ['-3'], ['99999999999999999999'], ['3601'], ['x[$(touch STOPWAIT_INJECTION_MARKER)]0'], ['$(touch STOPWAIT_INJECTION_MARKER)']
  ])('SIGTERM with BACKUP_STOP_WAIT_SECONDS=%s: stops with 143, the default wait is used, the child is gone, no command runs', async (value) => {
    const stub = path.join(root, 'stopwait-dump.js');
    const marker = path.join(repo, 'STOPWAIT_INJECTION_MARKER');
    await rm(marker, { force: true });
    await writeSlowStopDump(stub, path.join(root, 'stopwait-started'));
    const result = await stopScenario({ name: 'stopwait', dump: stub, env: { STUB_STOP_DELAY_MS: '300', BACKUP_STOP_WAIT_SECONDS: value } });
    expect(result.code).toBe(143);
    expect(result.stderr).toContain('using the default 10');
    expect(result.standInAlive).toBe(false);
    expect(result.lockFree).toBe(true);
    expect(existsSync(marker)).toBe(false);
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toBe('terminated by SIGTERM');
  }, 120_000);

  it('SIGTERM with a valid BACKUP_STOP_WAIT_SECONDS (3, 3600, 0003, 0008) is taken as given (leading zeros read as decimal) and says nothing about it', async () => {
    const stub = path.join(root, 'stopwait-ok-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'stopwait-ok-started'));
    for (const value of ['3', '3600', '0003', '0008']) {
      const result = await stopScenario({ name: 'stopwait-ok', dump: stub, env: { STUB_STOP_DELAY_MS: '300', BACKUP_STOP_WAIT_SECONDS: value } });
      expect(result.code, value).toBe(143);
      expect(result.stderr, value).not.toContain('using the default 10');
      expect(result.standInAlive, value).toBe(false);
      expect(result.lockFree, value).toBe(true);
    }
  }, 180_000);

  it('SIGTERM with BACKUP_STOP_WAIT_SECONDS=0 sends TERM and does not wait: 143, the reason kept, the lock free, the child ends by itself', async () => {
    const stub = path.join(root, 'stopwait-zero-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'stopwait-zero-started'));
    // The stand-in needs 3 s to stop after TERM: a script that waited for it could not be done within 2.5 s.
    const result = await stopScenario({ name: 'stopwait-zero', dump: stub, env: { STUB_STOP_DELAY_MS: '3000', BACKUP_STOP_WAIT_SECONDS: '0' }, waitUntilGone: true });
    expect(result.code).toBe(143);
    expect(result.elapsedMs).toBeLessThan(2500);
    expect(result.standInAlive).toBe(true); // it was only told to stop: still on its way out when the script was gone
    expect(result.endedByItself).toBe(true); // ...and it did stop (TERM was sent, not skipped)
    expect(result.lockFree).toBe(true);
    expect(result.stderr).not.toContain('using the default 10');
    expect(result.stderr).toContain('still running after 0s');
    const attempt = await lastAttempt();
    expect(attempt.status).toBe('failed');
    expect(attempt.reason).toBe('terminated by SIGTERM');
  }, 120_000);

  it('SIGINT ends with 130 and reason terminated by SIGINT, the lock free', async () => {
    const stub = path.join(root, 'sigint-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'sigint-started'));
    const result = await stopScenario({ name: 'sigint', dump: stub, env: { STUB_STOP_DELAY_MS: '300' }, signal: 'SIGINT' });
    // The stand-in only handles SIGTERM: SIGINT reaches it as the default action, so it ends at once.
    expect(result.code).toBe(130);
    expect(result.standInAlive).toBe(false);
    expect(result.lockFree).toBe(true);
    expect((await lastAttempt()).reason).toBe('terminated by SIGINT');
  }, 120_000);

  it('SIGTERM reaches a grandchild: a wrapper that does not exec its pg_dump leaves neither the process nor the lock', async () => {
    const stub = path.join(root, 'grandchild-dump.js');
    const wrapper = path.join(root, 'grandchild-wrapper.sh');
    await writeSlowStopDump(stub, path.join(root, 'grandchild-started'));
    await writeWrapperDump(wrapper, stub);
    const result = await stopScenario({ name: 'grandchild', dump: wrapper, env: { STUB_STOP_DELAY_MS: '1500' } });
    expect(result.code).toBe(143);
    expect(result.standInAlive).toBe(false);
    expect(result.lockFree).toBe(true);
    expect(result.stderr).not.toContain('still running');
  }, 120_000);

  it('a grandchild that ignores SIGTERM does not keep the run lock, and the script says which processes it left', async () => {
    const stub = path.join(root, 'stubborn-grandchild-dump.js');
    const wrapper = path.join(root, 'stubborn-grandchild-wrapper.sh');
    await writeSlowStopDump(stub, path.join(root, 'stubborn-grandchild-started'));
    await writeWrapperDump(wrapper, stub);
    const result = await stopScenario({ name: 'stubborn-grandchild', dump: wrapper, env: { STUB_IGNORE_TERM: '1', BACKUP_STOP_WAIT_SECONDS: '1' } });
    expect(result.code).toBe(143);
    expect(result.standInAlive).toBe(true); // it ignored TERM: still alive when the script was gone (the helper has now killed it)
    expect(result.lockFree).toBe(true); // ...but it was not handed the lock
    expect(result.stderr).toContain('process tree (children and descendants) still running after 1s');
    expect(result.stderr).toContain(String(result.standInPid));
    // The leftover was not handed the run lock (and the lock was free, above): the line says so, not the opposite.
    expect(result.stderr).toContain('they were not handed the run lock, which is free once this script exits');
    expect(result.stderr).not.toContain('stays held');
  }, 120_000);

  it('the runBackup watchdog stops a script that does not finish (a stand-in pg_dump that never ends) and the lock is free after', async () => {
    const stub = path.join(root, 'never-ending-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'never-ending-started'));
    expect(await waitLockFree(40_000)).toBe(true);
    const began = Date.now();
    await expect(runBackup({ PG_DUMP_CMD: stub, STUB_STOP_DELAY_MS: '300' }, { limitMs: 3_000 })).rejects.toMatchObject({ code: 143 });
    expect(Date.now() - began).toBeLessThan(30_000);
    expect(await waitLockFree(40_000)).toBe(true);
    expect((await lastAttempt()).reason).toBe('terminated by SIGTERM');
    // The script ended on the SIGTERM: the 15 s SIGKILL of the watchdog must not fire afterwards (its group number could be another group's by then).
    const marksAfterFinish = timingMarks.length;
    await new Promise(resolve => setTimeout(resolve, 16_500));
    expect(timingMarks.slice(marksAfterFinish).filter(line => line.includes('SIGKILL'))).toEqual([]);
  }, BACKUP_TEST_CEILING_MS);

  it('the reaper leaves none of this run\'s processes behind: its own leftovers, and the stand-ins of a stop whose TERM does not reach them', async () => {
    // leftovers of the kind a test can leave: processes that name this run's work folder and never end by themselves
    const own = [
      spawn('node', ['-e', 'setInterval(() => undefined, 1000)', path.join(root, 'leftover-a')], { stdio: 'ignore', detached: true }),
      // this one ignores TERM: only SIGKILL stops it
      spawn('node', ['-e', "process.on('SIGTERM', () => undefined); setInterval(() => undefined, 1000)", path.join(root, 'leftover-b')], { stdio: 'ignore', detached: true })
    ];
    // and a real stop whose TERM does not get to the stand-in (it ignores TERM), as the stubborn tests do
    const stub = path.join(root, 'reaper-check-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'reaper-check-started'));
    const result = await stopScenario({ name: 'reaper-check', dump: stub, env: { STUB_IGNORE_TERM: '1', BACKUP_STOP_WAIT_SECONDS: '1' } });
    expect(result.code).toBe(143);
    for (const child of own) expect(child.pid && processIsRunning(child.pid)).toBe(true);
    expect((await listOwnProcesses()).length).toBeGreaterThanOrEqual(2); // there IS something to reap
    expect((await reapOwnProcesses()).length).toBeGreaterThanOrEqual(2);
    await new Promise(resolve => setTimeout(resolve, 300));
    expect(await listOwnProcesses()).toEqual([]); // nothing of this run is left running
  }, BACKUP_TEST_CEILING_MS);

  describe('the afterEach reaper', () => {
    it('leaves a process of its own running at the end of the test (the next test shows the reaper stops it)', async () => {
      spawn('node', ['-e', 'setInterval(() => undefined, 1000)', path.join(root, 'left-for-the-next-test')], { stdio: 'ignore', detached: true });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect((await listOwnProcesses()).length).toBeGreaterThanOrEqual(1);
    });

    it('starts with none of the previous test\'s processes left (the afterEach reaper ran)', async () => {
      expect(await listOwnProcesses()).toEqual([]);
    });
  });

  it.each(['SIGHUP', 'SIGTERM', 'SIGINT'] as const)('%s sent to the script\'s own process group leaves no stand-in pg_dump or gpg behind', async (signal) => {
    const stub = path.join(root, `group-${signal}-dump.js`);
    const started = path.join(root, `group-${signal}-started`);
    await rm(started, { force: true });
    await writeSlowStopDump(stub, started);
    expect(await waitLockFree(40_000)).toBe(true);
    const child = spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], { cwd: repo, env: backupEnv({ PG_DUMP_CMD: stub, STUB_STOP_DELAY_MS: '300' }), detached: true, stdio: 'ignore' });
    const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
    for (let tenth = 0; tenth < 600 && !existsSync(started); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(started)).toBe(true);
    expect((await listOwnProcesses()).length).toBeGreaterThanOrEqual(2); // the stand-in and its gpg are running
    process.kill(-child.pid!, signal); // the group of the script (its jobs are in groups of their own)
    const code = await exited;
    expect(code).toBe(signal === 'SIGHUP' ? 129 : signal === 'SIGTERM' ? 143 : 130);
    let left = await listOwnProcesses();
    for (let tenth = 0; left.length > 0 && tenth < 30; tenth += 1) { await new Promise(resolve => setTimeout(resolve, 100)); left = await listOwnProcesses(); }
    expect(left).toEqual([]);
  }, BACKUP_TEST_CEILING_MS);

  it('the watchdog\'s last resort (SIGKILL after a TERM that does not work) leaves none of this run\'s processes, and returns long before the test ceiling', async () => {
    // a copy of the script that ignores TERM (the watchdog's first signal does nothing), so the 15 s SIGKILL path is taken
    const original = readFileSync(path.join(repo, 'scripts/backup-kanei.sh'), 'utf8');
    const deaf = original.replace("trap 'on_signal 143 SIGTERM' TERM", "trap '' TERM");
    expect(deaf).not.toBe(original);
    // in a folder of its own, next to the shared stop functions it sources (p7/sigterm3 Low-1: it refuses to start without them)
    const copyDir = path.join(root, 'backup-ignoring-term');
    await mkdir(path.join(copyDir, 'lib'), { recursive: true, mode: 0o700 });
    await copyFile(path.join(repo, 'scripts/lib/stop-tree.sh'), path.join(copyDir, 'lib', 'stop-tree.sh'));
    const copy = path.join(copyDir, 'backup-ignoring-term.sh');
    await writeFile(copy, deaf, { mode: 0o700 });
    const stub = path.join(root, 'last-resort-dump.js');
    await writeSlowStopDump(stub, path.join(root, 'last-resort-started'));
    expect(await waitLockFree(40_000)).toBe(true);
    const began = Date.now();
    await expect(runBackup({ PG_DUMP_CMD: stub, BACKUP_RESTORE_SCRIPT: path.join(repo, 'scripts/restore-verification.sh') }, { limitMs: 3_000, script: copy })).rejects.toMatchObject({ signal: 'SIGKILL' });
    expect(Date.now() - began).toBeLessThan(40_000); // far below the 480 s ceiling: it fails early when it fails
    await new Promise(resolve => setTimeout(resolve, 600)); // the reaper at the end of the watchdog is asynchronous
    expect(await listOwnProcesses()).toEqual([]); // no afterEach here: the watchdog itself left nothing behind
  }, BACKUP_TEST_CEILING_MS);

  it('removes exact owned stale work folders at startup', async () => {
    const staleDir = path.join(root, 'kanei-backup-work-20260101000000.abcd12');
    await mkdir(staleDir, { mode: 0o700 });
    await writeFile(path.join(staleDir, 'pgpass'), 'fixture-only', { mode: 0o600 });
    await writeFile(path.join(staleDir, 'pgpass.password'), 'fixture-only', { mode: 0o600 });
    await expect(runBackup({ BACKUP_GPG_PUBLIC_KEY: path.join(root, 'missing-public.asc'), TMPDIR: root })).rejects.toBeTruthy();
    expect(existsSync(staleDir)).toBe(false);
  }, BACKUP_TEST_CEILING_MS);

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
  }, BACKUP_TEST_CEILING_MS);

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
  }, BACKUP_TEST_CEILING_MS);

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
  }, BACKUP_TEST_CEILING_MS);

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
  }, BACKUP_TEST_CEILING_MS);

  it('rejects an invalid encryption key before publishing', async () => {
    const alertsBefore = await failedAlertCount();
    const invalidKey = path.join(root, 'invalid-public.asc');
    await writeFile(invalidKey, 'not an armored public key\n', { mode: 0o600 });
    await expect(runBackup({ BACKUP_GPG_PUBLIC_KEY: invalidKey })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, BACKUP_TEST_CEILING_MS);

  it('rejects an unavailable secondary destination and never marks success', async () => {
    const alertsBefore = await failedAlertCount();
    await expect(runBackup({ BACKUP_SECONDARY_ROOT: '/dev/null' })).rejects.toBeTruthy();
    expect((await lastAttempt()).status).toBe('failed');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, BACKUP_TEST_CEILING_MS);

  it('rejects a real free-space shortage (df with its header) on the primary destination', async () => {
    const alertsBefore = await failedAlertCount();
    const lowDisk = path.join(root, 'low-df.sh');
    await writeFile(lowDisk, [
      '#!/bin/sh',
      `if [ "$2" = ${JSON.stringify(primary)} ]; then printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1024 1000 24 99%% /\\n"; else printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1000000 1 900000 1%% /\\n"; fi`
    ].join('\n'), { mode: 0o700 });
    const refused = await runBackup({ BACKUP_DF_CMD: lowDisk }).then(() => null, (error: { code?: number; stderr?: string }) => error);
    expect(refused?.code).toBe(2);
    expect(refused?.stderr).toContain(`insufficient free space at ${primary}`);
    expect((await lastAttempt()).status).toBe('failed');
    expect((await lastAttempt()).reason).toContain('insufficient free space');
    expect(await failedAlertCount()).toBe(alertsBefore + 1);
    await expectNoSuccess();
  }, BACKUP_TEST_CEILING_MS);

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
    const wrongHome = await makeGpgHome('kw-');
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

  /**
   * p7/sigterm (p7-stack4-accept Medium-1): a stop signal that reaches the script while it is starting the dump pipeline
   * (`pg_dump | gpg &`, after pg_dump is forked and before gpg is) made it hang for ever: bash ran the trap in the middle of
   * the pipeline, the trap's first command waited for pg_dump, and pg_dump waited for a reader that was never started; the
   * script kept the run lock. The signal is sent at an exact moment by strace (only the script itself is traced): on its N-th
   * setpgid call, which with job control on is made once per child of the three background jobs (1 = the snapshot coproc,
   * 2 = pg_dump, 3 = the dump's gpg, 4 = tar, 5 = the documents' gpg). Other moments (during the dump, during gpg, a child
   * that misses the first TERM) are reached with stand-ins that write a file when they are there.
   * Every process of a run carries a token in its environment, so what is left of it is found whatever its command line.
   */
  describe('a stop signal at any moment of the dump and document pipelines (p7/sigterm)', () => {
    const HUNG_AFTER_MS = 20_000; // a run not over by then counts as hung; it and its processes are then killed
    const STOP_BOUND_MS = 15_000; // from the signal to the end of the script (the default stop wait is 10 s)
    let probeDir = '';
    let realDump = '';
    let realGpg = '';

    beforeAll(async () => {
      probeDir = await mkdtemp(path.join(root, 'signal-probe-'));
      realDump = (await execFileAsync('sh', ['-c', 'command -v pg_dump'])).stdout.trim();
      realGpg = (await execFileAsync('sh', ['-c', 'command -v gpg'])).stdout.trim();
    });

    async function stracePath(): Promise<string> {
      const found = await execFileAsync('sh', ['-c', 'command -v strace']).then(value => value.stdout.trim(), () => '');
      if (!found) throw new Error('strace is required for this test (it sends the signal at an exact system call of the script)');
      return found;
    }

    /** The pids (not zombies) whose environment holds this run's token. */
    function processesWithToken(token: string): number[] {
      const found: number[] = [];
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
        let environ: Buffer;
        try { environ = readFileSync(`/proc/${entry}/environ`); } catch { continue; }
        if (!environ.includes(`KANEI_SIGNAL_PROBE=${token}\0`)) continue;
        found.push(Number(entry));
      }
      return found;
    }

    function programOf(pid: number): string {
      try { return path.basename(readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0')[0] ?? '?'); } catch { return '?'; }
    }

    async function idleSnapshotSessions() {
      return Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and state like 'idle in transaction%'`));
    }

    async function writeProbeFile(name: string, lines: string[]) {
      const file = path.join(probeDir, name);
      await writeFile(file, lines.join('\n') + '\n', { mode: 0o700 });
      return file;
    }

    /** pg_dump that first writes 1 MiB (more than a pipe holds) and then runs the real pg_dump: with no reader it must block. */
    const paddedDump = () => writeProbeFile('padded-dump.sh', [
      '#!/bin/sh',
      `if [ "$1" = "--version" ]; then exec ${JSON.stringify(realDump)} --version; fi`,
      'head -c 1048576 /dev/zero',
      `exec ${JSON.stringify(realDump)} "$@"`
    ]);

    /** pg_dump that says it has started (a file) and then takes 30 s; TERM ends it and its sleep (the trap is its first line). */
    const busyDump = (started: string) => writeProbeFile('busy-dump.sh', [
      '#!/bin/sh',
      "trap 'kill $pause 2>/dev/null; exit 143' TERM",
      `if [ "$1" = "--version" ]; then exec ${JSON.stringify(realDump)} --version; fi`,
      `: > ${JSON.stringify(started)}`,
      'sleep 30 & pause=$!',
      'wait $pause',
      'exit 29'
    ]);

    /**
     * pg_dump that does not hear the first TERM: it ignores TERM for its first second (as a child does that bash has forked and that has
     * not yet exec'd: the TERM is dropped), then takes 30 s and ends at a TERM. Only a TERM sent again reaches it.
     */
    const deafAtFirstDump = (started: string) => writeProbeFile('deaf-at-first-dump.sh', [
      '#!/bin/sh',
      "trap '' TERM",
      `if [ "$1" = "--version" ]; then exec ${JSON.stringify(realDump)} --version; fi`,
      `: > ${JSON.stringify(started)}`,
      'sleep 1',
      "trap 'kill $pause 2>/dev/null; exit 143' TERM",
      'sleep 30 & pause=$!',
      'wait $pause',
      'exit 29'
    ]);

    /** A folder with a gpg that, for the database encryption only, says it has started and then takes 30 s (TERM ends it). */
    async function busyGpgPath(started: string) {
      const folder = path.join(probeDir, 'busy-gpg-bin');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(path.join(folder, 'gpg'), [
        '#!/bin/sh',
        "trap 'kill $pause 2>/dev/null; exit 143' TERM",
        'case " $* " in',
        `  *"database.dump.gpg --encrypt"*) : > ${JSON.stringify(started)}; sleep 30 & pause=$!; wait $pause; exit 29 ;;`,
        'esac',
        `exec ${JSON.stringify(realGpg)} "$@"`
      ].join('\n') + '\n', { mode: 0o700 });
      return `${folder}:${process.env.PATH ?? ''}`;
    }

    /**
     * inject: the signal goes in at the inject-th call of injectCall (default setpgid) of the script's own process. traceSigaction: the
     * trace also lists rt_sigaction (where bash sets a signal's handler: `trap`), so the moment a trap is put back can be found.
     */
    type Probe = {
      name: string; signal: NodeJS.Signals; dump: string; inject?: number; afterFile?: string; env?: Record<string, string>;
      injectCall?: 'setpgid' | 'rt_sigaction'; traceSigaction?: boolean;
      /** p7/sigterm3 Low-3: a second signal, sent once this file exists (during the EXIT cleanup); p7/sigterm4 Low-3: or delayMs after
       * the first signal (during the stop wait) */
      second?: { afterFile?: string; delayMs?: number; signal: NodeJS.Signals };
    };

    async function runSignalProbe(probe: Probe) {
      expect(await waitLockFree(40_000)).toBe(true); // start from a free lock, whatever the test before left
      const token = `${probe.name}-${process.pid}-${Date.now()}`;
      const traceFile = path.join(probeDir, `${probe.name}.strace`);
      const primaryBefore = (await readdir(primary)).sort();
      const secondaryBefore = (await readdir(secondary)).sort();
      if (probe.afterFile) await rm(probe.afterFile, { force: true });
      const script = path.join(repo, 'scripts/backup-kanei.sh');
      const command = probe.inject ? await stracePath() : script;
      const args = probe.inject
        ? ['-ttt', '-o', traceFile, '-e', probe.traceSigaction || probe.injectCall === 'rt_sigaction' ? 'trace=setpgid,rt_sigaction' : 'trace=setpgid',
          '-s', '16', '-e', `inject=${probe.injectCall ?? 'setpgid'}:signal=${probe.signal}:when=${probe.inject}`, script]
        : [];
      let stderr = '';
      const child = spawn(command, args, {
        cwd: repo,
        env: backupEnv({ PG_DUMP_CMD: probe.dump, BACKUP_MIN_FREE_MB: '1', KANEI_SIGNAL_PROBE: token, ...(probe.env ?? {}) }),
        stdio: ['ignore', 'pipe', 'pipe']
      });
      child.stdout.on('data', () => undefined);
      let stopLineAt = 0; // p7/sigterm4 Low-3: when the stop wait's "still running after" line came
      child.stderr.on('data', chunk => { stderr += String(chunk); if (!stopLineAt && stderr.includes('still running after')) stopLineAt = Date.now(); });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      let signalledAt = Date.now();
      if (probe.afterFile) {
        for (let tenth = 0; tenth < 600 && !existsSync(probe.afterFile); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
        expect(existsSync(probe.afterFile), `${probe.name}: the stand-in started`).toBe(true);
        signalledAt = Date.now();
        child.kill(probe.signal);
      }
      if (probe.second?.afterFile) {
        const marker = probe.second.afterFile;
        for (let tenth = 0; tenth < 300 && !existsSync(marker) && child.exitCode === null; tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
        expect(existsSync(marker), `${probe.name}: the second signal's moment came`).toBe(true);
        child.kill(probe.second.signal);
      } else if (probe.second?.delayMs !== undefined) {
        await new Promise(resolve => setTimeout(resolve, probe.second!.delayMs));
        expect(child.exitCode, `${probe.name}: the script is still in its stop wait when the second signal is sent`).toBeNull();
        child.kill(probe.second.signal);
      }
      // An injected signal comes a few seconds after the start (at the dump), so that run gets 15 s more to get there.
      const deadlineMs = probe.inject ? HUNG_AFTER_MS + 15_000 : HUNG_AFTER_MS;
      const outcome = await Promise.race([exited, new Promise<null>(resolve => setTimeout(() => resolve(null), deadlineMs))]);
      const endedAt = Date.now();
      // When the script has exited: one look. When it hung: the state at the deadline (shown in the failure message).
      const lockFreeAtExit = await lockIsFree();
      const lockHoldersAtExit = lockHolders();
      const trace = probe.inject && existsSync(traceFile) ? await readFile(traceFile, 'utf8') : '';
      if (probe.inject) {
        const injected = new RegExp(`^(\\d+\\.\\d+) --- ${probe.signal} \\{si_signo=${probe.signal}, si_code=SI_KERNEL\\} ---$`, 'm').exec(trace);
        if (injected) signalledAt = Math.round(Number(injected[1]) * 1000);
      }
      const elapsedMs = endedAt - signalledAt;
      const hung = outcome === null || elapsedMs > HUNG_AFTER_MS;
      // What of this run is still there: looked at for up to 3 s (a process that got TERM may still be on its way out).
      let left = processesWithToken(token).filter(pid => pid !== child.pid);
      for (let tenth = 0; left.length > 0 && tenth < 30; tenth += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
        left = processesWithToken(token).filter(pid => pid !== child.pid);
      }
      const leftPrograms = left.map(programOf).sort();
      // A failing run must not leave its processes to the rest of the file.
      for (const pid of processesWithToken(token)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
      try { child.kill('SIGKILL'); } catch { /* gone */ }
      const { code, signal } = await exited;
      return {
        hung, elapsedMs, stopLineMs: stopLineAt ? stopLineAt - signalledAt : null, lockFreeAtExit, lockHoldersAtExit, leftPrograms, stderr, trace, primaryBefore, secondaryBefore, killedBy: signal,
        code: signal ? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal]! : code
      };
    }

    async function expectStoppedCleanly(probe: Probe, result: Awaited<ReturnType<typeof runSignalProbe>>) {
      const expectedCode = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 }[probe.signal as 'SIGTERM' | 'SIGINT' | 'SIGHUP'];
      expect(result.hung, `${probe.name}: the script ended by itself (it did not hang); left: ${result.leftPrograms.join(' ') || 'none'}, run lock free: ${result.lockFreeAtExit}`).toBe(false);
      expect(result.code, `${probe.name}: exit code`).toBe(expectedCode);
      expect(result.elapsedMs, `${probe.name}: from the signal to the end of the script`).toBeLessThan(STOP_BOUND_MS);
      expect(result.lockFreeAtExit, `${probe.name}: the run lock is free when the script has exited`).toBe(true);
      expect(result.leftPrograms, `${probe.name}: no process of the run is left (pg_dump, gpg, tar, stand-ins)`).toEqual([]);
      expect(result.stderr, `${probe.name}: nothing of the tree outlived the stop wait`).not.toContain('still running after');
      expect((await readdir(root)).filter(name => /^kanei-backup-work-/.test(name)), `${probe.name}: no work folder`).toEqual([]);
      expect((await readdir(primary)).sort(), `${probe.name}: nothing new in the primary destination`).toEqual(result.primaryBefore);
      expect((await readdir(secondary)).sort(), `${probe.name}: nothing new in the secondary destination`).toEqual(result.secondaryBefore);
      const attempt = await lastAttempt();
      expect(attempt.status).toBe('failed');
      expect(attempt.reason).toBe(`terminated by ${probe.signal}`);
      for (let tenth = 0; tenth < 100 && (await idleSnapshotSessions() > 0 || await databaseExists(verifyDb)); tenth += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      expect(await idleSnapshotSessions(), `${probe.name}: no snapshot session left`).toBe(0);
      expect(await databaseExists(verifyDb), `${probe.name}: the verification database is gone`).toBe(false);
    }

    /** The N-th setpgid line of the trace: [child, group]. */
    function setpgidCall(trace: string, n: number): [number, number] | null {
      const calls = [...trace.matchAll(/^\d+\.\d+ setpgid\((\d+), (\d+)\)/gm)];
      const call = calls[n - 1];
      return call ? [Number(call[1]), Number(call[2])] : null;
    }

    it.each([
      { moment: 'before the dump pipeline (at the start of the snapshot coproc)', inject: 1, signal: 'SIGTERM' as const, leader: true },
      { moment: 'while the dump pipeline is being started (pg_dump forked, gpg not yet)', inject: 2, signal: 'SIGTERM' as const, leader: true },
      { moment: 'while the dump pipeline is being started, SIGINT', inject: 2, signal: 'SIGINT' as const, leader: true },
      { moment: 'while the dump pipeline is being started, SIGHUP', inject: 2, signal: 'SIGHUP' as const, leader: true },
      { moment: 'just after the dump pipeline has started (gpg forked)', inject: 3, signal: 'SIGTERM' as const, leader: false },
      { moment: 'while the document pipeline is being started (tar forked, gpg not yet)', inject: 4, signal: 'SIGTERM' as const, leader: true },
      // p7/sigterm2 Low-4: the restore proof is a background job too (its own group), started with the signals recorded only
      { moment: 'while the restore proof job is being started (p7/sigterm2 Low-4)', inject: 6, signal: 'SIGTERM' as const, leader: true }
    ])('$signal $moment: ends in bounded time with its code, no process, the lock free, no partial file', async ({ moment, inject, signal, leader }) => {
      const probe: Probe = { name: `inject-${inject}-${signal}`, signal, inject, dump: await paddedDump() };
      const result = await runSignalProbe(probe);
      // The signal went in at the setpgid it was meant for: a job leader (its own group) or a member joining the group before it.
      const call = setpgidCall(result.trace, inject);
      expect(call, `${moment}: setpgid call ${inject} is in the trace`).not.toBeNull();
      if (leader) expect(call![0], `${moment}: call ${inject} makes a new group`).toBe(call![1]);
      else expect(call![1], `${moment}: call ${inject} joins the group of call ${inject - 1}`).toBe(setpgidCall(result.trace, inject - 1)![0]);
      expect(result.trace, `${moment}: the signal was injected`).toMatch(new RegExp(`--- ${signal} \\{si_signo=${signal}, si_code=SI_KERNEL\\} ---`));
      await expectStoppedCleanly(probe, result);
    }, 120_000);

    /** A folder with a tar that, for the document archive (--create), first writes 1 MiB (more than a pipe holds), then runs the real tar. */
    async function paddedTarPath() {
      const realTar = (await execFileAsync('sh', ['-c', 'command -v tar'])).stdout.trim();
      const folder = path.join(probeDir, 'padded-tar-bin');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(path.join(folder, 'tar'), [
        '#!/bin/sh',
        'case " $* " in *" --create "*) head -c 1048576 /dev/zero ;; esac',
        `exec ${JSON.stringify(realTar)} "$@"`
      ].join('\n') + '\n', { mode: 0o700 });
      return `${folder}:${process.env.PATH ?? ''}`;
    }

    // p7/sigterm2 Low-2: the row above (inject 4) passes without the deferral around the document pipeline too, because the test
    // documents are small: tar's output fits in the pipe, tar ends, and a trap that waits for it goes on. Real documents are larger
    // than a pipe holds. Here tar first writes 1 MiB, so a trap that ran between tar and gpg would wait for a tar that waits for a
    // reader that does not exist yet: the script would hang (p7-sigterm-accept mutant A1 survived; this run must fail with it).
    it('SIGTERM while the document pipeline is being started, with an archive larger than a pipe holds: ends in bounded time with 143, no process, the lock free, no partial file', async () => {
      const probe: Probe = { name: 'inject-4-padded-tar', signal: 'SIGTERM', inject: 4, dump: await paddedDump(), env: { PATH: await paddedTarPath() } };
      const result = await runSignalProbe(probe);
      const call = setpgidCall(result.trace, 4);
      expect(call, 'setpgid call 4 (tar, the document pipeline leader) is in the trace').not.toBeNull();
      expect(call![0], 'call 4 makes a new group').toBe(call![1]);
      expect(result.trace, 'the signal was injected').toMatch(/--- SIGTERM \{si_signo=SIGTERM, si_code=SI_KERNEL\} ---/);      await expectStoppedCleanly(probe, result);
    }, 120_000);

    /** The setpgid and rt_sigaction lines of a trace, in order (rt_sigaction: the signal it sets; setpgid: [child, group]). */
    function traceCalls(trace: string) {
      return [...trace.matchAll(/^\d+\.\d+ (setpgid|rt_sigaction)\((\w+), ([^,)]*)/gm)].map(match => ({ call: match[1]!, first: match[2]!, second: match[3]!, at: match.index! }));
    }

    /**
     * The rt_sigaction (its number among the rt_sigaction calls, 1 = the first) with which bash first sets `signal` after the dump
     * pipeline has started (the 3rd setpgid: gpg joins the group of pg_dump) and before the next job is started (the 4th setpgid).
     * That is where resume_signals puts the traps back. null when there is none.
     */
    function firstSigactionAfterDumpStart(trace: string, signal: NodeJS.Signals): number | null {
      const calls = traceCalls(trace);
      let setpgids = 0;
      let sigactions = 0;
      for (const entry of calls) {
        if (entry.call === 'setpgid') { setpgids += 1; if (setpgids > 3) return null; continue; }
        sigactions += 1;
        if (setpgids === 3 && entry.first === signal) return sigactions;
      }
      return null;
    }

    // p7/sigterm2 Low-1: resume_signals once began with `trap - TERM INT HUP` and only then put the saved traps back with `eval`. A
    // signal between the two took bash's own action: the script died without on_signal (no stop of pg_dump and gpg, which run in
    // their own groups; cleanup ran with status 0, so no failure record and no alert). The moment is the first rt_sigaction for that
    // signal after the dump pipeline has started (where the traps are put back); its number is read from a trace of the same run
    // shape (the baseline: a TERM at the 3rd setpgid, as inject 3 above), and the run that injects there asserts it was that call.
    describe('a signal at the moment resume_signals puts the traps back after the dump pipeline has started (p7/sigterm2 Low-1)', () => {
      let baseline = '';

      beforeAll(async () => {
        const probe: Probe = { name: 'resume-baseline', signal: 'SIGTERM', inject: 3, traceSigaction: true, dump: await paddedDump() };
        const result = await runSignalProbe(probe);
        await expectStoppedCleanly(probe, result);
        baseline = result.trace;
      }, 120_000);

      it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s there goes through on_signal: its code, no process, the lock free, the failure recorded', async (signal) => {
        let when = firstSigactionAfterDumpStart(baseline, signal);
        expect(when, `the baseline trace has an rt_sigaction(${signal}) after the 3rd setpgid`).not.toBeNull();
        // The number of rt_sigaction calls before the dump is not the same in every run: bash sets and restores a SIGINT handler
        // around a foreground wait only when the child has not ended yet (2 calls more or less per such wait). So a run that
        // missed the target (its trace shows the target at another number) is not judged; the next run aims at the number that run
        // showed. Only a run whose target is the very call the signal went in at is judged, and that is asserted below.
        let probe: Probe = { name: `resume-window-${signal}`, signal, inject: when!, injectCall: 'rt_sigaction', dump: await paddedDump() };
        let result = await runSignalProbe(probe);
        const tried: string[] = [];
        for (let attempt = 1; attempt < 8 && firstSigactionAfterDumpStart(result.trace, signal) !== when; attempt += 1) {
          const seen = firstSigactionAfterDumpStart(result.trace, signal);
          tried.push(`${when}->${seen ?? 'not reached'}`);
          if (seen !== null) when = seen;
          probe = { ...probe, inject: when! };
          result = await runSignalProbe(probe);
        }
        // The signal went in at the call it was meant for: the when-th rt_sigaction is the one that sets this signal, after the 3rd
        // setpgid and before a 4th, and the injected signal is the next line of the trace.
        expect(firstSigactionAfterDumpStart(result.trace, signal), `${signal}: rt_sigaction ${when} of this run is the target call (missed runs: ${tried.join(', ') || 'none'})`).toBe(when);
        const lines = result.trace.split('\n');
        const sigactionLines = lines.map((text, index) => ({ text, index })).filter(({ text }) => /^\d+\.\d+ rt_sigaction\(/.test(text));
        const target = sigactionLines[when! - 1];
        expect(target?.text, `${signal}: call ${when} sets ${signal}`).toMatch(new RegExp(`^\\d+\\.\\d+ rt_sigaction\\(${signal}, `));
        expect(lines[target!.index + 1], `${signal}: injected right after that call`).toMatch(new RegExp(`^\\d+\\.\\d+ --- ${signal} \\{si_signo=${signal}, si_code=SI_KERNEL\\} ---$`));
        expect(result.killedBy, `${signal}: the script exited through its trap, it was not killed by the signal`).toBeNull();
        await expectStoppedCleanly(probe, result);
      }, 120_000);
    });

    it('SIGTERM during the dump (a pg_dump that is running) stops it and its child, frees the lock, leaves nothing', async () => {
      const started = path.join(probeDir, 'busy-dump-started');
      const probe: Probe = { name: 'during-dump', signal: 'SIGTERM', dump: await busyDump(started), afterFile: started };
      await expectStoppedCleanly(probe, await runSignalProbe(probe));
    }, 120_000);

    it('SIGTERM during the database encryption (a gpg that is running) stops gpg and pg_dump, frees the lock, leaves nothing', async () => {
      const started = path.join(probeDir, 'busy-gpg-started');
      const probe: Probe = { name: 'during-gpg', signal: 'SIGTERM', dump: await paddedDump(), afterFile: started, env: { PATH: await busyGpgPath(started) } };
      await expectStoppedCleanly(probe, await runSignalProbe(probe));
    }, 120_000);

    // p7/sigterm2 Low-4: the restore proof stage ran "$restore_script" in the foreground, so a TERM, INT or HUP to the script alone
    // waited until the whole restore proof had ended. It is now a job the script waits for; the trap stops its tree at once.
    it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s during the restore proof (a restore script that is running) stops it and its child at once, frees the lock, leaves nothing', async (signal) => {
      const started = path.join(probeDir, `sleeping-restore-started-${signal}`);
      const restore = await writeProbeFile(`sleeping-restore-${signal}.sh`, [
        '#!/bin/sh',
        'sleep 30 &',
        `: > ${JSON.stringify(started)}`,
        'wait',
        'exit 0'
      ]);
      const probe: Probe = { name: `during-restore-${signal}`, signal, dump: realDump, afterFile: started, env: { BACKUP_RESTORE_SCRIPT: restore } };
      const result = await runSignalProbe(probe);
      await expectStoppedCleanly(probe, result);
      expect(result.killedBy, `${signal}: the script exited through its trap (it was not killed by the signal)`).toBeNull();
    }, 120_000);

    it('a child that misses the first TERM (as one forked by bash that has not yet exec\'d) is reached by the TERM sent again', async () => {
      const started = path.join(probeDir, 'deaf-at-first-started');
      const probe: Probe = { name: 'deaf-at-first', signal: 'SIGTERM', dump: await deafAtFirstDump(started), afterFile: started };
      const result = await runSignalProbe(probe);
      // p7/sigterm2 Low-3: the bound pins the half-second interval of the TERM sent again. The stand-in hears TERM from 1 s after it
      // started; with a TERM every 0.5 s it is stopped by about 1.5 s (0.9-1.9 s on a loaded machine, 30 runs), with one every 5 s
      // only after 5 s (p7-sigterm-accept mutant A5: 5.76 s, which the former bound of 8 s let pass).
      // p7/sigterm3: elapsedMs runs from the TERM (sent once the stand-in has said it started) to the end of the script: the start of
      // the run (lock, snapshot, keyring) is not in it, the 1 s the stand-in is deaf and the script's own cleanup are. It is printed,
      // so a run on a loaded machine shows how near the bound it came (the test's own time, shown by vitest, includes the start).
      console.info(`deaf-at-first: signal to end ${result.elapsedMs} ms (bound 3000 ms), load ${loadavg()[0]!.toFixed(2)}`);
      expect(result.elapsedMs, 'stopped by a TERM sent again within half a second of the stand-in hearing it').toBeLessThan(3_000);
      await expectStoppedCleanly(probe, result);
    }, 120_000);

    it('a process that joins the tree after the first TERM is listed and stopped too (the TERM sent again re-reads the tree)', async () => {
      // The stand-in misses the first TERM, then starts a child (node, which sets its own TERM handler, so the ignored TERM is not
      // inherited) and ends at a TERM WITHOUT stopping that child. The child was not in the first list: only a list read again reaches it.
      const started = path.join(probeDir, 'late-child-started');
      const dump = await writeProbeFile('late-child-dump.sh', [
        '#!/bin/sh',
        "trap '' TERM",
        `if [ "$1" = "--version" ]; then exec ${JSON.stringify(realDump)} --version; fi`,
        `: > ${JSON.stringify(started)}`,
        'sleep 1',
        `node -e "process.on('SIGTERM', () => process.exit(0)); setTimeout(() => undefined, 30000)" ${JSON.stringify(path.join(probeDir, 'late-child'))} &`,
        "trap 'exit 143' TERM",
        'wait $!',
        'exit 29'
      ]);
      const probe: Probe = { name: 'late-child', signal: 'SIGTERM', dump, afterFile: started };
      await expectStoppedCleanly(probe, await runSignalProbe(probe));
    }, 120_000);

    // p7/sigterm3 Low-1 (p7-sigterm2-accept Low-1, evidence/grandchild-window.sh): the dump stand-in forks one more process AT the
    // TERM and ends at once. That process was forked after the stop listed the tree, and its parent is gone: it is in no list of the
    // tree (init adopted it). It is still in the dump pipeline's process group, which the shared stop (scripts/lib/stop-tree.sh,
    // remember_job_group) reads once more before it returns. backup-kanei.sh's own former copy of the stop read the tree only and
    // returned as soon as the listed processes had ended: that process was left running (5/5 in the model).
    it('a process the dump forks at the TERM, as it ends, is stopped too (found in the pipeline\'s process group)', async () => {
      const started = path.join(probeDir, 'fork-at-term-started');
      const dump = await writeProbeFile('fork-at-term-dump.sh', [
        '#!/bin/sh',
        `if [ "$1" = "--version" ]; then exec ${JSON.stringify(realDump)} --version; fi`,
        "trap 'sleep 30 >/dev/null 2>&1 & exit 143' TERM",
        `: > ${JSON.stringify(started)}`,
        // short foreground sleeps, so the trap runs within 50 ms of the TERM
        'while :; do sleep 0.05; done'
      ]);
      const probe: Probe = { name: 'fork-at-term', signal: 'SIGTERM', dump, afterFile: started };
      await expectStoppedCleanly(probe, await runSignalProbe(probe));
    }, 120_000);

    // p7/sigterm3 Low-3: a second signal while the EXIT cleanup drops the verification database (a dropdb that takes 2 s, then the real
    // one). Before, on_signal ran once that dropdb was over and exited inside the cleanup: the failure record, the removal of the work
    // folder and the alert were skipped, and the code was the second signal's. Now the cleanup ignores it: the code and the failure
    // reason are the first signal's, the database is dropped, the work folder removed, the alert sent once.
    it.each(['SIGHUP', 'SIGTERM', 'SIGINT'] as const)('a TERM during the restore proof, then %s during the cleanup\'s dropdb: 143, the cleanup runs to its end', async (second) => {
      const started = path.join(probeDir, `cleanup-${second}-restore-started`);
      const dropStarted = path.join(probeDir, `cleanup-${second}-dropdb-started`);
      const dropCalls = path.join(probeDir, `cleanup-${second}-dropdb-calls`);
      await rm(dropStarted, { force: true });
      await rm(dropCalls, { force: true });
      const restore = await writeProbeFile(`cleanup-${second}-restore.sh`, [
        '#!/bin/sh',
        'sleep 30 &',
        `: > ${JSON.stringify(started)}`,
        'wait',
        'exit 0'
      ]);
      const realDropdb = (await execFileAsync('sh', ['-c', 'command -v dropdb'])).stdout.trim();
      const folder = path.join(probeDir, `cleanup-${second}-bin`);
      await mkdir(folder, { recursive: true, mode: 0o700 });
      // the second dropdb of the run is the cleanup's (the first resets the verification database before createdb)
      await writeFile(path.join(folder, 'dropdb'), [
        '#!/bin/sh',
        `echo call >> ${JSON.stringify(dropCalls)}`,
        `if [ "$(wc -l < ${JSON.stringify(dropCalls)})" -ge 2 ]; then : > ${JSON.stringify(dropStarted)}; sleep 2; fi`,
        `exec ${JSON.stringify(realDropdb)} "$@"`
      ].join('\n') + '\n', { mode: 0o700 });
      const alerts = await failedAlertCount();
      const probe: Probe = {
        name: `cleanup-second-${second}`, signal: 'SIGTERM', dump: realDump, afterFile: started, second: { afterFile: dropStarted, signal: second },
        env: { BACKUP_RESTORE_SCRIPT: restore, PATH: `${folder}:${process.env.PATH ?? ''}` }
      };
      const result = await runSignalProbe(probe);
      expect(result.killedBy, `${probe.name}: the script exited through its trap`).toBeNull();
      await expectStoppedCleanly(probe, result);
      expect(await failedAlertCount() - alerts, `${probe.name}: the failure alert was sent once`).toBe(1);
    }, 120_000);

    // p7/sigterm4 Low-7 (p7-sigterm3-accept Low-7): the backup with the REAL restore-verification.sh (and the real lib), a TERM to the
    // backup while the restore proof decrypts the database (a gpg stand-in for that one decryption only, which says it started and
    // takes 30 s; every other gpg is the real one), and an rm first on PATH that writes its start, takes 1.5 s, runs the real rm and
    // writes its end. The backup's stop sends TERM to its whole tree every half second, the restore proof's cleanup rm included: that
    // rm must run to its end (it ignores TERM, from the restore cleanup's `trap ''`), and no kanei-restore-* work folder is left.
    it('SIGTERM to the backup while the real restore proof decrypts: the restore cleanup\'s rm runs to its end, no kanei-restore-* is left (p7/sigterm4 Low-7)', async () => {
      const started = path.join(probeDir, 'real-restore-decrypt-started');
      const rmLog = path.join(probeDir, 'real-restore-rm-log');
      await rm(rmLog, { force: true });
      const realRm = (await execFileAsync('sh', ['-c', 'command -v rm'])).stdout.trim();
      const folder = path.join(probeDir, 'real-restore-bin');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(path.join(folder, 'gpg'), [
        '#!/bin/sh',
        'case " $* " in',
        `  *" --decrypt "*database.dump.gpg" "*) trap 'kill $pause 2>/dev/null; exit 143' TERM; : > ${JSON.stringify(started)}; sleep 30 & pause=$!; wait $pause; exit 29 ;;`,
        'esac',
        `exec ${JSON.stringify(realGpg)} "$@"`
      ].join('\n') + '\n', { mode: 0o700 });
      await writeFile(path.join(folder, 'rm'), [
        '#!/bin/sh',
        'for last; do :; done',
        'case "$last" in *kanei-restore-*) who=restore ;; *kanei-backup-work-*) who=backup ;; *) exec ' + JSON.stringify(realRm) + ' "$@" ;; esac',
        `echo "start $who" >> ${JSON.stringify(rmLog)}`,
        'sleep 1.5',
        `${JSON.stringify(realRm)} "$@"`,
        'status=$?',
        `echo "end $who" >> ${JSON.stringify(rmLog)}`,
        'exit "$status"'
      ].join('\n') + '\n', { mode: 0o700 });
      const probe: Probe = { name: 'real-restore-term', signal: 'SIGTERM', dump: realDump, afterFile: started, env: { PATH: `${folder}:${process.env.PATH ?? ''}` } };
      const result = await runSignalProbe(probe);
      const log = existsSync(rmLog) ? (await readFile(rmLog, 'utf8')).split('\n').filter(Boolean) : [];
      expect(log, `${probe.name}: each rm ran from its start to its end (the restore proof's first, then the backup's work folder)`).toEqual(['start restore', 'end restore', 'start backup', 'end backup']);
      expect((await readdir(root)).filter(name => /^kanei-restore-/.test(name)), `${probe.name}: no kanei-restore-* work folder is left`).toEqual([]);
      await expectStoppedCleanly(probe, result);
    }, 120_000);

    // p7/sigterm4 Low-3 (p7-sigterm3-accept Low-3, evidence/models/gap.sh): a second, other signal during the stop wait (before the
    // cleanup) ran its own trap inside the first: a stop wait of its own (the run took one wait longer) and that signal's code and
    // failure_reason. The stop now records the other signals only; the code and the reason are the first signal's. The restore proof
    // stand-in does not hear TERM, so the stop waits its full BACKUP_STOP_WAIT_SECONDS (2 s) and says so once on stderr.
    // The stop wait's line: ~2.16 s after the first signal with one wait, 2.70 s before for a second signal 0.5 s later (its own
    // wait); the 1.5 s row pins the time against 3 s (the 2 s wait + 1 s).
    it.each([
      ['SIGTERM', 'SIGHUP', 143, 500], ['SIGHUP', 'SIGTERM', 129, 500], ['SIGINT', 'SIGTERM', 130, 500], ['SIGTERM', 'SIGHUP', 143, 1500]
    ] as const)('%s during the restore proof and %s later, in the stop wait: the first signal\'s code (%s) and reason, one stop wait (second after %s ms, p7/sigterm4 Low-3)', async (first, second, code, delayMs) => {
      const started = path.join(probeDir, `two-signals-${first}-${delayMs}-started`);
      const restore = await writeProbeFile(`two-signals-${first}-${delayMs}-restore.sh`, [
        '#!/bin/sh',
        "trap '' TERM",
        'sleep 30 &',
        `: > ${JSON.stringify(started)}`,
        'wait',
        'exit 0'
      ]);
      const probe: Probe = {
        name: `two-signals-${first}-${delayMs}`, signal: first, dump: realDump, afterFile: started, second: { delayMs, signal: second },
        env: { BACKUP_RESTORE_SCRIPT: restore, BACKUP_STOP_WAIT_SECONDS: '2' }
      };
      const result = await runSignalProbe(probe);
      expect(result.hung, `${probe.name}: the script ended by itself`).toBe(false);
      expect(result.killedBy, `${probe.name}: the script exited through its trap`).toBeNull();
      console.info(`${probe.name}: signal to the stop wait's line ${result.stopLineMs} ms, to the end ${result.elapsedMs} ms, load ${loadavg()[0]!.toFixed(2)}`);
      expect(result.code, `${probe.name}: the first signal's code`).toBe(code);
      expect((await lastAttempt()).reason, `${probe.name}: the first signal's reason`).toBe(`terminated by ${first}`);
      const waits = result.stderr.match(/backup process tree \(children and descendants\) still running after 2s/g) ?? [];
      expect(waits, `${probe.name}: one stop wait, not one more for the second signal`).toHaveLength(1);
      expect(result.stopLineMs, `${probe.name}: the stop wait ended 2 s after the first signal (+1 s), not 2 s after the second`).toBeLessThan(3_000);
      expect(result.elapsedMs, `${probe.name}: from the first signal to the end: one stop wait and the cleanup`).toBeLessThan(4_500);
      expect(result.lockFreeAtExit, `${probe.name}: the run lock is free`).toBe(true);
      expect((await readdir(root)).filter(name => /^kanei-backup-work-/.test(name)), `${probe.name}: no work folder`).toEqual([]);
      for (let tenth = 0; tenth < 100 && await databaseExists(verifyDb); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
      expect(await databaseExists(verifyDb), `${probe.name}: the verification database is gone`).toBe(false);
    }, 120_000);

    // p7/sigterm4 Medium-1 (p7-sigterm3-accept Medium-1): the EXIT cleanup's dropdb and alert command run under run_bounded, which
    // starts the step function in a subshell; that subshell kept a copy of the run lock fd (bash saves fd 9 above 10 for the
    // `9>&-` of the call) while it waited for the step. A step left running past its limit then kept the run lock after the script
    // had exited: the next run was refused ("another backup is already running") until it ended. Each step function now ends with
    // exec, so the process left is the step itself and it has no lock fd. Here both steps never end (they ignore TERM, inherited
    // from the cleanup's `trap ''`) and their limits are 1 s.
    it('a TERM during the restore proof, a cleanup dropdb and an alert that never end: both left past their 1 s limits, the run lock is free and held by no process at exit (p7/sigterm4 Medium-1)', async () => {
      const started = path.join(probeDir, 'left-steps-restore-started');
      const dropCalls = path.join(probeDir, 'left-steps-dropdb-calls');
      const stepPids = path.join(probeDir, 'left-steps-pids');
      for (const file of [dropCalls, stepPids]) await rm(file, { force: true });
      const restore = await writeProbeFile('left-steps-restore.sh', ['#!/bin/sh', 'sleep 30 &', `: > ${JSON.stringify(started)}`, 'wait', 'exit 0']);
      const realDropdb = (await execFileAsync('sh', ['-c', 'command -v dropdb'])).stdout.trim();
      const folder = path.join(probeDir, 'left-steps-bin');
      await mkdir(folder, { recursive: true, mode: 0o700 });
      // the first dropdb (the reset before createdb) is the real one; the second (the cleanup's) writes its pid and sleeps
      await writeFile(path.join(folder, 'dropdb'), [
        '#!/bin/sh',
        `echo call >> ${JSON.stringify(dropCalls)}`,
        `if [ "$(wc -l < ${JSON.stringify(dropCalls)})" -ge 2 ]; then echo "dropdb $$" >> ${JSON.stringify(stepPids)}; exec sleep 300; fi`,
        `exec ${JSON.stringify(realDropdb)} "$@"`
      ].join('\n') + '\n', { mode: 0o700 });
      const alert = await writeProbeFile('left-steps-alert.sh', ['#!/bin/sh', `echo "alert $$" >> ${JSON.stringify(stepPids)}`, 'exec sleep 300']);
      const probe: Probe = {
        name: 'left-steps', signal: 'SIGTERM', dump: realDump, afterFile: started,
        env: {
          BACKUP_RESTORE_SCRIPT: restore, PATH: `${folder}:${process.env.PATH ?? ''}`, BACKUP_ALERT_CMD: alert,
          BACKUP_DROPDB_TIMEOUT_SECONDS: '1', BACKUP_ALERT_TIMEOUT_SECONDS: '1'
        }
      };
      try {
        const result = await runSignalProbe(probe);
        expect(result.hung, `${probe.name}: the script ended by itself; left: ${result.leftPrograms.join(' ')}`).toBe(false);
        expect(result.code, `${probe.name}: exit code`).toBe(143);
        expect(result.lockHoldersAtExit, `${probe.name}: no process has the run lock file open when the script has exited`).toEqual([]);
        expect(result.lockFreeAtExit, `${probe.name}: the run lock is free when the script has exited`).toBe(true);
        const steps = existsSync(stepPids) ? (await readFile(stepPids, 'utf8')).split('\n').filter(Boolean) : [];
        const dropPid = steps.find(line => line.startsWith('dropdb '))?.split(' ')[1];
        const alertPid = steps.find(line => line.startsWith('alert '))?.split(' ')[1];
        expect(dropPid, `${probe.name}: the cleanup's dropdb started`).toMatch(/^\d+$/);
        expect(alertPid, `${probe.name}: the alert command started`).toMatch(/^\d+$/);
        // the pid named on stderr is the step itself (exec'd by its function), not a shell around it
        expect(result.stderr).toContain(`isolated verification database cleanup (dropdb) still running after 1s (pid ${dropPid}); it was left running`);
        expect(result.stderr).toContain(`backup alert command still running after 1s (pid ${alertPid}); it was left running`);
        expect(result.leftPrograms, `${probe.name}: what is left is the two steps only`).toEqual(['sleep', 'sleep']);
        expect((await lastAttempt()).reason).toBe('terminated by SIGTERM');
        expect((await readdir(root)).filter(name => /^kanei-backup-work-/.test(name)), `${probe.name}: no work folder`).toEqual([]);
      } finally {
        // the stand-in dropdb did not drop the verification database (runSignalProbe has KILLed the steps by the run's token)
        await dropDatabase(verifyDb);
      }
    }, 120_000);
  });

  describe('concurrency, snapshot, credentials, and work-area behavior', () => {
    const dbPassword = decodeURIComponent(new URL(databaseUrl).password);
    const realPgDump = () => execFileAsync('sh', ['-c', 'command -v pg_dump']).then(value => value.stdout.trim());
    async function workDirs() {
      return (await readdir(root)).filter(name => /^kanei-backup-work-/.test(name));
    }
    async function scanForPassword(directory: string): Promise<string[]> {
      const hits: string[] = [];
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const full = path.join(directory, entry.name);
        if (entry.isDirectory()) { hits.push(...await scanForPassword(full)); continue; }
        if (!entry.isFile()) continue;
        if (/pgpass/i.test(entry.name)) hits.push(`${entry.name} (name)`);
        if (!entry.name.endsWith('.gpg') && (await readFile(full)).includes(dbPassword)) hits.push(entry.name);
      }
      return hits;
    }
    async function sleepingDump(name: string, seconds: number, beforeDump = '') {
      const wrapper = path.join(root, name);
      const real = await realPgDump();
      await writeFile(wrapper, [
        '#!/bin/sh',
        // The trap comes first (p7/sigterm): a TERM during the lines before the sleep must end the wrapper too, not be lost on
        // the way. The sleep is a background job so SIGTERM ends the wrapper and its sleep together.
        `trap 'kill $pause 2>/dev/null; exit 143' TERM`,
        'if [ "$1" = "--version" ]; then exec ' + JSON.stringify(real) + ' --version; fi',
        beforeDump,
        `sleep ${seconds} & pause=$!`,
        'wait $pause',
        'trap - TERM',
        'exec ' + JSON.stringify(real) + ' "$@"'
      ].join('\n'), { mode: 0o700 });
      return wrapper;
    }
    async function waitFor(check: () => Promise<boolean>, what: string) {
      for (let i = 0; i < 150; i += 1) {
        if (await check()) return;
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw new Error(`timed out waiting for ${what}`);
    }
    function spawnBackup(extra: Record<string, string>) {
      return spawn(path.join(repo, 'scripts/backup-kanei.sh'), [], {
        cwd: repo,
        env: {
          ...process.env, DATABASE_URL: sourceUrl, TMPDIR: root, BACKUP_ROOT: primary,
          BACKUP_SECONDARY_ROOT: secondary, BACKUP_STATE_DIR: state, DOCUMENT_STORAGE_DIR: documents,
          BACKUP_GPG_PUBLIC_KEY: primaryKey, BACKUP_GPG_HOMEDIR: gpgHome, BACKUP_VERIFY_DATABASE_URL: verifyUrl,
          BACKUP_ALERT_CMD: alertCommand, BACKUP_MIN_FREE_MB: '1', KANEI_PREFLIGHT_TMPDIR: gpgParent, ...extra
        },
        stdio: ['ignore', 'pipe', 'pipe']
      });
    }
    function exitOf(child: ReturnType<typeof spawn>) {
      return new Promise<{ code: number | null; signal: NodeJS.Signals | null; stderr: string }>(resolve => {
        let stderr = '';
        child.stderr?.on('data', chunk => { stderr += chunk; });
        child.stdout?.on('data', () => undefined);
        child.once('exit', (code, signal) => resolve({ code, signal, stderr }));
      });
    }

    // p7/sigterm item 4: the wrapper's TERM trap is its first line, so a TERM while it is still on the lines before its sleep (here:
    // inside beforeDump) ends it through the trap (143) instead of the default action.
    // p7/sigterm2 Low-7: the TERM comes during beforeDump's `sleep 3` (3 s, not 1 s: a TERM that came only after the lines before the
    // sleep had ended would reach a trap set later too, mutant M8), so the wrapper never gets to its own `sleep 25.<pid>`. The last
    // assertion therefore only shows that this sleep was never started; that the trap stops a sleep that IS running is the next test.
    it('the sleeping pg_dump wrapper ends with 143 at a TERM on the lines before its sleep (the trap is its first line), and never starts that sleep', async () => {
      const marker = path.join(root, 'sleeping-wrapper-before');
      await rm(marker, { force: true });
      const seconds = Number(`25.${process.pid}`); // a sleep no other process uses: only the wrapper's own is counted
      const duration = String(seconds);
      const wrapper = await sleepingDump('sleeping-wrapper-check.sh', seconds, `: > ${JSON.stringify(marker)}; sleep 3`);
      const child = spawn(wrapper, ['--format=custom'], { stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      for (let tenth = 0; tenth < 100 && !existsSync(marker); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
      expect(existsSync(marker)).toBe(true);
      child.kill('SIGTERM');
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      const result = await exited;
      clearTimeout(timer);
      expect(result).toEqual({ code: 143, signal: null });
      await new Promise(resolve => setTimeout(resolve, 300));
      expect((await execFileAsync('ps', ['-eo', 'args'])).stdout.split('\n').filter(line => line === `sleep ${duration}`)).toEqual([]);
    }, 60_000);

    // p7/sigterm2 Low-7: the moment the test above does not reach. The TERM comes while the wrapper is in its own sleep (asserted:
    // that sleep, a child of the wrapper, is running before the TERM is sent); the trap must end the wrapper with 143 AND stop that
    // sleep (a trap that only exits would leave it running for 25 s more).
    it('the sleeping pg_dump wrapper ends with 143 at a TERM during its own sleep, and stops that sleep (none of its own is left)', async () => {
      const seconds = Number(`25.${process.pid}7`); // a sleep no other process uses (not the one of the test above)
      const duration = String(seconds);
      const wrapper = await sleepingDump('sleeping-wrapper-during.sh', seconds);
      const child = spawn(wrapper, ['--format=custom'], { stdio: 'ignore' });
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
      /** The wrapper's own sleep: program sleep, argument `duration`, parent the wrapper. */
      const ownSleeps = () => readdirSync('/proc').filter(entry => /^\d+$/.test(entry)).filter(entry => {
        try {
          const args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0');
          const parent = readFileSync(`/proc/${entry}/stat`, 'utf8').split(') ')[1]?.split(' ')[1];
          return path.basename(args[0] ?? '') === 'sleep' && args[1] === duration && parent === String(child.pid);
        } catch { return false; }
      }).map(Number);
      let sleeps = ownSleeps();
      for (let tenth = 0; tenth < 100 && sleeps.length === 0; tenth += 1) {
        await new Promise(resolve => setTimeout(resolve, 100));
        sleeps = ownSleeps();
      }
      try {
        expect(sleeps, 'the wrapper is in its own sleep when the TERM is sent').toHaveLength(1);
        child.kill('SIGTERM');
        const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
        const result = await exited;
        clearTimeout(timer);
        expect(result).toEqual({ code: 143, signal: null });
        for (let tenth = 0; tenth < 20 && processIsRunning(sleeps[0]!); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
        expect(processIsRunning(sleeps[0]!), 'the sleep the wrapper started was stopped by its trap').toBe(false);
        expect((await execFileAsync('ps', ['-eo', 'args'])).stdout.split('\n').filter(line => line === `sleep ${duration}`)).toEqual([]);
      } finally {
        // a sleep left by a failing run: only a process that is still `sleep <duration>` (the pid not reused since)
        for (const pid of sleeps) {
          try { if (readFileSync(`/proc/${pid}/cmdline`, 'utf8') === `sleep\0${duration}\0`) process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
        }
        try { child.kill('SIGKILL'); } catch { /* gone */ }
      }
    }, 60_000);

    it('refuses a second run without touching the first run work folder or state', async () => {
      const slow = await sleepingDump('slow-lock-dump.sh', 6);
      const first = spawnBackup({ PG_DUMP_CMD: slow });
      const firstExit = exitOf(first);
      await waitFor(async () => (await workDirs()).length === 1 && await databaseExists(verifyDb), 'first run work folder');
      const workName = (await workDirs())[0]!;
      const stateBefore = existsSync(path.join(state, 'last-attempt.json'))
        ? await readFile(path.join(state, 'last-attempt.json'), 'utf8') : null;
      const second = await runBackup({ TMPDIR: root, PG_DUMP_CMD: slow }).then(() => null, (error: { code?: number; stderr?: string }) => error);
      expect(second?.code).toBe(2);
      expect(second?.stderr).toContain('another backup is already running');
      expect(await workDirs()).toEqual([workName]);
      expect(await readdir(path.join(root, workName))).not.toHaveLength(0);
      expect(existsSync(path.join(state, 'last-attempt.json')) ? await readFile(path.join(state, 'last-attempt.json'), 'utf8') : null).toBe(stateBefore);
      expect(await databaseExists(verifyDb)).toBe(true);
      const result = await firstExit;
      expect(result.code).toBe(0);
      const attempt = await lastAttempt();
      expect(attempt.status).toBe('success');
      expect(await workDirs()).toHaveLength(0);
    }, BACKUP_TEST_CEILING_MS);

    it('passes when a row is written after counting and before pg_dump, and holds no open transaction afterwards', async () => {
      const insert = `psql -w -q -d ${JSON.stringify(sourceDb)} -c "insert into audit_events (id, action, entity_type, entity_id) values (gen_random_uuid(), 'race', 'ops', 'snapshot')" >/dev/null`;
      const racing = await sleepingDump('racing-dump.sh', 0, insert);
      const before = Number((await queryScalar(sourceDb, 'select count(*) from audit_events')));
      await runBackup({ PG_DUMP_CMD: racing, TMPDIR: root });
      const after = Number((await queryScalar(sourceDb, 'select count(*) from audit_events')));
      expect(after).toBe(before + 1);
      expect((await lastAttempt()).status).toBe('success');
      expect(Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and state like 'idle in transaction%'`))).toBe(0);
      const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
      successTimestamp = success.timestamp;
      successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    }, BACKUP_TEST_CEILING_MS);

    it('leaves no snapshot session after a failed dump or a SIGTERM', async () => {
      const dumpFail = path.join(root, 'snapshot-dump-fail.sh');
      const real = await realPgDump();
      await writeFile(dumpFail, ['#!/bin/sh', 'if [ "$1" = "--version" ]; then exec ' + JSON.stringify(real) + ' --version; fi', 'exit 9'].join('\n'), { mode: 0o700 });
      await expect(runBackup({ PG_DUMP_CMD: dumpFail, TMPDIR: root })).rejects.toBeTruthy();
      expect(Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and state like 'idle in transaction%'`))).toBe(0);
      const slow = await sleepingDump('slow-snapshot-dump.sh', 20);
      const child = spawnBackup({ PG_DUMP_CMD: slow });
      const done = exitOf(child);
      await waitFor(async () => Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and state like 'idle in transaction%'`)) === 1, 'snapshot holder');
      const killedAt = Date.now();
      child.kill('SIGTERM');
      await done;
      expect(Date.now() - killedAt).toBeLessThan(5000); // not held until the 20 s dump wrapper ends
      await new Promise(resolve => setTimeout(resolve, 500));
      expect((await execFileAsync('ps', ['-eo', 'args'])).stdout.includes(slow)).toBe(false); // the dump wrapper was stopped too
      await waitFor(async () => Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and state like 'idle in transaction%'`)) === 0, 'snapshot holder to close');
      await waitFor(async () => !(await databaseExists(verifyDb)), 'verification database cleanup');
    }, BACKUP_TEST_CEILING_MS);

    it('keeps the password out of every file, the process list, and SIGKILL residue', async () => {
      const slow = await sleepingDump('slow-cred-dump.sh', 5);
      const child = spawnBackup({ PG_DUMP_CMD: slow });
      const done = exitOf(child);
      await waitFor(async () => (await workDirs()).length === 1 && await databaseExists(verifyDb), 'running backup');
      await new Promise(resolve => setTimeout(resolve, 800));
      expect(await scanForPassword(root)).toEqual([]);
      // Only this run's process tree: other workers on the machine may share the dev password in their own argv.
      const tree = new Set<number>([child.pid!]);
      const rows = (await execFileAsync('ps', ['-eo', 'pid=,ppid=,args='])).stdout.split('\n').filter(Boolean).map(line => {
        const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line)!;
        return { pid: Number(match[1]), ppid: Number(match[2]), args: match[3] ?? '' };
      });
      for (let changed = true; changed;) {
        changed = false;
        for (const row of rows) if (tree.has(row.ppid) && !tree.has(row.pid)) { tree.add(row.pid); changed = true; }
      }
      expect(tree.size).toBeGreaterThan(2);
      expect(rows.filter(row => tree.has(row.pid) && row.args.includes(dbPassword))).toEqual([]);
      child.kill('SIGKILL');
      await done;
      expect((await workDirs()).length).toBe(1);
      expect(await scanForPassword(root)).toEqual([]);
      // Orphaned dump children hold the lock until their sleep ends; the next run then sweeps the residue.
      await new Promise(resolve => setTimeout(resolve, 6000));
      await runBackup({ TMPDIR: root });
      expect(await workDirs()).toHaveLength(0);
      const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
      successTimestamp = success.timestamp;
      successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    }, BACKUP_TEST_CEILING_MS);

    // D5 (free space exactly at the limit): `available / 1024 >= minimum` — one KB short is refused, exactly the minimum passes.
    // (A `>` instead of `>=` would refuse the exact case.)
    for (const [availableKb, expectedRefusal] of [[1023, true], [1024, false]] as const) {
      it(`${expectedRefusal ? 'refuses' : 'accepts'} a work area with exactly ${availableKb} KB free when the minimum is 1 MB`, async () => {
        const df = path.join(root, `exact-df-${availableKb}.sh`);
        await writeFile(df, [
          '#!/bin/sh',
          `if [ "$2" = ${JSON.stringify(root)} ]; then printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 99999999 1 ${availableKb} 1%% /\\n"; else printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 99999999 1 99999999 1%% /\\n"; fi`
        ].join('\n'), { mode: 0o700 });
        const outcome = await runBackup({ TMPDIR: root, BACKUP_DF_CMD: df, BACKUP_MIN_FREE_MB: '1' }).then(() => null, (error: { code?: number; stderr?: string }) => error);
        if (expectedRefusal) {
          expect(outcome?.code).toBe(2);
          expect(outcome?.stderr).toContain(`insufficient free space at ${root}`);
          expect((await lastAttempt()).status).toBe('failed');
        } else {
          expect(outcome).toBeNull();
          expect((await lastAttempt()).status).toBe('success');
        }
      }, BACKUP_TEST_CEILING_MS);
    }

    it('stops before creating anything when the work area lacks free space, and checks it when it has enough', async () => {
      const calls = path.join(root, 'df-calls.txt');
      const df = path.join(root, 'tmp-aware-df.sh');
      await writeFile(df, [
        '#!/bin/sh',
        `echo "$2" >> ${JSON.stringify(calls)}`,
        `if [ "$2" = ${JSON.stringify(root)} ] && [ -f ${JSON.stringify(path.join(root, 'tmp-low'))} ]; then printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1024 1000 24 99%% /\\n"; else printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1000000 1 900000 1%% /\\n"; fi`
      ].join('\n'), { mode: 0o700 });
      await writeFile(path.join(root, 'tmp-low'), '');
      const alertsBefore = await failedAlertCount();
      const refused = await runBackup({ TMPDIR: root, BACKUP_DF_CMD: df }).then(() => null, (error: { code?: number; stderr?: string }) => error);
      expect(refused?.code).toBe(2);
      expect(refused?.stderr).toContain(`insufficient free space at ${root}`);
      expect(await workDirs()).toHaveLength(0);
      expect((await lastAttempt()).status).toBe('failed');
      expect(await failedAlertCount()).toBe(alertsBefore + 1);
      await rm(path.join(root, 'tmp-low'));
      await rm(calls, { force: true });
      await runBackup({ TMPDIR: root, BACKUP_DF_CMD: df });
      expect((await readFile(calls, 'utf8')).split('\n')).toContain(root);
      const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
      successTimestamp = success.timestamp;
      successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    }, BACKUP_TEST_CEILING_MS);

    it('warns about an old set that exists on only one destination and keeps it', async () => {
      const lonely = '20250101000000';
      const lonelyFiles = [`kanei-database-${lonely}.dump.gpg`, `kanei-documents-${lonely}.tar.gpg`, `kanei-manifest-${lonely}.json.gpg`];
      for (const name of lonelyFiles) await writeFile(path.join(primary, name), 'old', { mode: 0o600 });
      const result = await execFileAsync(path.join(repo, 'scripts/prune-kanei-backups.sh'), ['--timestamp', successTimestamp], {
        cwd: repo,
        env: { ...process.env, BACKUP_ROOT: primary, BACKUP_SECONDARY_ROOT: secondary, BACKUP_STATE_DIR: state, BACKUP_DAILY_KEEP: '1', BACKUP_WEEKLY_KEEP: '1' },
        timeout: 30_000
      });
      expect(result.stderr).toContain(`old backup set ${lonely} exists only on primary`);
      for (const name of lonelyFiles) { expect(existsSync(path.join(primary, name))).toBe(true); await rm(path.join(primary, name)); }
    }, 60_000);

    const withDatabase = (database: string) => {
      const url = new URL(databaseUrl);
      url.pathname = `/${database}`;
      return url;
    };
    const dfWrapper = async (name: string, lowPath: string) => {
      const wrapper = path.join(root, name);
      await writeFile(wrapper, [
        '#!/bin/sh',
        `if [ "$2" = ${JSON.stringify(lowPath)} ]; then printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1024 1000 24 99%% /\\n"; else printf "Filesystem 1024-blocks Used Available Capacity Mounted\\n/dev 1000000 1 900000 1%% /\\n"; fi`
      ].join('\n'), { mode: 0o700 });
      return wrapper;
    };
    async function recordSuccess() {
      const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
      successTimestamp = success.timestamp;
      successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    }

    it('accepts the CI form where neither URL carries a password and PGPASSWORD supplies it', async () => {
      const mainUrl = withDatabase(sourceDb);
      mainUrl.password = '';
      const checkUrl = withDatabase(verifyDb);
      checkUrl.password = '';
      await runBackup({
        TMPDIR: root, DATABASE_URL: mainUrl.toString(), BACKUP_VERIFY_DATABASE_URL: checkUrl.toString(), PGPASSWORD: dbPassword
      });
      expect((await lastAttempt()).status).toBe('success');
      expect(await databaseExists(verifyDb)).toBe(false);
      await recordSuccess();
    }, BACKUP_TEST_CEILING_MS);

    it('lets two runs with different state folders share a TMPDIR only by refusing the second one', async () => {
      const stateB = path.join(root, 'state-b');
      const verifyB = `${verifyDb}_b`;
      await mkdir(stateB, { mode: 0o700, recursive: true });
      const slow = await sleepingDump('slow-shared-tmp-dump.sh', 6);
      const first = spawnBackup({ PG_DUMP_CMD: slow });
      const firstExit = exitOf(first);
      await waitFor(async () => (await workDirs()).length === 1 && await databaseExists(verifyDb), 'first run work folder');
      const workName = (await workDirs())[0]!;
      const second = await runBackup({
        TMPDIR: root, BACKUP_STATE_DIR: stateB, BACKUP_VERIFY_DATABASE_URL: withDatabase(verifyB).toString()
      }).then(() => null, (error: { code?: number; stderr?: string }) => error);
      expect(second?.code).toBe(2);
      expect(second?.stderr).toContain('another backup is using this TMPDIR');
      expect(await workDirs()).toEqual([workName]);
      expect(await databaseExists(verifyB)).toBe(false);
      const result = await firstExit;
      expect(result.code).toBe(0);
      expect((await lastAttempt()).status).toBe('success');
      await recordSuccess();
    }, BACKUP_TEST_CEILING_MS);

    it('never writes the password to any file while the restore stage runs', async () => {
      const hits = new Set<string>();
      let watching = true;
      const watcher = (async () => {
        while (watching) {
          for (const hit of await scanForPassword(root).catch(() => [])) hits.add(hit);
          await new Promise(resolve => setTimeout(resolve, 25));
        }
      })();
      const slowRestore = path.join(root, 'slow-restore-cmd.sh');
      const real = (await execFileAsync('sh', ['-c', 'command -v pg_restore'])).stdout.trim();
      // Holding pg_restore open for a moment keeps the restore stage (its own work folder) observable.
      await writeFile(slowRestore, ['#!/bin/sh', 'sleep 1', `exec ${JSON.stringify(real)} "$@"`].join('\n'), { mode: 0o700 });
      try {
        await runBackup({ TMPDIR: root, PG_RESTORE_CMD: slowRestore });
      } finally {
        watching = false;
        await watcher;
      }
      expect([...hits]).toEqual([]);
      await recordSuccess();
    }, BACKUP_TEST_CEILING_MS);

    it('counts from the same snapshot even when a row commits while the count waits on a lock', async () => {
      const url = withDatabase(sourceDb);
      const locker = new pg.Client({ connectionString: url.toString() });
      await locker.connect();
      let child: ReturnType<typeof spawnBackup> | undefined;
      try {
        const real = await realPgDump();
        const plain = path.join(root, 'plain-dump.sh');
        await writeFile(plain, ['#!/bin/sh', `exec ${JSON.stringify(real)} "$@"`].join('\n'), { mode: 0o700 });
        await locker.query('BEGIN');
        await locker.query('LOCK TABLE audit_events IN ACCESS EXCLUSIVE MODE');
        child = spawnBackup({ PG_DUMP_CMD: plain });
        const done = exitOf(child);
        await waitFor(async () => Number(await queryScalar('postgres', `select count(*) from pg_stat_activity where datname = '${sourceDb}' and wait_event_type = 'Lock'`)) >= 1, 'count waiting on the lock');
        await locker.query("insert into audit_events (id, action, entity_type, entity_id) values (gen_random_uuid(), 'race', 'ops', 'lock-wait')");
        await locker.query('COMMIT');
        expect((await done).code).toBe(0);
      } finally {
        await locker.query('ROLLBACK').catch(() => undefined);
        await locker.end();
        if (child && child.exitCode === null) child.kill('SIGKILL');
      }
      expect((await lastAttempt()).status).toBe('success');
      await recordSuccess();
    }, 120_000);

    for (const kind of ['database', 'documents', 'manifest'] as const) {
      it(`refuses a secondary ${kind} copy that differs by one byte`, async () => {
        const shim = path.join(root, `shim-install-${kind}`);
        await mkdir(shim, { recursive: true });
        const realInstall = (await execFileAsync('sh', ['-c', 'command -v install'])).stdout.trim();
        await writeFile(path.join(shim, 'install'), [
          '#!/bin/sh',
          `${JSON.stringify(realInstall)} "$@" || exit $?`,
          'for last; do :; done',
          `case "$last" in ${JSON.stringify(secondary)}/*kanei-${kind}-*) printf x >> "$last";; esac`
        ].join('\n'), { mode: 0o700 });
        const before = (await readdir(primary)).filter(name => name.endsWith('.gpg')).sort();
        const error = await runBackup({ TMPDIR: root, PATH: `${shim}:${process.env.PATH}` }).then(() => null, (value: { stderr?: string }) => value);
        expect(error?.stderr).toContain('secondary backup copy hash mismatch');
        // D5 (ops-accept FIX-3 Low 5): the refused run is recorded as a failure, not left to an older record
        expect((await lastAttempt()).status).toBe('failed');
        expect((await lastAttempt()).reason).toBe('secondary backup copy hash mismatch');
        expect((await readdir(primary)).filter(name => name.endsWith('.gpg')).sort()).toEqual(before);
        await expectNoSuccess();
      }, BACKUP_TEST_CEILING_MS);
    }

    for (const place of ['primary', 'secondary', 'tmp'] as const) {
      it(`stops on a real free-space shortage at the ${place} location before creating anything`, async () => {
        const low = { primary, secondary, tmp: root }[place];
        const df = await dfWrapper(`df-low-${place}.sh`, low);
        const refused = await runBackup({ TMPDIR: root, BACKUP_DF_CMD: df }).then(() => null, (error: { code?: number; stderr?: string }) => error);
        expect(refused?.code).toBe(2);
        expect(refused?.stderr).toContain(`insufficient free space at ${low}`);
        expect(await workDirs()).toHaveLength(0);
        expect((await lastAttempt()).status).toBe('failed');
        await expectNoSuccess();
      }, BACKUP_TEST_CEILING_MS);
    }

    it('names the missing TMPDIR folder instead of only saying the backup failed', async () => {
      const missing = path.join(root, 'no-such-work-area');
      const refused = await runBackup({ TMPDIR: missing }).then(() => null, (error: { code?: number; stderr?: string }) => error);
      expect(refused?.code).toBe(2);
      expect(refused?.stderr).toContain(`TMPDIR is not a usable directory: ${missing}`);
      expect((await lastAttempt()).reason).toContain('TMPDIR is not a usable directory');
      expect(await databaseExists(verifyDb)).toBe(false);
    }, BACKUP_TEST_CEILING_MS);

    // D3: the lock files are opened for writing before anything else; through a symbolic link that would truncate
    // whatever the link points at (a key file, a database dump). A link is refused, and its target is left as it was.
    for (const [label, linkPath] of [
      ['the run lock in the state folder', () => path.join(state, 'backup.lock')],
      ['the TMPDIR lock', () => path.join(root, '.kanei-backup-tmp.lock')]
    ] as const) {
      it(`refuses a symbolic link in place of ${label} and does not touch what it points at`, async () => {
        const victim = path.join(root, `victim-${label.replace(/\W+/g, '-')}.txt`);
        await writeFile(victim, 'precious bytes that must survive\n', { mode: 0o600 });
        await mkdir(state, { mode: 0o700, recursive: true });
        await rm(linkPath(), { force: true });
        await symlink(victim, linkPath());
        try {
          const refused = await runBackup({ TMPDIR: root }).then(() => null, (error: { code?: number; stderr?: string; stdout?: string }) => error);
          expect(refused?.code).toBe(2);
          expect(refused?.stderr).toContain('symbolic link');
          expect(refused?.stdout ?? '').not.toContain('backup stage');
          expect(await readFile(victim, 'utf8')).toBe('precious bytes that must survive\n');
          expect(await databaseExists(verifyDb)).toBe(false);
        } finally {
          await rm(linkPath(), { force: true });
        }
      }, BACKUP_TEST_CEILING_MS);
    }

    it('rejects a too-long preflight directory before any database work', async () => {
      const longName = path.join(root, 'x'.repeat(70));
      await mkdir(longName, { recursive: true });
      const started = Date.now();
      const refused = await runBackup({ TMPDIR: root, KANEI_PREFLIGHT_TMPDIR: longName }).then(() => null, (error: { code?: number; stderr?: string; stdout?: string }) => error);
      expect(refused?.code).toBe(2);
      expect(refused?.stderr).toContain('too long for the schema preflight tool');
      expect(refused?.stdout ?? '').not.toContain('backup stage');
      expect(await workDirs()).toHaveLength(0);
      expect(Date.now() - started).toBeLessThan(5000);
      expect(await databaseExists(verifyDb)).toBe(false);
    }, BACKUP_TEST_CEILING_MS);

    it('stops when the schema preflight report does not pass', async () => {
      const wrapper = path.join(root, 'failing-preflight-restore.sh');
      await writeFile(wrapper, [
        '#!/bin/sh',
        `${JSON.stringify(path.join(repo, 'scripts/restore-verification.sh'))} "$@" || exit $?`,
        'printf \'{"ok":false}\' > "$RESTORE_SCHEMA_REPORT"'
      ].join('\n'), { mode: 0o700 });
      const before = (await readdir(primary)).filter(name => name.endsWith('.gpg')).sort();
      const error = await runBackup({ TMPDIR: root, BACKUP_RESTORE_SCRIPT: wrapper }).then(() => null, (value: { stderr?: string }) => value);
      expect(error).not.toBeNull();
      expect(error?.stderr).toContain('schema preflight report did not pass');
      expect((await lastAttempt()).status).toBe('failed');
      expect((await readdir(primary)).filter(name => name.endsWith('.gpg')).sort()).toEqual(before);
      await expectNoSuccess();
    }, BACKUP_TEST_CEILING_MS);
  });
});

/**
 * fix3 M-1: the dump and the document archive were encrypted by a gpg with no --homedir, so they used the runner's default home
 * (~/.gnupg or GNUPGHOME). Under the service (ProtectHome=true) that home cannot be created and every run failed there; and a
 * gpg.conf in it (encrypt-to, ...) changed what the backup is encrypted to. Every gpg of the script must use BACKUP_GPG_HOMEDIR.
 */
describe('backup encryption uses only BACKUP_GPG_HOMEDIR, never the default gpg home (M-1)', () => {
  afterEach(async () => { await reapOwnProcesses(); });

  /** The recipients (public-key encrypted session key packets) of an encrypted file, read with an empty keyring (no decryption). */
  async function recipientsOf(file: string, emptyHome: string) {
    const listing = await execFileAsync('gpg', ['--homedir', emptyHome, '--batch', '--list-only', '--list-packets', file], { timeout: 30_000 })
      .then(value => value.stdout, (error: { stdout?: string }) => error.stdout ?? '');
    return listing.split('\n').filter(line => line.startsWith(':pubkey enc packet:')).map(line => line.replace(/.*keyid /, '').trim());
  }

  function recordPublished(success: { timestamp: string; primary: { database: string; documents: string; manifest: string } }) {
    successTimestamp = success.timestamp;
    successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
  }

  it('succeeds when HOME cannot be written and has no .gnupg (the service form: ProtectHome=true)', async () => {
    const lockedHome = path.join(root, 'unwritable-home');
    await mkdir(lockedHome, { mode: 0o500 });
    expect(process.env.GNUPGHOME, 'the default gpg home is HOME/.gnupg here').toBeUndefined();
    expect(existsSync(path.join(lockedHome, '.gnupg'))).toBe(false);
    const { stdout } = await runBackup({ HOME: lockedHome });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    recordPublished(success);
    expect(existsSync(path.join(lockedHome, '.gnupg'))).toBe(false);
    expect(await readdir(lockedHome)).toEqual([]);
  }, BACKUP_TEST_CEILING_MS);

  it('encrypts every artifact to BACKUP_GPG_PUBLIC_KEY only, even with an encrypt-to gpg.conf in the default home', async () => {
    // key B lives only in the default home, which also says "encrypt-to B" in its gpg.conf
    const maker = await makeGpgHome('kb-');
    await execFileAsync('gpg', ['--batch', '--homedir', maker, '--passphrase', '', '--quick-generate-key', 'Other <other@test.invalid>', 'rsa3072', 'sign,cert,encr', '0'], { timeout: 30_000 });
    const otherPublic = (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--armor', '--export', 'other@test.invalid'])).stdout;
    const otherFingerprint = (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--with-colons', '--list-keys', 'other@test.invalid'])).stdout
      .split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
    const defaultHome = path.join(root, 'operator-home');
    const defaultGnupg = path.join(defaultHome, '.gnupg');
    await mkdir(defaultGnupg, { recursive: true, mode: 0o700 });
    gpgHomes.push(defaultGnupg);
    const importer = execFile('gpg', ['--batch', '--homedir', defaultGnupg, '--import'], { timeout: 30_000 });
    importer.stdin?.end(otherPublic);
    await new Promise(resolve => importer.once('exit', resolve));
    await writeFile(path.join(defaultGnupg, 'gpg.conf'), `encrypt-to ${otherFingerprint}\ntrust-model always\n`, { mode: 0o600 });
    const emptyHome = await makeGpgHome('ke-');
    const ownKeyIds = (await execFileAsync('gpg', ['--batch', '--homedir', gpgHome, '--with-colons', '--list-keys', 'backup@test.invalid'])).stdout
      .split('\n').filter(line => /^(pub|sub):/.test(line)).map(line => line.split(':')[4]!);

    await runBackup({ HOME: defaultHome });
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    recordPublished(success);
    for (const kind of ['database', 'documents', 'manifest'] as const) {
      for (const file of [success.primary[kind], success.secondary[kind]]) {
        const recipients = await recipientsOf(file, emptyHome);
        expect(recipients, `${kind} ${file}`).toHaveLength(1);
        expect(ownKeyIds, `${kind} is encrypted to BACKUP_GPG_PUBLIC_KEY`).toContain(recipients[0]);
      }
    }
  }, BACKUP_TEST_CEILING_MS);

  /**
   * fix4 Low-1: BACKUP_GPG_HOMEDIR's OWN gpg.conf is read by every gpg of the script (--homedir), so an encrypt-to /
   * hidden-encrypt-to there used to add a recipient (and the round trip still passed). Every encryption names --no-encrypt-to.
   * A keyring of its own for these two tests: the secret key of BACKUP_GPG_PUBLIC_KEY, plus what the case puts in it.
   */
  async function keyringWithOwnGpgConf(prefix: string, gpgConf: string, extraPublic = '') {
    const keyring = await makeGpgHome(prefix);
    const secret = await execFileAsync('gpg', ['--batch', '--homedir', gpgHome, '--pinentry-mode', 'loopback', '--passphrase', '',
      '--armor', '--export-secret-keys', 'backup@test.invalid'], { timeout: 30_000 });
    for (const material of [secret.stdout, extraPublic].filter(Boolean)) {
      const importer = execFile('gpg', ['--batch', '--homedir', keyring, '--import'], { timeout: 30_000 });
      importer.stdin?.end(material);
      await new Promise(resolve => importer.once('exit', resolve));
    }
    await writeFile(path.join(keyring, 'gpg.conf'), gpgConf, { mode: 0o600 });
    return keyring;
  }

  it('encrypts every artifact to BACKUP_GPG_PUBLIC_KEY only, even with encrypt-to / hidden-encrypt-to in the keyring\'s own gpg.conf (Low-1)', async () => {
    const maker = await makeGpgHome('kx-');
    for (const who of ['extra-e', 'extra-f']) {
      await execFileAsync('gpg', ['--batch', '--homedir', maker, '--passphrase', '', '--quick-generate-key', `${who} <${who}@test.invalid>`, 'rsa3072', 'sign,cert,encr', '0'], { timeout: 30_000 });
    }
    const extraPublic = (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--armor', '--export'])).stdout;
    const fingerprintOf = async (who: string) => (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--with-colons', '--list-keys', `${who}@test.invalid`])).stdout
      .split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
    const keyring = await keyringWithOwnGpgConf('ko-',
      `encrypt-to ${await fingerprintOf('extra-e')}\nhidden-encrypt-to ${await fingerprintOf('extra-f')}\n`, extraPublic);
    const emptyHome = await makeGpgHome('ke-');
    const ownKeyIds = (await execFileAsync('gpg', ['--batch', '--homedir', gpgHome, '--with-colons', '--list-keys', 'backup@test.invalid'])).stdout
      .split('\n').filter(line => /^(pub|sub):/.test(line)).map(line => line.split(':')[4]!);

    await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    recordPublished(success);
    let files = 0;
    for (const kind of ['database', 'documents', 'manifest'] as const) {
      for (const file of [success.primary[kind], success.secondary[kind]]) {
        const recipients = await recipientsOf(file, emptyHome);
        expect(recipients, `${kind} ${file}: only BACKUP_GPG_PUBLIC_KEY, not the keyring's encrypt-to / hidden-encrypt-to`).toHaveLength(1);
        expect(ownKeyIds, `${kind} is encrypted to BACKUP_GPG_PUBLIC_KEY`).toContain(recipients[0]);
        files += 1;
      }
    }
    expect(files).toBe(6);
  }, BACKUP_TEST_CEILING_MS);

  it('is not stopped by an encrypt-to of a key missing from the keyring in its own gpg.conf: the round trip and the 3 encryptions ignore it (Low-1)', async () => {
    // gpg refuses to encrypt at all ("skipped: No public key") when an encrypt-to key is missing, so each of the 4 encryptions
    // (the round trip, which leaves no file, among them) shows here whether it names --no-encrypt-to.
    const keyring = await keyringWithOwnGpgConf('kn-', 'encrypt-to 0000000000000000000000000000000000000000\n');
    const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    recordPublished(success);
  }, BACKUP_TEST_CEILING_MS);

  /**
   * fix5 Low-A: --no-encrypt-to only stops encrypt-to / hidden-encrypt-to. The keyring's own gpg.conf could still add a recipient
   * (recipient, hidden-recipient, recipient-file, hidden-recipient-file) or a password (symmetric + passphrase). Every gpg of the
   * backup and of the restore proof now names --no-options, so that gpg.conf is not read at all.
   */
  async function packetsOf(file: string, emptyHome: string) {
    const listing = await execFileAsync('gpg', ['--homedir', emptyHome, '--batch', '--list-only', '--list-packets', file], { timeout: 30_000 })
      .then(value => value.stdout, (error: { stdout?: string }) => error.stdout ?? '');
    const lines = listing.split('\n');
    return {
      recipients: lines.filter(line => line.startsWith(':pubkey enc packet:')).map(line => line.replace(/.*keyid /, '').trim()),
      passwordWraps: lines.filter(line => line.startsWith(':symkey enc packet:')).length
    };
  }

  const LOW_A_SHAPES: Array<{ name: string; conf: (other: { fingerprint: string; publicFile: string }) => string }> = [
    { name: '(i) recipient <other key>', conf: other => `recipient ${other.fingerprint}\n` },
    { name: '(ii) hidden-recipient <other key>', conf: other => `hidden-recipient ${other.fingerprint}\n` },
    { name: '(iii) recipient-file <other key file>', conf: other => `recipient-file ${other.publicFile}\n` },
    { name: '(iv) hidden-recipient-file <other key file>', conf: other => `hidden-recipient-file ${other.publicFile}\n` },
    { name: '(v) symmetric + passphrase <test marker>', conf: () => 'symmetric\npassphrase fix5lowamarker\n' }
  ];
  for (const shape of LOW_A_SHAPES) {
    it(`encrypts every artifact to BACKUP_GPG_PUBLIC_KEY only, with no password wrap, even with ${shape.name} in the keyring's own gpg.conf (Low-A)`, async () => {
      const maker = await makeGpgHome('kr-');
      await execFileAsync('gpg', ['--batch', '--homedir', maker, '--passphrase', '', '--quick-generate-key', 'extra-r <extra-r@test.invalid>', 'rsa3072', 'sign,cert,encr', '0'], { timeout: 30_000 });
      const otherPublic = (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--armor', '--export', 'extra-r@test.invalid'])).stdout;
      const fingerprint = (await execFileAsync('gpg', ['--batch', '--homedir', maker, '--with-colons', '--list-keys', 'extra-r@test.invalid'])).stdout
        .split('\n').find(line => line.startsWith('fpr:'))!.split(':')[9]!;
      const publicFile = path.join(maker, 'other-public.asc');
      await writeFile(publicFile, otherPublic, { mode: 0o600 });
      // the other key's public key is in the keyring too, so (i) and (ii) find it by fingerprint
      const keyring = await keyringWithOwnGpgConf('ka-', shape.conf({ fingerprint, publicFile }), otherPublic);
      const emptyHome = await makeGpgHome('ke-');
      const ownKeyIds = (await execFileAsync('gpg', ['--batch', '--homedir', gpgHome, '--with-colons', '--list-keys', 'backup@test.invalid'])).stdout
        .split('\n').filter(line => /^(pub|sub):/.test(line)).map(line => line.split(':')[4]!);

      const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
      expect(stdout).toContain('backup complete and restore-verified');
      const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
      expect(success.status).toBe('success');
      recordPublished(success);
      let files = 0;
      for (const kind of ['database', 'documents', 'manifest'] as const) {
        for (const file of [success.primary[kind], success.secondary[kind]]) {
          const packets = await packetsOf(file, emptyHome);
          expect(packets.recipients, `${kind} ${file}: only BACKUP_GPG_PUBLIC_KEY, not the keyring's ${shape.name}`).toHaveLength(1);
          expect(ownKeyIds, `${kind} is encrypted to BACKUP_GPG_PUBLIC_KEY`).toContain(packets.recipients[0]);
          expect(packets.passwordWraps, `${kind} ${file}: no password (SKESK) wrap`).toBe(0);
          files += 1;
        }
      }
      expect(files).toBe(6);
    }, BACKUP_TEST_CEILING_MS);
  }

  it('is not stopped by a recipient of a key missing from the keyring in its own gpg.conf: the round trip and the 3 encryptions ignore it (Low-A)', async () => {
    // A recipient gpg cannot find makes it refuse to encrypt at all, so each of the 4 encryptions (the round trip, which leaves
    // no file, among them) shows here whether it names --no-options.
    const keyring = await keyringWithOwnGpgConf('km-', 'recipient 0000000000000000000000000000000000000000\n');
    const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    recordPublished(success);
  }, BACKUP_TEST_CEILING_MS);

  it('does not let the keyring\'s own gpg.conf change the decryptions: override-session-key there breaks neither the round trip nor the restore proof (Low-A)', async () => {
    // A wrong override-session-key makes every decryption that reads it fail: the round trip's (stderr thrown away) and the
    // restore proof's three.
    const keyring = await keyringWithOwnGpgConf('kv-', `override-session-key 9:${'0'.repeat(64)}\n`);
    const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    recordPublished(success);
  }, BACKUP_TEST_CEILING_MS);

  it('does not print the session key of any artifact when the keyring\'s own gpg.conf says show-session-key (Low-A)', async () => {
    // show-session-key makes each decryption write the key that opens that file to stderr, which ends up in the service log.
    const keyring = await keyringWithOwnGpgConf('ks-', 'show-session-key\n');
    const { stdout, stderr } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    // fix6 Low-4: compared as a boolean and a count, so a failure prints no part of the output (which would hold the key)
    const output = `${stdout}\n${stderr}`;
    expect(/session key/i.test(output), 'a "session key" line in the output (the output itself is not printed)').toBe(false);
    expect(output.match(/\b\d{1,3}:[0-9a-f]{32,}\b/gi)?.length ?? 0, 'session-key-shaped values in the output').toBe(0);
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    recordPublished(success);
  }, BACKUP_TEST_CEILING_MS);
});

/**
 * fix6 Low-1: --no-options keeps gpg from reading the keyring's gpg.conf, but the gpg-agent it starts read the keyring's own
 * gpg-agent.conf: `log-file` + `debug-level guru` wrote the RSA secret values of the verification key and the session keys of the
 * decryptions to that file, and `pinentry-program` made a decryption wait for that program. An agent that was already running was
 * used as it was. Both scripts now stop the agent of THAT keyring first and name --agent-program '<gpg-agent>|--no-options' on every
 * gpg, so any agent they start ignores gpg-agent.conf. Logs are only counted here: nothing of their content is printed.
 */
describe('the keyring\'s own gpg-agent.conf is not read by the backup or the restore proof (fix6 Low-1)', () => {
  afterEach(async () => { await reapOwnProcesses(); });

  /** How many lines of an agent log have the shape of secret material (RSA values, decrypted packets, session keys). Counted only. */
  function secretShapedLines(file: string) {
    if (!existsSync(file)) return 0;
    return readFileSync(file, 'utf8').split('\n')
      .filter(line => /rsa_decrypt|PKDECRYPT|plain:|DBG:\s+[dpqu]:|session.?key/i.test(line)).length;
  }
  function callsOf(file: string) {
    return existsSync(file) ? readFileSync(file, 'utf8').split('\n').filter(Boolean).length : 0;
  }

  /**
   * A keyring of its own with a gpg-agent.conf that logs everything to `log` and names a pinentry that only leaves a mark in `pin`.
   * Without a passphrase it holds the secret key of BACKUP_GPG_PUBLIC_KEY; with one, a key of its own whose public key is returned.
   */
  async function keyringWithAgentConf(prefix: string, options: { passphrase?: string } = {}) {
    let keyring = await makeGpgHome(prefix);
    const files = await mkdtemp(path.join(root, 'agentconf-'));
    let publicKey = primaryKey;
    if (options.passphrase) {
      keyring = await generatePassphraseKey(keyring, options.passphrase, { freshHome: () => makeGpgHome(prefix) });
      publicKey = path.join(files, 'pp-public.asc');
      await writeFile(publicKey, (await execFileAsync('gpg', ['--batch', '--homedir', keyring, '--armor', '--export', 'pp@test.invalid'])).stdout, { mode: 0o600 });
    } else {
      const secret = await execFileAsync('gpg', ['--batch', '--homedir', gpgHome, '--pinentry-mode', 'loopback', '--passphrase', '',
        '--armor', '--export-secret-keys', 'backup@test.invalid'], { timeout: 30_000 });
      const importer = execFile('gpg', ['--batch', '--homedir', keyring, '--import'], { timeout: 30_000 });
      importer.stdin?.end(secret.stdout);
      await new Promise(resolve => importer.once('exit', resolve));
    }
    // the agent that made / imported the key read no gpg-agent.conf yet: stop it before the conf is written
    await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    const log = path.join(files, 'agent.log');
    const pin = path.join(files, 'pin-calls');
    const pinentry = path.join(files, 'pinentry.sh');
    await writeFile(pinentry, ['#!/bin/sh', `echo called >> ${JSON.stringify(pin)}`, 'exit 1', ''].join('\n'), { mode: 0o700 });
    await writeFile(path.join(keyring, 'gpg-agent.conf'), `log-file ${log}\ndebug-level guru\npinentry-program ${pinentry}\n`, { mode: 0o600 });
    return { keyring, log, pin, publicKey };
  }
  /** Starts the keyring's agent the plain way (it reads gpg-agent.conf), as one left running before the run would be. */
  async function startAgentWithConf(keyring: string, log: string) {
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', keyring, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(keyring)).length, 'an agent of the keyring runs before the run').toBe(1);
    expect(existsSync(log), 'that agent read gpg-agent.conf (its log-file exists)').toBe(true);
    expect(secretShapedLines(log), 'it has decrypted nothing yet').toBe(0);
  }
  /** The detector is not blind: a plain gpg (no --no-options agent) decrypting with the keyring does fill the log. */
  async function expectPlainAgentWouldLeak(keyring: string, log: string, file: string) {
    await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    await execFileAsync('gpg', ['--homedir', keyring, '--batch', '--quiet', '--output', '/dev/null', '--decrypt', file], { timeout: 30_000 });
    expect(secretShapedLines(log), 'a plain agent of this keyring writes secret-shaped lines to its log').toBeGreaterThan(0);
    await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
  }

  it('backup: an agent of the keyring already running with that gpg-agent.conf is stopped and not used; no secret reaches its log; another keyring\'s agent is left alone', async () => {
    const { keyring, log, pin } = await keyringWithAgentConf('kl-');
    await startAgentWithConf(keyring, log);
    const other = await makeGpgHome('kq-');
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', other, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(other)).length, 'an agent of another keyring runs').toBe(1);

    const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    successTimestamp = success.timestamp;
    successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    expect(secretShapedLines(log), 'secret-shaped lines in the keyring agent\'s log-file').toBe(0);
    expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    expect(await agentsOf(keyring)).toEqual([]);
    expect((await agentsOf(other)).length, 'the other keyring\'s agent still runs: only BACKUP_GPG_HOMEDIR\'s agent is stopped').toBe(1);
    await execFileAsync('gpgconf', ['--homedir', other, '--kill', 'gpg-agent'], { timeout: 10_000 });
    await expectPlainAgentWouldLeak(keyring, log, success.primary.manifest);
  }, BACKUP_TEST_CEILING_MS);

  it('backup: with no agent running before, the agent the run starts does not read that gpg-agent.conf (no log-file at all)', async () => {
    const { keyring, log, pin } = await keyringWithAgentConf('kl-');
    expect(await agentsOf(keyring)).toEqual([]);
    const { stdout } = await runBackup({ BACKUP_GPG_HOMEDIR: keyring });
    expect(stdout).toContain('backup complete and restore-verified');
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    successTimestamp = success.timestamp;
    successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    expect(existsSync(log), 'the keyring agent\'s log-file was not written').toBe(false);
    expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    await expectPlainAgentWouldLeak(keyring, log, success.primary.manifest);
  }, BACKUP_TEST_CEILING_MS);

  it('backup: a passphrase key does not make the round trip call the keyring\'s pinentry-program (it fails at once, as before)', async () => {
    const { keyring, log, pin, publicKey } = await keyringWithAgentConf('kp-', { passphrase: 'fix6-test-passphrase' });
    await startAgentWithConf(keyring, log);
    await expect(runBackup({ BACKUP_GPG_HOMEDIR: keyring, BACKUP_GPG_PUBLIC_KEY: publicKey })).rejects.toBeTruthy();
    expect((await lastAttempt()).reason).toBe('verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY');
    expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    expect(await agentsOf(keyring)).toEqual([]);
  }, BACKUP_TEST_CEILING_MS);

  /** Runs restore-verification.sh on its own (not from the backup) with `keyring`, into a fresh empty scratch database. */
  async function runRestoreProof(keyring: string, target: string, artifacts: { database: string; documents: string; manifest: string }, extra: Record<string, string> = {},
    options: { timeoutMs?: number } = {}) {
    const targetUrl = new URL(databaseUrl);
    targetUrl.pathname = `/${target}`;
    const restored = await mkdtemp(path.join(root, 'agentconf-restored-'));
    await createDatabase(target);
    try {
      return await execFileAsync(path.join(repo, 'scripts/restore-verification.sh'), [], {
        cwd: repo,
        env: {
          ...process.env,
          RESTORE_DATABASE_URL: targetUrl.toString(), RESTORE_TARGET_DB: target, RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
          BACKUP_DATABASE_GPG: artifacts.database, BACKUP_DOCUMENTS_GPG: artifacts.documents, BACKUP_MANIFEST_GPG: artifacts.manifest,
          RESTORE_GPG_HOMEDIR: keyring, RESTORED_STORAGE_DIR: restored, RESTORE_SOURCE_STORAGE_DIR: documents,
          RESTORE_REPORT: path.join(restored, '..', `${path.basename(restored)}-report.json`),
          RESTORE_SCHEMA_REPORT: path.join(restored, '..', `${path.basename(restored)}-schema.json`),
          ...extra
        },
        timeout: options.timeoutMs ?? 120_000
      }).then(value => ({ code: 0, stdout: value.stdout, stderr: value.stderr }),
        (error: { code?: number; stdout?: string; stderr?: string }) => ({ code: error.code ?? -1, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }));
    } finally {
      await dropDatabase(target);
    }
  }

  it('restore proof on its own: an agent of the keyring already running with that gpg-agent.conf is not used; no secret reaches its log', async () => {
    const { keyring, log, pin } = await keyringWithAgentConf('kl-');
    await startAgentWithConf(keyring, log);
    const result = await runRestoreProof(keyring, `kanei_backup_verify_${runId}_agentconf`, successArtifacts);
    expect(result.code, 'the restore proof passes').toBe(0);
    expect(result.stdout).toContain('restore verification report');
    expect(secretShapedLines(log), 'secret-shaped lines in the keyring agent\'s log-file').toBe(0);
    expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    await expectPlainAgentWouldLeak(keyring, log, successArtifacts.manifest);
  }, 180_000);

  /** A PATH whose gpgconf only answers 0 and stops nothing: the agent that runs keeps running, so the scripts' wait must refuse. */
  async function pathWithInertGpgconf() {
    const bin = await mkdtemp(path.join(root, 'inert-gpgconf-'));
    await writeFile(path.join(bin, 'gpgconf'), ['#!/bin/sh', 'exit 0', ''].join('\n'), { mode: 0o700 });
    return `${bin}:${process.env.PATH ?? ''}`;
  }

  it('backup: refuses to run when the keyring\'s agent still answers after the stop (the wait is not skipped)', async () => {
    const { keyring, log, pin } = await keyringWithAgentConf('kl-');
    await startAgentWithConf(keyring, log);
    try {
      await expect(runBackup({ BACKUP_GPG_HOMEDIR: keyring, PATH: await pathWithInertGpgconf() })).rejects.toBeTruthy();
      expect((await lastAttempt()).reason).toBe('the gpg-agent of BACKUP_GPG_HOMEDIR could not be stopped before the run');
      expect(secretShapedLines(log), 'secret-shaped lines in the keyring agent\'s log-file').toBe(0);
      expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    } finally {
      await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    }
  }, BACKUP_TEST_CEILING_MS);

  it('restore proof on its own: refuses when the keyring\'s agent still answers after the stop (the wait is not skipped)', async () => {
    const { keyring, log } = await keyringWithAgentConf('kl-');
    await startAgentWithConf(keyring, log);
    try {
      const result = await runRestoreProof(keyring, `kanei_backup_verify_${runId}_agentwait`, successArtifacts, { PATH: await pathWithInertGpgconf() });
      expect(result.code, 'the restore proof is refused').toBe(2);
      expect(secretShapedLines(log), 'secret-shaped lines in the keyring agent\'s log-file').toBe(0);
    } finally {
      await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    }
  }, 180_000);

  it('restore proof on its own: a passphrase key does not make the decryption call the keyring\'s pinentry-program', async () => {
    const { keyring, log, pin, publicKey } = await keyringWithAgentConf('kp-', { passphrase: 'fix6-test-passphrase' });
    const emptyHome = await makeGpgHome('ke-');
    const sealed = path.join(path.dirname(log), 'sealed.gpg');
    const encrypter = execFile('gpg', ['--homedir', emptyHome, '--batch', '--yes', '--trust-model', 'always', '--recipient-file', publicKey,
      '--output', sealed, '--encrypt'], { timeout: 30_000 });
    encrypter.stdin?.end('not a dump\n');
    await new Promise(resolve => encrypter.once('exit', resolve));
    expect(existsSync(sealed)).toBe(true);
    await startAgentWithConf(keyring, log);
    const result = await runRestoreProof(keyring, `kanei_backup_verify_${runId}_agentpin`, { database: sealed, documents: sealed, manifest: sealed });
    expect(result.code, 'the restore proof fails (the key needs a passphrase)').not.toBe(0);
    expect(callsOf(pin), 'pinentry-program calls').toBe(0);
    await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
  }, 180_000);

  /**
   * fix7 L-1: the --no-options agent reads no pinentry-program, but it still runs the default pinentry (pinentry-curses here) when
   * the gpg that asks has a terminal (GPG_TTY or a ttyname): run from a terminal with a passphrase key, a decryption waited for
   * someone to type. The decrypting gpg now names --pinentry-mode error, so the agent refuses at once instead.
   * The terminal here is a pty of this test's own (python's pty.openpty(), held by `ptyhold`): only its name goes into GPG_TTY,
   * and the bytes anything draws on it are counted. No other terminal (/dev/tty, another /dev/pts/<n>) is opened.
   */
  async function ownPty() {
    const files = await mkdtemp(path.join(root, 'pty-'));
    const holder = path.join(files, 'ptyhold.py');
    const count = path.join(files, 'drawn');
    await writeFile(holder, [
      'import os, pty, select, signal, sys, time',
      'count_file, deadline = sys.argv[1], time.time() + float(sys.argv[2])',
      'master, slave = pty.openpty()',
      'sys.stdout.write(os.ttyname(slave) + "\\n"); sys.stdout.flush()',
      'total, stopping = 0, [False]',
      'open(count_file, "w").write("0\\n")',
      'signal.signal(signal.SIGTERM, lambda *_: stopping.__setitem__(0, True))',
      'while not stopping[0] and time.time() < deadline:',
      '    ready, _, _ = select.select([master], [], [], 0.2)',
      '    if not ready: continue',
      '    try: data = os.read(master, 4096)',
      '    except OSError: break',
      '    total += len(data)',
      '    open(count_file, "w").write(f"{total}\\n")',
      ''
    ].join('\n'), { mode: 0o600 });
    const child = spawn('python3', ['-I', holder, count, '170'], { stdio: ['ignore', 'pipe', 'ignore'] });
    const name = await new Promise<string>((resolve, reject) => {
      let text = '';
      child.stdout.on('data', chunk => { text += String(chunk); if (text.includes('\n')) resolve(text.split('\n')[0]!); });
      child.once('exit', () => reject(new Error('the pty holder ended before naming its pty')));
    });
    expect(name, 'a pty of this test\'s own').toMatch(/^\/dev\/pts\/\d+$/);
    return {
      name,
      drawn: () => Number(readFileSync(count, 'utf8').trim() || '0'),
      close: async () => {
        if (child.exitCode === null && child.signalCode === null) {
          const ended = new Promise(resolve => child.once('exit', resolve));
          child.kill('SIGTERM');
          await ended;
        }
      }
    };
  }
  /** What a terminal run looks like to gpg: GPG_TTY names the pty, TERM is set, no DISPLAY. */
  const terminalEnv = (tty: string) => ({ GPG_TTY: tty, TERM: 'xterm', DISPLAY: '' });
  /** Nothing of a passphrase, a secret key or a session key in what the run printed (counted / tested only, never shown). */
  function expectNoSecretShapes(output: string, passphrase: string) {
    expect(output.includes(passphrase), 'the passphrase in the output').toBe(false);
    expect(/PRIVATE KEY/.test(output), 'a private key block in the output').toBe(false);
    expect(output.match(/\b\d{1,3}:[0-9a-f]{32,}\b/gi)?.length ?? 0, 'session-key shapes in the output').toBe(0);
  }
  const PASSPHRASE = 'fix7-test-passphrase';
  const TERMINAL_LIMIT_MS = 20_000;

  it('backup from a terminal (GPG_TTY on a pty): a passphrase key makes the round trip refuse at once, no pinentry is drawn (fix7 L-1)', async () => {
    const { keyring, pin, publicKey } = await keyringWithAgentConf('kt-', { passphrase: PASSPHRASE });
    const tty = await ownPty();
    try {
      const began = Date.now();
      const failure = await runBackup({ BACKUP_GPG_HOMEDIR: keyring, BACKUP_GPG_PUBLIC_KEY: publicKey, ...terminalEnv(tty.name) },
        { limitMs: TERMINAL_LIMIT_MS }).then(() => undefined, (error: { stdout?: string; stderr?: string; signal?: string | null }) => error);
      const took = Date.now() - began;
      expect(failure, 'the backup fails').toBeDefined();
      expect(failure!.signal ?? null, 'the backup ended by itself, not by the watchdog').toBeNull();
      expect(took, 'it did not wait for a pinentry').toBeLessThan(TERMINAL_LIMIT_MS - 5_000);
      expect(tty.drawn(), 'bytes a pinentry drew on the pty').toBe(0);
      expect(callsOf(pin), 'pinentry-program calls').toBe(0);
      expect((await lastAttempt()).reason).toBe('verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY');
      expectNoSecretShapes(`${failure!.stdout ?? ''}\n${failure!.stderr ?? ''}\n${await readFile(path.join(state, 'last-attempt.json'), 'utf8')}`, PASSPHRASE);
    } finally {
      await tty.close();
      await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    }
  }, BACKUP_TEST_CEILING_MS);

  it('restore proof on its own from a terminal (GPG_TTY on a pty): a passphrase key makes the decryption refuse at once, no pinentry is drawn (fix7 L-1)', async () => {
    const { keyring, log, pin, publicKey } = await keyringWithAgentConf('kt-', { passphrase: PASSPHRASE });
    const emptyHome = await makeGpgHome('ke-');
    const sealed = path.join(path.dirname(log), 'sealed.gpg');
    const encrypter = execFile('gpg', ['--homedir', emptyHome, '--batch', '--yes', '--trust-model', 'always', '--recipient-file', publicKey,
      '--output', sealed, '--encrypt'], { timeout: 30_000 });
    encrypter.stdin?.end('not a dump\n');
    await new Promise(resolve => encrypter.once('exit', resolve));
    expect(existsSync(sealed)).toBe(true);
    const tty = await ownPty();
    try {
      const began = Date.now();
      const result = await runRestoreProof(keyring, `kanei_backup_verify_${runId}_agenttty`, { database: sealed, documents: sealed, manifest: sealed },
        terminalEnv(tty.name), { timeoutMs: TERMINAL_LIMIT_MS });
      const took = Date.now() - began;
      expect(result.code, 'the restore proof fails with an exit code of its own (not the timeout\'s signal)').toBeGreaterThan(0);
      expect(took, 'it did not wait for a pinentry').toBeLessThan(TERMINAL_LIMIT_MS - 5_000);
      expect(tty.drawn(), 'bytes a pinentry drew on the pty').toBe(0);
      expect(callsOf(pin), 'pinentry-program calls').toBe(0);
      expect(result.stdout).toContain('restore stage: database');
      expect(result.stdout).not.toContain('restore stage: documents');
      expect(result.stderr, 'gpg says why').toContain('decryption failed');
      expectNoSecretShapes(`${result.stdout}\n${result.stderr}`, PASSPHRASE);
    } finally {
      await tty.close();
      await execFileAsync('gpgconf', ['--homedir', keyring, '--kill', 'gpg-agent'], { timeout: 10_000 });
    }
  }, 180_000);
});

/**
 * fix9 L-4: gpg 2.2.27 now and then failed to make the passphrase key with "Corrupted protection" (signing failed / key
 * generation failed), a rare fault of its agent; the test then failed in its set-up. Only that failure makes the key once more,
 * in a fresh keyring (the first may hold a half-made key), and says so in one line; any other failure, or a second
 * "Corrupted protection", fails at once. The error names gpg's stderr only (not the command line, which holds the passphrase).
 * No key is kept in the repository. `run` and `log` are seams for the tests below.
 */
async function generatePassphraseKey(
  keyring: string,
  passphrase: string,
  options: {
    freshHome: () => Promise<string>;
    run?: (args: string[]) => Promise<unknown>;
    log?: (line: string) => void;
    stopAgent?: (home: string) => Promise<unknown>;
  }
) {
  const run = options.run ?? (args => execFileAsync('gpg', args, { timeout: 30_000 }));
  const log = options.log ?? (line => process.stderr.write(`${line}\n`));
  // only the keyring this test made itself (under the run's own gpg folder)
  const stopAgent = options.stopAgent ?? (home => new Promise(resolve => execFile('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { timeout: 10_000 }, resolve)));
  let home = keyring;
  for (let attempt = 1; ; attempt += 1) {
    try {
      await run(['--batch', '--homedir', home, '--pinentry-mode', 'loopback', '--passphrase', passphrase,
        '--quick-generate-key', 'pp <pp@test.invalid>', 'rsa3072', 'sign,cert,encr', '0']);
      return home;
    } catch (error) {
      const stderr = String((error as { stderr?: unknown }).stderr ?? '');
      if (attempt === 1 && /Corrupted protection/.test(stderr)) {
        log('[ops-backup-runtime] gpg --quick-generate-key failed with "Corrupted protection"; making the key once more in a fresh keyring (fix9 L-4)');
        await stopAgent(home);
        home = await options.freshHome();
        continue;
      }
      throw new Error(`gpg --quick-generate-key failed (attempt ${attempt}): ${stderr.trim() || String((error as { code?: unknown }).code ?? 'no stderr')}`);
    }
  }
}

describe('the passphrase key of the runtime tests is made once more only after "Corrupted protection" (fix9 L-4)', () => {
  const corrupted = () => Object.assign(new Error('Command failed'), { code: 2, stderr: 'gpg: signing failed: Corrupted protection\ngpg: key generation failed: Corrupted protection\n' });
  function harness(failures: Array<Error | undefined>) {
    const homes: string[] = [];
    const logs: string[] = [];
    const stopped: string[] = [];
    let fresh = 0;
    const options = {
      freshHome: async () => { fresh += 1; return `/nonexistent/fresh-${fresh}`; },
      run: async (args: string[]) => {
        homes.push(args[args.indexOf('--homedir') + 1]!);
        const failure = failures.shift();
        if (failure) throw failure;
        return { stdout: '', stderr: '' };
      },
      log: (line: string) => { logs.push(line); },
      stopAgent: async (home: string) => { stopped.push(home); }
    };
    return { homes, logs, stopped, options };
  }

  it('makes the key once more, in a fresh keyring, after "Corrupted protection", and says so in one line', async () => {
    const { homes, logs, stopped, options } = harness([corrupted(), undefined]);
    await expect(generatePassphraseKey('/nonexistent/first', 'not-a-real-passphrase', options)).resolves.toBe('/nonexistent/fresh-1');
    expect(homes).toEqual(['/nonexistent/first', '/nonexistent/fresh-1']);
    expect(stopped, 'the half-made keyring\'s agent is stopped').toEqual(['/nonexistent/first']);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('Corrupted protection');
    expect(logs[0]).not.toContain('not-a-real-passphrase');
  });

  it('fails at once on any other failure (no second try, no log line), naming gpg\'s stderr but not the passphrase', async () => {
    const other = Object.assign(new Error('Command failed: gpg --passphrase not-a-real-passphrase'), { code: 2, stderr: 'gpg: key generation failed: No such file or directory\n' });
    const { homes, logs, stopped, options } = harness([other, undefined]);
    const failure = await generatePassphraseKey('/nonexistent/first', 'not-a-real-passphrase', options).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toContain('No such file or directory');
    expect(failure?.message).not.toContain('not-a-real-passphrase');
    expect(homes).toEqual(['/nonexistent/first']);
    expect(logs).toEqual([]);
    expect(stopped).toEqual([]);
  });

  // p7-ops2-accept10 Low-2: only the whole words "Corrupted protection" make the key once more; a failure that names
  // only "Corrupted" (accept10 R5 `/Corrupted/`) or only "protection" (R6 `/protection/i`), or both apart, fails at once.
  it.each([
    ['only "Corrupted"', 'gpg: Corrupted key\n'],
    ['only "protection"', 'gpg: protection algorithm 1 (IDEA) is not supported\n'],
    ['both words, but not together', 'gpg: Corrupted key\ngpg: protection algorithm 1 (IDEA) is not supported\n']
  ])('fails at once on a failure that names %s (no second try, no log line)', async (_shape, stderr) => {
    const near = Object.assign(new Error('Command failed'), { code: 2, stderr });
    const { homes, logs, stopped, options } = harness([near, undefined]);
    const failure = await generatePassphraseKey('/nonexistent/first', 'not-a-real-passphrase', options).then(() => undefined, (error: Error) => error);
    expect(failure?.message).toContain(`(attempt 1): ${stderr.trim()}`);
    expect(homes).toEqual(['/nonexistent/first']);
    expect(logs).toEqual([]);
    expect(stopped).toEqual([]);
  });

  it('fails when "Corrupted protection" comes a second time (only one more try)', async () => {
    const { homes, logs, options } = harness([corrupted(), corrupted(), undefined]);
    await expect(generatePassphraseKey('/nonexistent/first', 'not-a-real-passphrase', options)).rejects.toThrow(/attempt 2\): gpg: signing failed: Corrupted protection/);
    expect(homes).toEqual(['/nonexistent/first', '/nonexistent/fresh-1']);
    expect(logs).toHaveLength(1);
  });
});

/** The live gpg-agent processes whose command line names `home` as --homedir (only this file's own keyring is asked about). */
async function agentsOf(home: string) {
  const alive = (pid: number) => {
    try { return !readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ')[1]?.startsWith('Z'); } catch { return false; }
  };
  const found: number[] = [];
  for (const entry of await readdir('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let args: string[] = [];
    try { args = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0'); } catch { continue; }
    if (path.basename(args[0] ?? '') !== 'gpg-agent') continue;
    const at = args.indexOf('--homedir');
    if (at >= 0 && args[at + 1] === home) found.push(Number(entry));
  }
  for (let tenth = 0; tenth < 20 && found.some(alive); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
  return found.filter(alive);
}

// fix3 L-2: the keyring's gpg-agent was left running after the run; cleanup now stops it (here: the success ending).
describe('backup leaves no gpg-agent of BACKUP_GPG_HOMEDIR behind (L-2)', () => {
  afterEach(async () => { await reapOwnProcesses(); });

  it('stops the keyring agent when the run succeeds, also one that was already running before the run', async () => {
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', gpgHome, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(gpgHome)).length, 'an agent of the test keyring runs before the backup').toBe(1);
    await runBackup();
    const success = JSON.parse(await readFile(path.join(state, 'last-success.json'), 'utf8'));
    expect(success.status).toBe('success');
    successTimestamp = success.timestamp;
    successArtifacts = { database: success.primary.database, documents: success.primary.documents, manifest: success.primary.manifest };
    expect(await agentsOf(gpgHome)).toEqual([]);
  }, BACKUP_TEST_CEILING_MS);
});
