import { execFile } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { link, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * The backup script's guards that act before any database work: the two lock files (state folder and TMPDIR). These runs never
 * reach a database: both URLs name port 1 on 127.0.0.1, and psql/createdb/dropdb/pg_dump/pg_restore are stand-ins that record
 * their call and fail. BACKUP_SCRIPT may name another copy of the script (mutation runs).
 */
const script = process.env.BACKUP_SCRIPT ?? path.join(process.cwd(), 'scripts/backup-kanei.sh');
const FAKE_URL = 'postgresql://kanei_guard@127.0.0.1:1/kanei_backup_guard_source';
const FAKE_VERIFY_URL = 'postgresql://kanei_guard@127.0.0.1:1/kanei_backup_verify_guard';
let dir = '';
let bin = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kbg-'));
  bin = path.join(dir, 'bin');
  await mkdir(bin, { mode: 0o700 });
  for (const tool of ['psql', 'createdb', 'dropdb', 'pg_dump', 'pg_restore']) {
    await writeFile(path.join(bin, tool), ['#!/bin/sh', 'printf "%s %s\\n" "$(basename "$0")" "$*" >> "$GUARD_CALLS"', 'exit 1'].join('\n'), { mode: 0o700 });
  }
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

let caseNumber = 0;
/** A fresh set of folders for one run. `documents` does not exist unless asked for, so a run that passes both locks stops right after them. */
async function makeCase(options: { documents?: boolean } = {}) {
  caseNumber += 1;
  const root = path.join(dir, `c${caseNumber}`);
  const c = {
    root,
    state: path.join(root, 'state'),
    tmp: path.join(root, 'tmp'),
    primary: path.join(root, 'primary'),
    secondary: path.join(root, 'secondary'),
    documents: path.join(root, 'documents'),
    key: path.join(root, 'public.asc'),
    home: path.join(root, 'gnupg'),
    calls: path.join(root, 'calls.txt')
  };
  for (const folder of [root, c.state, c.tmp, c.primary, c.home]) await mkdir(folder, { mode: 0o700, recursive: true });
  if (options.documents) await mkdir(c.documents, { mode: 0o700 });
  await writeFile(c.key, 'not a key: the guards under test stop before it is used\n', { mode: 0o600 });
  return c;
}
type Case = Awaited<ReturnType<typeof makeCase>>;

function runScript(c: Case, extra: Record<string, string> = {}) {
  return new Promise<{ code: number; stdout: string; stderr: string }>(resolve => {
    execFile('bash', [script], {
      cwd: process.cwd(),
      timeout: 60_000,
      env: {
        PATH: `${bin}:${process.env.PATH ?? ''}`,
        HOME: c.root,
        GUARD_CALLS: c.calls,
        DATABASE_URL: FAKE_URL,
        BACKUP_VERIFY_DATABASE_URL: FAKE_VERIFY_URL,
        DOCUMENT_STORAGE_DIR: c.documents,
        BACKUP_ROOT: c.primary,
        BACKUP_SECONDARY_ROOT: c.secondary,
        BACKUP_STATE_DIR: c.state,
        BACKUP_GPG_PUBLIC_KEY: c.key,
        BACKUP_GPG_HOMEDIR: c.home,
        BACKUP_MIN_FREE_MB: '1',
        TMPDIR: c.tmp,
        KANEI_PREFLIGHT_TMPDIR: c.tmp,
        ...extra
      }
    }, (error, stdout, stderr) => {
      const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : -1) : 0;
      resolve({ code, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

const LOCKS = [
  ['the run lock in the state folder', (c: Case) => path.join(c.state, 'backup.lock')],
  ['the TMPDIR lock', (c: Case) => path.join(c.tmp, '.kanei-backup-tmp.lock')]
] as const;
const PRECIOUS = Buffer.from('precious bytes: a lock path that already names a file must never empty it\n\u0000ÿ tail\n', 'latin1');

describe('backup lock files', () => {
  // L-1: the locks are opened without truncating. A regular file (or a hard link to one, which no symlink check sees) already at
  // the lock path keeps every byte, and the run still passes the lock (it stops at the next check, the missing documents folder).
  for (const [label, lockPath] of LOCKS) {
    it(`keeps every byte of a regular file with content already at ${label}`, async () => {
      const c = await makeCase();
      await writeFile(lockPath(c), PRECIOUS, { mode: 0o600 });
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
      expect(readFileSync(lockPath(c)).equals(PRECIOUS)).toBe(true);
    });

    it(`keeps every byte of the file a hard link at ${label} points to`, async () => {
      const c = await makeCase();
      const victim = path.join(c.root, 'victim-key.asc');
      await writeFile(victim, PRECIOUS, { mode: 0o600 });
      await link(victim, lockPath(c));
      const inode = statSync(victim).ino;
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain('DOCUMENT_STORAGE_DIR is not a directory');
      expect(statSync(victim).ino).toBe(inode);
      expect(readFileSync(victim).equals(PRECIOUS)).toBe(true);
    });

    // L-3: a real directory at the lock path is refused like the other lock refusals (rc 2, one fixed line), not by a bash error.
    it(`refuses a real directory at ${label} with rc 2 and a fixed line`, async () => {
      const c = await makeCase();
      await mkdir(lockPath(c), { mode: 0o700 });
      await writeFile(path.join(lockPath(c), 'inside.txt'), PRECIOUS, { mode: 0o600 });
      const result = await runScript(c);
      expect(result.code).toBe(2);
      expect(result.stderr).toContain(`refused: ${lockPath(c)} is not a regular file`);
      expect(result.stderr).not.toMatch(/line \d+:|Is a directory/);
      expect(result.stdout).not.toContain('backup stage');
      expect(readFileSync(path.join(lockPath(c), 'inside.txt')).equals(PRECIOUS)).toBe(true);
    });
  }
});

