import { execFile, execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/sigterm5 items 2 and 6, for restore-verification.sh and run-restore-drill.sh. Nothing here connects to a database: psql,
 * createdb, dropdb, pg_restore, tar, the schema preflight's tsx and restore-verification.mjs are stand-ins; the URLs name
 * 127.0.0.1:1. The real gpg is used only in the last describe (a keyring of its own under TMPDIR). A process of a run is one whose
 * environment holds that run's own token (KANEI_SIGNAL_PROBE), so nothing else is ever touched.
 */
const execFileAsync = promisify(execFile);
const repo = process.cwd();
const restoreSource = process.env.RESTORE_SCRIPT ?? path.join(repo, 'scripts/restore-verification.sh');
const drillSource = process.env.DRILL_SCRIPT ?? path.join(repo, 'scripts/run-restore-drill.sh');
const libSource = path.join(path.dirname(restoreSource), 'lib');
const HUNG_AFTER_MS = 25_000;

let dir = '';
let bin = '';
let tmp = '';
let input = '';
let keyring = '';
/** a copy of the scripts next to stand-ins of what the restore proof runs from the repository (tsx, restore-verification.mjs) */
let fakeRepo = '';

async function writeExecutable(file: string, lines: string[]) {
  await writeFile(file, lines.join('\n') + '\n', { mode: 0o700 });
  await chmod(file, 0o700);
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-sg5r-'));
  bin = path.join(dir, 'bin');
  tmp = path.join(dir, 'tmp');
  input = path.join(dir, 'input');
  keyring = path.join(dir, 'keyring');
  fakeRepo = path.join(dir, 'repo');
  for (const folder of [bin, tmp, input, keyring, path.join(dir, 'source'), path.join(dir, 'runs'), path.join(fakeRepo, 'scripts'), path.join(fakeRepo, 'node_modules', '.bin')]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  for (const name of ['database.dump.gpg', 'documents.tar.gpg', 'manifest.json.gpg']) await writeFile(path.join(input, name), 'x\n');
  await writeExecutable(path.join(bin, 'psql'), ['#!/bin/sh', 'echo 0']);
  for (const name of ['createdb', 'dropdb']) await writeExecutable(path.join(bin, name), ['#!/bin/sh', `echo "${name}" >> "$FAKE_DIR/calls"`, 'exit 0']);
  // gpg: quick (nothing written), or "busy" for the database decryption (says it started, then 30 s)
  await writeExecutable(path.join(bin, 'gpg'), [
    '#!/bin/sh',
    'for last; do :; done',
    'case "$last" in *database*) if [ "${FAKE_GPG_DATABASE:-}" = busy ]; then : > "$FAKE_DIR/gpg-database-started"; exec sleep 30; fi ;; esac',
    'exit 0'
  ]);
  await writeExecutable(path.join(bin, 'pg_restore'), ['#!/bin/sh', 'cat > /dev/null', 'if [ "${FAKE_PG_RESTORE:-}" = fail ]; then exit 1; fi', 'exit 0']);
  await writeExecutable(path.join(bin, 'tar'), ['#!/bin/sh', 'cat > /dev/null', 'exit 0']);
  // gpgconf writes down each call; FAKE_GPGCONF_END=fail: the call after the first fails (rc 1)
  await writeExecutable(path.join(bin, 'gpgconf'), [
    '#!/bin/sh',
    'echo "gpgconf $*" >> "$FAKE_DIR/calls"',
    'if [ "${FAKE_GPGCONF_END:-}" = fail ] && [ "$(grep -c "^gpgconf " "$FAKE_DIR/calls")" -gt 1 ]; then exit 1; fi',
    'exit 0'
  ]);
  for (const name of ['gpg-connect-agent', 'gpg-agent']) await writeExecutable(path.join(bin, name), ['#!/bin/sh', 'exit 0']);
  await writeExecutable(path.join(fakeRepo, 'scripts', 'restore-verification.sh'), [readFileSync(restoreSource, 'utf8')]);
  await writeExecutable(path.join(fakeRepo, 'scripts', 'run-restore-drill.sh'), [readFileSync(drillSource, 'utf8')]);
  if (existsSync(libSource)) await cp(libSource, path.join(fakeRepo, 'scripts', 'lib'), { recursive: true });
  await writeExecutable(path.join(fakeRepo, 'node_modules', '.bin', 'tsx'), ['#!/bin/sh', 'exit 0']);
  await writeFile(path.join(fakeRepo, 'scripts', 'restore-verification.mjs'), 'process.exit(0);\n', { mode: 0o600 });
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

/** The pids (not zombies) whose environment holds this run's token. */
function processesWithToken(token: string): number[] {
  const found: number[] = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    let environ: Buffer;
    try { environ = readFileSync(`/proc/${entry}/environ`); } catch { continue; }
    if (environ.includes(`KANEI_SIGNAL_PROBE=${token}\0`)) found.push(Number(entry));
  }
  return found;
}

function stracePath(): string {
  try { return execFileSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).trim(); } catch { throw new Error('strace is required for this test'); }
}

type Target = 'restore' | 'drill';
type Run = {
  name: string; target: Target; env?: Record<string, string>; pathPrefix?: string;
  /** a TERM injected by strace at the when-th rt_sigprocmask of the script's own process */
  when?: number;
  /** or a TERM sent once this file (in the run's folder) exists */
  afterFile?: string;
  /** a keyring whose live agents are read the moment the script has ended, BEFORE this run's leftovers are killed (an agent the
   * run's gpg started has the run's token in its environment, so the reaping below would stop it and hide a left agent) */
  agentHome?: string;
};

function environmentFor(run: Run, runDir: string, token: string): NodeJS.ProcessEnv {
  const common = {
    NODE_ENV: 'test' as const,
    PATH: `${run.pathPrefix ? `${run.pathPrefix}:` : ''}${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: dir, LANG: 'C', TMPDIR: tmp, KANEI_PREFLIGHT_TMPDIR: tmp,
    FAKE_DIR: runDir, KANEI_SIGNAL_PROBE: token, RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
    BACKUP_DATABASE_GPG: path.join(input, 'database.dump.gpg'), BACKUP_DOCUMENTS_GPG: path.join(input, 'documents.tar.gpg'),
    BACKUP_MANIFEST_GPG: path.join(input, 'manifest.json.gpg'), RESTORE_GPG_HOMEDIR: keyring, RESTORE_SOURCE_STORAGE_DIR: path.join(dir, 'source')
  };
  if (run.target === 'drill') {
    return { ...common, RESTORE_DATABASE_URL: 'postgresql://probe@127.0.0.1:1/kanei_restore_drill_sg5', DRILL_REPORT: path.join(runDir, 'report', 'drill.json'), ...(run.env ?? {}) };
  }
  return {
    ...common, RESTORE_DATABASE_URL: 'postgresql://probe@127.0.0.1:1/kanei_restore_sg5_probe', RESTORE_TARGET_DB: 'kanei_restore_sg5_probe',
    RESTORED_STORAGE_DIR: path.join(runDir, 'restored'), RESTORE_REPORT: path.join(runDir, 'restore.json'), RESTORE_SCHEMA_REPORT: path.join(runDir, 'schema.json'),
    PG_RESTORE_CMD: path.join(bin, 'pg_restore'), ...(run.env ?? {})
  };
}

async function runScript(run: Run) {
  const token = randomUUID();
  const runDir = path.join(dir, 'runs', run.name);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(path.join(runDir, 'restored'), { recursive: true, mode: 0o700 });
  const script = path.join(fakeRepo, 'scripts', run.target === 'drill' ? 'run-restore-drill.sh' : 'restore-verification.sh');
  const traceFile = path.join(runDir, 'strace.txt');
  const command = run.when !== undefined ? stracePath() : script;
  // traced: the signal mask and handler calls of the script's own process only (no -f), strings cut at 16 characters
  const args = run.when !== undefined
    ? ['-o', traceFile, '-s', '16', '-e', 'trace=rt_sigprocmask,rt_sigaction', '-e', `inject=rt_sigprocmask:signal=SIGTERM:when=${run.when}`, script]
    : [];
  const workBefore = (await readdir(tmp)).sort();
  let stderr = '';
  const child = spawn(command, args, { cwd: repo, env: environmentFor(run, runDir, token), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => undefined);
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
  if (run.afterFile) {
    const marker = path.join(runDir, run.afterFile);
    for (let tenth = 0; tenth < 300 && !existsSync(marker) && child.exitCode === null; tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(marker), `${run.name}: the stand-in started (${run.afterFile})`).toBe(true);
    child.kill('SIGTERM');
  }
  const outcome = await Promise.race([exited, new Promise<null>(resolve => setTimeout(() => resolve(null), HUNG_AFTER_MS))]);
  const agentsLeft = run.agentHome ? await agentsOf(run.agentHome) : [];
  for (const pid of processesWithToken(token)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  try { child.kill('SIGKILL'); } catch { /* gone */ }
  const { code, signal } = await exited;
  const workAfter = (await readdir(tmp)).sort();
  const trace = existsSync(traceFile) ? await readFile(traceFile, 'utf8') : '';
  const calls = existsSync(path.join(runDir, 'calls')) ? (await readFile(path.join(runDir, 'calls'), 'utf8')).split('\n').filter(Boolean) : [];
  // the trace reached the script's exit: with strace the child is strace, which exits with the script's code (or 128+signal)
  const killedBy = /\+\+\+ killed by SIGTERM/.test(trace) ? 'SIGTERM' : signal;
  return {
    hung: outcome === null, code: killedBy ? 128 + 15 : code, killedBy, stderr, trace, calls, agentsLeft,
    newWorkFolders: workAfter.filter(name => !workBefore.includes(name))
  };
}

describe('a TERM at any moment before or after the work folder is made leaves no folder (p7/sigterm5 item 2)', () => {
  // p7-sigterm4-accept out-of-scope 2 (evidence/low2-sweep-restore-full.txt): the work folder was made (mktemp -d) before the EXIT
  // and stop traps were set, so a TERM in between took bash's default action and left an empty kanei-restore-* (restore: n=19-33
  // of 47) in TMPDIR. Here strace injects a TERM at the n-th rt_sigprocmask of the script's own process, for EVERY n from the first
  // to the cleanup's entry (the last rt_sigprocmask before the cleanup sets TERM to SIG_IGN), and two more: the real
  // restore-verification.sh (RESTORED_STORAGE_DIR missing: exit 2) and the real run-restore-drill.sh (a target name that is not
  // kanei_restore_drill_*: exit 2). Whatever n, no new folder may be left in TMPDIR, and the code is the script's own, 143 (the
  // trap ran) or a death by TERM (only before the traps, when nothing has been made yet).
  const shapes: Record<Target, { env: Record<string, string>; code: number }> = {
    restore: { env: { RESTORED_STORAGE_DIR: path.join(tmpdir(), `kanei-missing-${process.pid}-sg5`) }, code: 2 },
    drill: { env: { RESTORE_DATABASE_URL: 'postgresql://probe@127.0.0.1:1/not_a_drill_target' }, code: 2 }
  };

  /** The number of rt_sigprocmask calls before the cleanup's `trap ''` (the last rt_sigaction setting SIGTERM to SIG_IGN). */
  function masksBeforeIgnore(trace: string): number | null {
    const lines = trace.split('\n');
    let ignoreAt = -1;
    lines.forEach((line, index) => { if (/^rt_sigaction\(SIGTERM, \{sa_handler=SIG_IGN/.test(line)) ignoreAt = index; });
    if (ignoreAt < 0) return null;
    return lines.slice(0, ignoreAt).filter(line => /^rt_sigprocmask\(/.test(line)).length;
  }

  it.each(['restore', 'drill'] as const)('%s: a TERM at every rt_sigprocmask up to the cleanup entry leaves no work folder', async (target) => {
    const shape = shapes[target];
    const baseline = await runScript({ name: `sweep-${target}-baseline`, target, env: shape.env, when: 65_535 });
    expect(baseline.hung, 'the baseline ended').toBe(false);
    expect(baseline.code, 'the baseline ends with its own code').toBe(shape.code);
    expect(baseline.newWorkFolders, 'the baseline removed its work folder').toEqual([]);
    const ignoreAt = masksBeforeIgnore(baseline.trace);
    expect(ignoreAt, 'the baseline trace shows the cleanup setting TERM to SIG_IGN').not.toBeNull();
    const outcomes: string[] = [];
    const left: string[] = [];
    for (let when = 1; when <= ignoreAt! + 2; when += 1) {
      const name = `sweep-${target}-${when}`;
      const result = await runScript({ name, target, env: shape.env, when });
      outcomes.push(`${when}:${result.killedBy ? 'killed' : result.code}${result.newWorkFolders.length ? `+left${result.newWorkFolders.length}` : ''}`);
      expect(result.hung, `${name}: the script ended by itself`).toBe(false);
      expect([shape.code, 143], `${name}: its own code or 143`).toContain(result.code);
      if (result.newWorkFolders.length > 0) left.push(`n=${when}: ${result.newWorkFolders.join(',')}`);
      // what a run leaves is removed here, so the next n starts from the same TMPDIR
      for (const folder of result.newWorkFolders) await rm(path.join(tmp, folder), { recursive: true, force: true });
    }
    console.info(`work folder sweep ${target} (cleanup entry after rt_sigprocmask ${ignoreAt}): ${outcomes.join(' ')}`);
    expect(left, `${target}: no n leaves a work folder in TMPDIR`).toEqual([]);
  }, 300_000);
});

/** The live gpg-agent processes whose command line names `home` as --homedir. */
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

describe('the restore proof stops its keyring agent when it ends, whichever way (p7/sigterm5 item 6)', () => {
  // p7-sigterm4-accept out-of-scope 7: restore-verification.sh stopped the agent of RESTORE_GPG_HOMEDIR at its start only, so the
  // agent its gpg started outlived a drill. The cleanup now stops it too (gpgconf --homedir RESTORE_GPG_HOMEDIR --kill gpg-agent,
  // bounded): on success, on failure and on a signal; a failing stop does not change the exit code. Here gpgconf writes down its
  // calls (the stand-ins of the restore proof's steps: success needs neither a database nor gpg).
  const stopCall = () => `gpgconf --homedir ${keyring} --kill gpg-agent`;

  it.each([
    { ending: 'success', env: {}, code: 0 },
    { ending: 'failure (pg_restore fails)', env: { FAKE_PG_RESTORE: 'fail' }, code: 1 },
    { ending: 'SIGTERM during the database decryption', env: { FAKE_GPG_DATABASE: 'busy' }, code: 143, afterFile: 'gpg-database-started' },
    { ending: 'success, the stop at the end fails', env: { FAKE_GPGCONF_END: 'fail' }, code: 0 }
  ])('$ending: the keyring agent is stopped at the start and at the end, for RESTORE_GPG_HOMEDIR only; code $code', async ({ ending, env, code, afterFile }) => {
    const name = `agent-${ending.replace(/[^a-z]+/gi, '-')}`;
    const result = await runScript({ name, target: 'restore', env, ...(afterFile ? { afterFile } : {}) });
    expect(result.hung, `${name}: ended`).toBe(false);
    expect(result.code, `${name}: exit code`).toBe(code);
    const stops = result.calls.filter(line => line.startsWith('gpgconf '));
    expect(stops, `${name}: one stop before the restore proof and one in its cleanup, both of RESTORE_GPG_HOMEDIR`).toEqual([stopCall(), stopCall()]);
    expect(result.newWorkFolders, `${name}: no work folder left`).toEqual([]);
  }, 60_000);
});

describe('the real keyring agent the restore proof starts does not outlive it (p7/sigterm5 item 6)', () => {
  // The real gpg (its agent started by the decryptions with --agent-program '<gpg-agent>|--no-options'), with a keyring of its own
  // and small encrypted inputs; the database, the schema preflight and the integrity checks are stand-ins (fake repository).
  let realBin = '';
  let home = '';
  let other = '';
  let real = { database: '', documents: '', manifest: '' };
  const homes: string[] = [];

  beforeAll(async () => {
    realBin = path.join(dir, 'real-bin');
    await mkdir(realBin, { recursive: true, mode: 0o700 });
    await writeExecutable(path.join(realBin, 'psql'), ['#!/bin/sh', 'echo 0']);
    // the stand-in pg_restore reads the decrypted stream; FAKE_PG_RESTORE=fail fails, =busy says it started and sleeps
    await writeExecutable(path.join(realBin, 'pg_restore'), [
      '#!/bin/sh',
      'if [ "${FAKE_PG_RESTORE:-}" = busy ]; then : > "$FAKE_DIR/pg-restore-started"; exec sleep 30; fi',
      'cat > /dev/null',
      'if [ "${FAKE_PG_RESTORE:-}" = fail ]; then exit 1; fi',
      'exit 0'
    ]);
    // gpg homes are short (the agent's socket path is limited): directly under TMPDIR
    home = await mkdtemp(path.join(tmpdir(), 'g5-'));
    other = await mkdtemp(path.join(tmpdir(), 'g5o-'));
    homes.push(home, other);
    await execFileAsync('gpg', ['--batch', '--homedir', home, '--passphrase', '', '--quick-generate-key', 'Sg5 Probe <sg5@test.invalid>', 'future-default', 'default', '0'], { timeout: 60_000 });
    const plain = path.join(dir, 'plain');
    await mkdir(path.join(plain, 'docs'), { recursive: true, mode: 0o700 });
    await writeFile(path.join(plain, 'docs', 'a.txt'), 'probe\n');
    await execFileAsync('tar', ['--create', '--file', path.join(plain, 'documents.tar'), '--directory', path.join(plain, 'docs'), '.']);
    await writeFile(path.join(plain, 'database.dump'), 'probe database stream\n');
    await writeFile(path.join(plain, 'manifest.json'), '{}\n');
    const encrypt = async (name: string) => {
      const out = path.join(dir, `${name}.gpg`);
      await execFileAsync('gpg', ['--batch', '--homedir', home, '--trust-model', 'always', '--recipient', 'sg5@test.invalid', '--output', out, '--encrypt', path.join(plain, name)], { timeout: 30_000 });
      return out;
    };
    real = { database: await encrypt('database.dump'), documents: await encrypt('documents.tar'), manifest: await encrypt('manifest.json') };
    await execFileAsync('gpgconf', ['--homedir', home, '--kill', 'gpg-agent'], { timeout: 10_000 });
  }, 120_000);

  afterAll(async () => {
    for (const keyringHome of homes) {
      await execFileAsync('gpgconf', ['--homedir', keyringHome, '--kill', 'gpg-agent'], { timeout: 10_000 }).catch(() => undefined);
      await rm(keyringHome, { recursive: true, force: true });
    }
  }, 60_000);

  it.each([
    { ending: 'success', env: {}, code: 0 },
    { ending: 'failure (pg_restore fails)', env: { FAKE_PG_RESTORE: 'fail' }, code: 1 },
    { ending: 'SIGTERM during pg_restore', env: { FAKE_PG_RESTORE: 'busy' }, code: 143, afterFile: 'pg-restore-started' }
  ])('$ending: no agent of RESTORE_GPG_HOMEDIR is left; the agent of another keyring still runs', async ({ ending, env, code, afterFile }) => {
    await new Promise(resolve => execFile('gpg-connect-agent', ['--homedir', other, '/bye'], { timeout: 30_000 }, resolve));
    expect((await agentsOf(other)).length, 'an agent of another keyring runs').toBe(1);
    const name = `real-agent-${ending.replace(/[^a-z]+/gi, '-')}`;
    const result = await runScript({
      name, target: 'restore', pathPrefix: realBin, agentHome: home, ...(afterFile ? { afterFile } : {}),
      env: {
        PATH: `${realBin}:${process.env.PATH ?? '/usr/bin:/bin'}`, RESTORE_GPG_HOMEDIR: home, PG_RESTORE_CMD: path.join(realBin, 'pg_restore'),
        BACKUP_DATABASE_GPG: real.database, BACKUP_DOCUMENTS_GPG: real.documents, BACKUP_MANIFEST_GPG: real.manifest, ...env
      }
    });
    expect(result.hung, `${name}: ended`).toBe(false);
    expect(result.code, `${name}: exit code (stderr: ${result.stderr.split('\n').filter(Boolean).slice(-3).join(' | ')})`).toBe(code);
    expect(result.agentsLeft, `${name}: at the script's end, the agent of RESTORE_GPG_HOMEDIR had been stopped by the cleanup`).toEqual([]);
    expect((await agentsOf(other)).length, `${name}: only RESTORE_GPG_HOMEDIR's agent is stopped`).toBe(1);
    await execFileAsync('gpgconf', ['--homedir', other, '--kill', 'gpg-agent'], { timeout: 10_000 });
  }, 90_000);
});
