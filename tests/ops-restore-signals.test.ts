import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/sigterm2 Low-4 and Low-5: TERM, INT and HUP stop run-restore-drill.sh and restore-verification.sh, whenever they arrive (before
 * the restore job, while it is being started, at the moment the traps are put back, while it runs), in bounded time, with
 * 143/130/129, leaving no process of the run, and (drill) the EXIT cleanup drops the drill database only after the tree has stopped.
 * Nothing here connects to a database: createdb, dropdb, psql, pg_restore, gpg, gpgconf, gpg-connect-agent and gpg-agent are
 * stand-ins on PATH, the URLs name 127.0.0.1:1 (nothing listens there) and the drill runs a stand-in restore-verification.sh.
 * A process of a run is one whose environment holds that run's own token (KANEI_SIGNAL_PROBE), so nothing else is ever touched.
 */
const repo = process.cwd();
const drillSource = process.env.DRILL_SCRIPT ?? path.join(repo, 'scripts/run-restore-drill.sh');
const restoreScript = process.env.RESTORE_SCRIPT ?? path.join(repo, 'scripts/restore-verification.sh');
const HUNG_AFTER_MS = 25_000; // a run not over by then counts as hung; it and its processes are then killed
const STOP_BOUND_MS = 8_000; // from the signal to the end of the script (the stand-ins that are waited for take at most 2 s)

let dir = '';
let bin = '';
let drillScript = '';
let tmp = '';
let input = '';
let rmBin = '';
let nestDrill = '';

async function writeExecutable(file: string, lines: string[]) {
  await writeFile(file, lines.join('\n') + '\n', { mode: 0o700 });
  await chmod(file, 0o700);
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-sig-'));
  bin = path.join(dir, 'bin');
  tmp = path.join(dir, 'tmp');
  input = path.join(dir, 'input');
  for (const folder of [bin, tmp, input, path.join(dir, 'keyring'), path.join(dir, 'source'), path.join(dir, 'drill-scripts'), path.join(dir, 'runs')]) {
    await mkdir(folder, { recursive: true, mode: 0o700 });
  }
  for (const name of ['database.dump.gpg', 'documents.tar.gpg', 'manifest.json.gpg']) await writeFile(path.join(input, name), 'x\n');
  // the alive/gone state of the pid in file $1 (a zombie counts as gone), for the stand-in dropdb's record
  const state = 'state() { if [ ! -s "$1" ]; then echo none; return; fi; s=$(cut -d" " -f3 "/proc/$(cat "$1")/stat" 2>/dev/null); if [ -n "$s" ] && [ "$s" != Z ]; then echo alive; else echo gone; fi; }';
  await writeExecutable(path.join(bin, 'createdb'), [
    '#!/bin/sh',
    'echo "createdb" >> "$FAKE_DIR/calls"',
    'if [ -n "${FAKE_CREATEDB_SLEEP:-}" ]; then : > "$FAKE_DIR/createdb-started"; sleep "$FAKE_CREATEDB_SLEEP"; fi',
    'exit 0'
  ]);
  await writeExecutable(path.join(bin, 'dropdb'), [
    '#!/bin/sh',
    state,
    'echo "dropdb restore=$(state "$FAKE_DIR/restore.pid") child=$(state "$FAKE_DIR/restore-child.pid")" >> "$FAKE_DIR/calls"',
    // FAKE_DROPDB_CLEANUP_SLEEP: the second drop (the EXIT cleanup's) says it started, takes that long, and says it ended
    'if [ -n "${FAKE_DROPDB_CLEANUP_SLEEP:-}" ] && [ "$(grep -c "^dropdb " "$FAKE_DIR/calls")" = 2 ]; then',
    '  : > "$FAKE_DIR/dropdb-cleanup-started"; sleep "$FAKE_DROPDB_CLEANUP_SLEEP"; : > "$FAKE_DIR/dropdb-cleanup-ended"',
    'fi',
    'exit 0'
  ]);
  await writeExecutable(path.join(bin, 'psql'), [
    '#!/bin/sh',
    'if [ -n "${FAKE_PSQL_SLEEP:-}" ]; then : > "$FAKE_DIR/psql-started"; sleep "$FAKE_PSQL_SLEEP"; fi',
    'echo 0'
  ]);
  // gpg: the database / documents decryption is quick (nothing written), "stuck" (1 MiB to a pipe nobody reads, then 30 s) or
  // "busy" (30 s). The decrypted file is the last argument.
  await writeExecutable(path.join(bin, 'gpg'), [
    '#!/bin/sh',
    'for last; do :; done',
    'case "$last" in',
    '  *database*) mode=${FAKE_GPG_DATABASE:-quick}; part=database ;;',
    '  *documents*) mode=${FAKE_GPG_DOCUMENTS:-quick}; part=documents ;;',
    '  *) mode=quick; part=other ;;',
    'esac',
    'case "$mode" in',
    '  stuck) : > "$FAKE_DIR/gpg-$part-started"; head -c 1048576 /dev/zero; exec sleep 30 ;;',
    '  busy) : > "$FAKE_DIR/gpg-$part-started"; exec sleep 30 ;;',
    'esac',
    'exit 0'
  ]);
  await writeExecutable(path.join(bin, 'pg_restore'), [
    '#!/bin/sh',
    'if [ "${FAKE_PG_RESTORE:-}" = stuck ]; then : > "$FAKE_DIR/pg-restore-started"; exec sleep 30; fi',
    'cat > /dev/null'
  ]);
  for (const name of ['gpgconf', 'gpg-connect-agent', 'gpg-agent']) await writeExecutable(path.join(bin, name), ['#!/bin/sh', 'exit 0']);
  // p7/sigterm3 Low-2: an rm (first on PATH for the nested runs only) that writes its start, takes FAKE_RM_SLEEP seconds, runs the real
  // rm and writes its end, naming whose work folder it removes. The real drill, restore-verification.sh and lib, side by side.
  const realRm = execFileSync('sh', ['-c', 'command -v rm'], { encoding: 'utf8' }).trim();
  rmBin = path.join(dir, 'rm-bin');
  await mkdir(rmBin, { recursive: true, mode: 0o700 });
  await writeExecutable(path.join(rmBin, 'rm'), [
    '#!/bin/sh',
    'for last; do :; done',
    'case "$last" in *kanei-restore-drill-*) who=drill ;; *kanei-restore-*) who=restore ;; *) who=other ;; esac',
    'echo "start $who" >> "$FAKE_DIR/rm-log"',
    'sleep "${FAKE_RM_SLEEP:-0}"',
    `${JSON.stringify(realRm)} "$@"`,
    'status=$?',
    'echo "end $who" >> "$FAKE_DIR/rm-log"',
    'exit "$status"'
  ]);
  nestDrill = path.join(dir, 'nest-scripts', 'run-restore-drill.sh');
  await mkdir(path.join(dir, 'nest-scripts'), { recursive: true, mode: 0o700 });
  await writeExecutable(nestDrill, [readFileSync(drillSource, 'utf8')]);
  await writeExecutable(path.join(dir, 'nest-scripts', 'restore-verification.sh'), [readFileSync(restoreScript, 'utf8')]);
  const nestLib = path.join(path.dirname(drillSource), 'lib');
  if (existsSync(nestLib)) await cp(nestLib, path.join(dir, 'nest-scripts', 'lib'), { recursive: true });
  // the drill runs restore-verification.sh from its own folder: a copy of the drill (and of the shared stop functions) next to a
  // stand-in restore proof that says it started, then takes 30 s in a child it does not stop when it ends
  drillScript = path.join(dir, 'drill-scripts', 'run-restore-drill.sh');
  await writeExecutable(drillScript, [readFileSync(drillSource, 'utf8')]);
  const lib = path.join(path.dirname(drillSource), 'lib');
  if (existsSync(lib)) await cp(lib, path.join(dir, 'drill-scripts', 'lib'), { recursive: true });
  // FAKE_RESTORE_DEAF=1: it does not hear TERM for its first second (as a child that bash has forked and that has not yet exec'd:
  // the TERM is dropped), then ends at a TERM and stops its child. Only a TERM sent again reaches it.
  await writeExecutable(path.join(dir, 'drill-scripts', 'restore-verification.sh'), [
    '#!/bin/sh',
    // FAKE_RESTORE_QUICK=pass: a restore proof that passes at once (the drill then ends with 0 and its cleanup runs)
    'if [ "${FAKE_RESTORE_QUICK:-}" = pass ]; then',
    '  printf "%s\\n" \'{"passed":true,"target":"kanei_restore_drill_signals","row_count_mismatches":[],"database":{"tables":0},"documents":{"checked":0},"schema_preflight":{"ok":true},"rpo_seconds":0,"rto_seconds":0}\' > "$RESTORE_REPORT"',
    '  exit 0',
    'fi',
    // p7/sigterm4 Low-3: FAKE_RESTORE_DEAF=always: it never hears TERM (nor does its sleep), so the stop waits its whole time
    'if [ "${FAKE_RESTORE_DEAF:-}" = always ]; then trap "" TERM; echo $$ > "$FAKE_DIR/restore.pid"; : > "$FAKE_DIR/restore-started"; sleep 30; exit 0; fi',
    'deaf=${FAKE_RESTORE_DEAF:-}',
    'if [ "$deaf" = 1 ]; then trap "" TERM; fi',
    // FAKE_RESTORE_SPAWN_ON_TERM=1: at TERM it starts one more child and ends at once (a child forked after the stop listed the tree)
    'if [ "${FAKE_RESTORE_SPAWN_ON_TERM:-}" = 1 ]; then trap \'sleep 30 & exit 143\' TERM; fi',
    'echo $$ > "$FAKE_DIR/restore.pid"',
    'if [ "$deaf" = 1 ]; then : > "$FAKE_DIR/restore-started"; sleep 1; trap \'kill $child 2>/dev/null; exit 143\' TERM; fi',
    'sleep 30 & child=$!',
    'echo $child > "$FAKE_DIR/restore-child.pid"',
    'if [ "$deaf" != 1 ]; then : > "$FAKE_DIR/restore-started"; fi',
    'wait',
    'exit 0'
  ]);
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

function programOf(pid: number): string {
  try {
    const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
    return args.slice(0, 2).map(arg => path.basename(arg)).join(' ');
  } catch { return '?'; }
}

async function stracePath(): Promise<string> {
  const { execFileSync } = await import('node:child_process');
  try { return execFileSync('sh', ['-c', 'command -v strace'], { encoding: 'utf8' }).trim(); } catch { throw new Error('strace is required for this test'); }
}

type Target = 'drill' | 'restore' | 'backup';
const backupScript = process.env.BACKUP_SCRIPT ?? path.join(repo, 'scripts/backup-kanei.sh');
type Run = {
  name: string; target: Target; signal: NodeJS.Signals; env?: Record<string, string>;
  /** the signal is sent to the script once this file (in the run's folder) exists */
  afterFile?: string;
  /** or injected by strace at the when-th call of the script's own process */
  inject?: { call: 'setpgid' | 'rt_sigaction' | 'rt_sigprocmask'; when: number };
  traceSigaction?: boolean;
  /** p7/sigterm3: another copy of the script to run (the nested drill), a folder first on PATH, a second signal once this file
   * exists, and the exit code the script must end with when it is not the first signal's */
  script?: string;
  pathPrefix?: string;
  second?: { afterFile?: string; delayMs?: number; signal: NodeJS.Signals };
  expectCode?: number;
};

function environmentFor(run: Run, runDir: string, token: string): NodeJS.ProcessEnv {
  const common = {
    NODE_ENV: 'test' as const, // the type requires it; nothing else of the test runner's environment is passed on but PATH
    PATH: `${run.pathPrefix ? `${run.pathPrefix}:` : ''}${bin}:${process.env.PATH ?? '/usr/bin:/bin'}`, HOME: dir, LANG: 'C', TMPDIR: tmp, KANEI_PREFLIGHT_TMPDIR: tmp,
    FAKE_DIR: runDir, KANEI_SIGNAL_PROBE: token,
    RESTORE_CONFIRM_TOKEN: 'kanei-restore-confirm-20261119',
    BACKUP_DATABASE_GPG: path.join(input, 'database.dump.gpg'), BACKUP_DOCUMENTS_GPG: path.join(input, 'documents.tar.gpg'),
    BACKUP_MANIFEST_GPG: path.join(input, 'manifest.json.gpg'), RESTORE_GPG_HOMEDIR: path.join(dir, 'keyring'),
    RESTORE_SOURCE_STORAGE_DIR: path.join(dir, 'source')
  };
  if (run.target === 'backup') {
    // p7/sigterm4 Low-2: the backup ends at once with 2 (a preflight TMPDIR longer than 60 characters, checked after the traps are
    // set and before any database work), so its EXIT cleanup runs: the failure record, the alert, the keyring agent stop.
    return {
      ...common, DATABASE_URL: 'postgresql://probe@127.0.0.1:1/kanei_signal_probe', DOCUMENT_STORAGE_DIR: path.join(dir, 'source'),
      BACKUP_ROOT: path.join(runDir, 'primary'), BACKUP_SECONDARY_ROOT: path.join(runDir, 'secondary'), BACKUP_STATE_DIR: path.join(runDir, 'state'),
      BACKUP_GPG_PUBLIC_KEY: path.join(input, 'manifest.json.gpg'), BACKUP_GPG_HOMEDIR: path.join(dir, 'keyring'),
      BACKUP_VERIFY_DATABASE_URL: 'postgresql://probe@127.0.0.1:1/kanei_backup_verify_signal_probe',
      BACKUP_ALERT_CMD: `cat >> ${JSON.stringify(path.join(runDir, 'alerts'))}`, KANEI_PREFLIGHT_TMPDIR: `/${'x'.repeat(70)}`,
      ...(run.env ?? {})
    };
  }
  if (run.target === 'drill') {
    return { ...common, RESTORE_DATABASE_URL: 'postgresql://drill@127.0.0.1:1/kanei_restore_drill_signals', DRILL_REPORT: path.join(runDir, 'report', 'drill.json'), ...(run.env ?? {}) };
  }
  return {
    ...common, RESTORE_DATABASE_URL: 'postgresql://restore@127.0.0.1:1/kanei_restore_signals_probe', RESTORE_TARGET_DB: 'kanei_restore_signals_probe',
    RESTORED_STORAGE_DIR: path.join(runDir, 'restored'), RESTORE_REPORT: path.join(runDir, 'restore.json'), PG_RESTORE_CMD: path.join(bin, 'pg_restore'),
    ...(run.env ?? {})
  };
}

async function runAndSignal(run: Run) {
  const token = randomUUID();
  const runDir = path.join(dir, 'runs', run.name);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(path.join(runDir, 'restored'), { recursive: true, mode: 0o700 });
  const script = run.script ?? (run.target === 'drill' ? drillScript : run.target === 'backup' ? backupScript : restoreScript);
  const traceFile = path.join(runDir, 'strace.txt');
  const command = run.inject ? await stracePath() : script;
  const traced = run.inject?.call === 'rt_sigprocmask' ? 'trace=rt_sigprocmask,rt_sigaction'
    : run.traceSigaction || run.inject?.call === 'rt_sigaction' ? 'trace=setpgid,rt_sigaction' : 'trace=setpgid';
  const args = run.inject
    ? ['-ttt', '-o', traceFile, '-s', '16', '-e', traced,
      '-e', `inject=${run.inject.call}:signal=${run.signal}:when=${run.inject.when}`, script]
    : [];
  const workBefore = (await readdir(tmp)).sort();
  let stderr = '';
  const child = spawn(command, args, { cwd: repo, env: environmentFor(run, runDir, token), stdio: ['ignore', 'pipe', 'pipe'] });
  child.stdout.on('data', () => undefined);
  // p7/sigterm4 Low-3: when the stop wait's "still running after" line came (ms since the epoch), to time the stop wait itself
  let stopLineAt = 0;
  child.stderr.on('data', chunk => { stderr += String(chunk); if (!stopLineAt && stderr.includes('still running after')) stopLineAt = Date.now(); });
  let leftAtExit: string[] = [];
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child.once('exit', (code, signal) => {
    // what of the run is still there at the very moment the script has ended (no grace: the stop waits for the tree)
    leftAtExit = processesWithToken(token).filter(pid => pid !== child.pid).map(programOf).sort();
    resolve({ code, signal });
  }));
  let signalledAt = Date.now();
  if (run.afterFile) {
    const marker = path.join(runDir, run.afterFile);
    for (let tenth = 0; tenth < 300 && !existsSync(marker); tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(marker), `${run.name}: the stand-in started (${run.afterFile})`).toBe(true);
    signalledAt = Date.now();
    child.kill(run.signal);
  }
  if (run.second?.afterFile) {
    const marker = path.join(runDir, run.second.afterFile);
    for (let tenth = 0; tenth < 300 && !existsSync(marker) && child.exitCode === null; tenth += 1) await new Promise(resolve => setTimeout(resolve, 100));
    expect(existsSync(marker), `${run.name}: the second signal's moment came (${run.second.afterFile})`).toBe(true);
    child.kill(run.second.signal);
  } else if (run.second?.delayMs !== undefined) {
    // p7/sigterm4 Low-3: the second signal a fixed time after the first (during the stop wait)
    await new Promise(resolve => setTimeout(resolve, run.second!.delayMs));
    expect(child.exitCode, `${run.name}: the script is still in its stop wait when the second signal is sent`).toBeNull();
    child.kill(run.second.signal);
  }
  const outcome = await Promise.race([exited, new Promise<null>(resolve => setTimeout(() => resolve(null), HUNG_AFTER_MS))]);
  const endedAt = Date.now();
  const trace = run.inject && existsSync(traceFile) ? await readFile(traceFile, 'utf8') : '';
  if (run.inject) {
    const injected = new RegExp(`^(\\d+\\.\\d+) --- ${run.signal} \\{si_signo=${run.signal}, si_code=SI_KERNEL\\} ---$`, 'm').exec(trace);
    if (injected) signalledAt = Math.round(Number(injected[1]) * 1000);
  }
  const hungLeft = outcome === null ? processesWithToken(token).map(programOf).sort() : [];
  // A failing run must not leave its processes to the rest of the file.
  for (const pid of processesWithToken(token)) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } }
  try { child.kill('SIGKILL'); } catch { /* gone */ }
  const { code, signal } = await exited;
  const workAfter = (await readdir(tmp)).sort();
  const calls = existsSync(path.join(runDir, 'calls')) ? (await readFile(path.join(runDir, 'calls'), 'utf8')).split('\n').filter(Boolean) : [];
  const rmLog = existsSync(path.join(runDir, 'rm-log')) ? (await readFile(path.join(runDir, 'rm-log'), 'utf8')).split('\n').filter(Boolean) : [];
  const markers = new Set(await readdir(runDir));
  return {
    rmLog, markers,
    hung: outcome === null, hungLeft, elapsedMs: endedAt - signalledAt, stopLineMs: stopLineAt ? stopLineAt - signalledAt : null,
    leftAtExit, stderr, trace, calls, killedBy: signal,
    code: signal ? 128 + ({ SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 } as Record<string, number>)[signal]! : code,
    newWorkFolders: workAfter.filter(name => !workBefore.includes(name))
  };
}

const CODES = { SIGTERM: 143, SIGINT: 130, SIGHUP: 129 } as const;

function expectStoppedCleanly(run: Run, result: Awaited<ReturnType<typeof runAndSignal>>) {
  expect(result.hung, `${run.name}: the script ended by itself (it did not hang); left: ${result.hungLeft.join(', ') || 'none'}`).toBe(false);
  expect(result.killedBy, `${run.name}: the script exited through its trap, it was not killed by the signal`).toBeNull();
  expect(result.code, `${run.name}: exit code`).toBe(run.expectCode ?? CODES[run.signal as keyof typeof CODES]);
  expect(result.elapsedMs, `${run.name}: from the signal to the end of the script`).toBeLessThan(STOP_BOUND_MS);
  expect(result.leftAtExit, `${run.name}: no process of the run is left when the script has ended`).toEqual([]);
  expect(result.stderr, `${run.name}: nothing of the tree outlived the stop wait`).not.toContain('still running after');
  expect(result.newWorkFolders, `${run.name}: the script's work folder was removed`).toEqual([]);
  if (run.target === 'drill') {
    // the reset before createdb, then the EXIT cleanup's drop, which ran when the restore proof and its child had already stopped
    const drops = result.calls.filter(line => line.startsWith('dropdb '));
    expect(drops, `${run.name}: dropdb calls (the reset, then the cleanup)`).toHaveLength(2);
    expect(drops[1], `${run.name}: the cleanup's dropdb ran after the restore proof and its child had stopped`).not.toContain('alive');
  }
}

/** The setpgid and rt_sigaction lines of a trace, in order. */
function traceCalls(trace: string) {
  return [...trace.matchAll(/^\d+\.\d+ (setpgid|rt_sigaction)\((\w+), ([^,)]*)/gm)].map(match => ({ call: match[1]!, first: match[2]!, second: match[3]! }));
}

/** The N-th setpgid of a trace: [child, group]. */
function setpgidCall(trace: string, n: number): [number, number] | null {
  const call = traceCalls(trace).filter(entry => entry.call === 'setpgid')[n - 1];
  return call ? [Number(call.first), Number(call.second)] : null;
}

/** The number (among the rt_sigaction calls) of the first rt_sigaction for `signal` after the afterSetpgid-th setpgid and before the next. */
function firstSigactionAfter(trace: string, signal: NodeJS.Signals, afterSetpgid: number): number | null {
  let setpgids = 0;
  let sigactions = 0;
  for (const entry of traceCalls(trace)) {
    if (entry.call === 'setpgid') { setpgids += 1; if (setpgids > afterSetpgid) return null; continue; }
    sigactions += 1;
    if (setpgids === afterSetpgid && entry.first === signal) return sigactions;
  }
  return null;
}

/** The injected run hit the call it was meant for: the when-th rt_sigaction sets `signal`, and the injection is the next trace line. */
function expectInjectedAtSigaction(name: string, trace: string, signal: NodeJS.Signals, when: number, afterSetpgid: number) {
  expect(firstSigactionAfter(trace, signal, afterSetpgid), `${name}: rt_sigaction ${when} of this run is the target call`).toBe(when);
  const lines = trace.split('\n');
  const sigactions = lines.map((text, index) => ({ text, index })).filter(({ text }) => /^\d+\.\d+ rt_sigaction\(/.test(text));
  const target = sigactions[when - 1];
  expect(target?.text, `${name}: call ${when} sets ${signal}`).toMatch(new RegExp(`^\\d+\\.\\d+ rt_sigaction\\(${signal}, `));
  expect(lines[target!.index + 1], `${name}: injected right after that call`).toMatch(new RegExp(`^\\d+\\.\\d+ --- ${signal} \\{si_signo=${signal}, si_code=SI_KERNEL\\} ---$`));
}

/**
 * Runs `make(when)` with the signal injected at rt_sigaction number `when`, aimed at the first rt_sigaction for `signal` after the
 * afterSetpgid-th setpgid (the number read from the baseline trace). The number of rt_sigaction calls before it is not the same in
 * every run (bash sets and restores a SIGINT handler around a foreground wait only when the child has not ended yet), so a run that
 * missed (its trace shows the target at another number) is not judged and the next run aims at that number; up to 8 runs. The
 * judged run is the last one, and the caller asserts it hit the target (expectInjectedAtSigaction).
 */
async function runAimedAtSigaction(baseline: string, signal: NodeJS.Signals, afterSetpgid: number, make: (when: number) => Run) {
  let when = firstSigactionAfter(baseline, signal, afterSetpgid);
  expect(when, `the baseline trace has an rt_sigaction(${signal}) after setpgid ${afterSetpgid}`).not.toBeNull();
  let run = make(when!);
  let result = await runAndSignal(run);
  const missed: string[] = [];
  for (let attempt = 1; attempt < 8 && firstSigactionAfter(result.trace, signal, afterSetpgid) !== when; attempt += 1) {
    const seen = firstSigactionAfter(result.trace, signal, afterSetpgid);
    missed.push(`${when}->${seen ?? 'not reached'}`);
    if (seen !== null) when = seen;
    run = make(when!);
    result = await runAndSignal(run);
  }
  return { run, result, when: when!, missed };
}

function expectInjectedAtJobStart(name: string, trace: string, signal: NodeJS.Signals, when: number) {
  const call = setpgidCall(trace, when);
  expect(call, `${name}: setpgid call ${when} is in the trace (the job is started in its own process group)`).not.toBeNull();
  expect(call![0], `${name}: call ${when} makes a new group (the job leader)`).toBe(call![1]);
  expect(trace, `${name}: the signal was injected`).toMatch(new RegExp(`--- ${signal} \\{si_signo=${signal}, si_code=SI_KERNEL\\} ---`));
}

describe('run-restore-drill.sh stops on TERM, INT and HUP at any moment (p7/sigterm2 Low-4)', () => {
  it('SIGTERM before the restore proof (while createdb runs): 143, the drill database dropped by the cleanup, nothing left', async () => {
    const run: Run = { name: 'drill-before', target: 'drill', signal: 'SIGTERM', afterFile: 'createdb-started', env: { FAKE_CREATEDB_SLEEP: '2' } };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);

  it('SIGTERM while the restore proof job is being started (its setpgid): 143, nothing left, the cleanup after the stop', async () => {
    const run: Run = { name: 'drill-start', target: 'drill', signal: 'SIGTERM', inject: { call: 'setpgid', when: 1 } };
    const result = await runAndSignal(run);
    expectInjectedAtJobStart(run.name, result.trace, run.signal, 1);
    expectStoppedCleanly(run, result);
  }, 60_000);

  describe('at the moment the traps are put back after the restore proof job has started', () => {
    let baseline = '';
    beforeAll(async () => {
      const run: Run = { name: 'drill-resume-baseline', target: 'drill', signal: 'SIGTERM', inject: { call: 'setpgid', when: 1 }, traceSigaction: true };
      const result = await runAndSignal(run);
      expectStoppedCleanly(run, result);
      baseline = result.trace;
    }, 60_000);

    it.each(['SIGTERM', 'SIGHUP'] as const)('%s there goes through the stop: its code, nothing left, the cleanup after the stop', async (signal) => {
      const { run, result, when, missed } = await runAimedAtSigaction(baseline, signal, 1,
        at => ({ name: `drill-resume-${signal}`, target: 'drill', signal, inject: { call: 'rt_sigaction', when: at } }));
      expectInjectedAtSigaction(`${run.name} (missed runs: ${missed.join(', ') || 'none'})`, result.trace, signal, when, 1);
      expectStoppedCleanly(run, result);
    }, 60_000);
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s while the restore proof runs: its code at once (not when the proof ends), the proof and its child stopped before the cleanup drops the database', async (signal) => {
    const run: Run = { name: `drill-during-${signal}`, target: 'drill', signal, afterFile: 'restore-started' };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);

  // The shared stop sends TERM again every half second (scripts/lib/stop-tree.sh resignal_tree), as backup-kanei.sh does. The stand-in
  // hears TERM from 1 s after it started: with the half-second TERM it is stopped by about 1.5 s, without it only the 10 s stop wait
  // ends (and it is left running).
  // A child forked after the stop has listed the tree, whose parent then ends, is adopted by init: it is in no list of the tree. It is
  // still in the restore proof job's process group, which the stop reads once more before it ends (repeat run 6 of this branch left a
  // `sleep 30` of the stand-in this way, at random; here it happens every time).
  it('a process the restore proof forks at the TERM, as it ends, is stopped too (found in the job\'s process group)', async () => {
    const run: Run = { name: 'drill-spawn-at-term', target: 'drill', signal: 'SIGTERM', afterFile: 'restore-started', env: { FAKE_RESTORE_SPAWN_ON_TERM: '1' } };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);

  it('a restore proof that misses the first TERM (as one forked by bash that has not yet exec\'d) is reached by the TERM sent again', async () => {
    const run: Run = { name: 'drill-deaf-at-first', target: 'drill', signal: 'SIGTERM', afterFile: 'restore-started', env: { FAKE_RESTORE_DEAF: '1' } };
    const result = await runAndSignal(run);
    expect(result.elapsedMs, 'stopped by a TERM sent again within half a second of the stand-in hearing it').toBeLessThan(3_000);
    expectStoppedCleanly(run, result);
  }, 60_000);
});

describe('restore-verification.sh stops on TERM, INT and HUP at any moment (p7/sigterm2 Low-5)', () => {
  const stuckDatabase = { FAKE_GPG_DATABASE: 'stuck', FAKE_PG_RESTORE: 'stuck' };

  it('SIGTERM before the restore (while psql checks the target): 143, nothing left, the work folder removed', async () => {
    const run: Run = { name: 'restore-before', target: 'restore', signal: 'SIGTERM', afterFile: 'psql-started', env: { FAKE_PSQL_SLEEP: '2' } };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);

  it('SIGTERM while the database pipeline is being started (gpg forked, pg_restore not yet): 143, nothing left', async () => {
    const run: Run = { name: 'restore-start', target: 'restore', signal: 'SIGTERM', inject: { call: 'setpgid', when: 1 }, env: stuckDatabase };
    const result = await runAndSignal(run);
    expectInjectedAtJobStart(run.name, result.trace, run.signal, 1);
    expectStoppedCleanly(run, result);
  }, 60_000);

  describe('at the moment the traps are put back after the database pipeline has started', () => {
    let baseline = '';
    beforeAll(async () => {
      const run: Run = { name: 'restore-resume-baseline', target: 'restore', signal: 'SIGTERM', inject: { call: 'setpgid', when: 2 }, traceSigaction: true, env: stuckDatabase };
      const result = await runAndSignal(run);
      expectStoppedCleanly(run, result);
      baseline = result.trace;
    }, 60_000);

    it.each(['SIGTERM', 'SIGHUP'] as const)('%s there goes through the stop: its code, nothing left', async (signal) => {
      const { run, result, when, missed } = await runAimedAtSigaction(baseline, signal, 2,
        at => ({ name: `restore-resume-${signal}`, target: 'restore', signal, inject: { call: 'rt_sigaction', when: at }, env: stuckDatabase }));
      expectInjectedAtSigaction(`${run.name} (missed runs: ${missed.join(', ') || 'none'})`, result.trace, signal, when, 2);
      expectStoppedCleanly(run, result);
    }, 60_000);
  });

  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('%s while the database is restored (gpg blocked writing to a pg_restore that does not read): its code at once, gpg and pg_restore stopped', async (signal) => {
    const run: Run = { name: `restore-during-db-${signal}`, target: 'restore', signal, afterFile: 'gpg-database-started', env: stuckDatabase };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);

  it('SIGTERM while the documents are restored (a gpg that is running, tar waiting for it): 143, gpg and tar stopped', async () => {
    const run: Run = { name: 'restore-during-documents', target: 'restore', signal: 'SIGTERM', afterFile: 'gpg-documents-started', env: { FAKE_GPG_DOCUMENTS: 'busy' } };
    expectStoppedCleanly(run, await runAndSignal(run));
  }, 60_000);
});

describe('a signal during the EXIT cleanup does not cut it short (p7/sigterm3 Low-2, Low-3)', () => {
  // Low-2 (p7-sigterm2-accept evidence/nest/): the real drill runs the real restore-verification.sh (and the real lib), with the
  // stand-ins on PATH and the URL at 127.0.0.1:1. A TERM to the drill while the database is being decrypted stops the restore proof,
  // whose EXIT cleanup then removes its work folder with an rm that takes 1.5 s. Meanwhile the drill's stop sends TERM again every half
  // second to every process of its tree, that rm included: before, the rm died ("start" without "end") and kanei-restore-XXXXXX stayed
  // in TMPDIR. The cleanup now ignores TERM, INT and HUP (`trap ''`, inherited by the rm), so the rm runs to its end.
  it('SIGTERM to the drill while the real restore proof decrypts: both cleanups\' rm run to their end, no work folder is left', async () => {
    const run: Run = {
      name: 'nest-cleanup-rm', target: 'drill', signal: 'SIGTERM', afterFile: 'gpg-database-started', script: nestDrill, pathPrefix: rmBin,
      env: { FAKE_GPG_DATABASE: 'busy', FAKE_RM_SLEEP: '1.5' }
    };
    const result = await runAndSignal(run);
    expect(result.rmLog, `${run.name}: each rm ran from its start to its end (restore proof first, then the drill)`).toEqual(['start restore', 'end restore', 'start drill', 'end drill']);
    expect(result.newWorkFolders.filter(name => /^kanei-restore-/.test(name)), `${run.name}: no kanei-restore-* work folder is left`).toEqual([]);
    expectStoppedCleanly(run, result);
  }, 60_000);

  // Low-3 (p7-sigterm2-accept evidence/drill-cleanup-run.sh): a signal while the drill's cleanup drops the drill database. Before, the
  // trap ran once that dropdb was over, stopped the (empty) tree and exited 143 / 129 inside the cleanup: its `rm -rf -- "$work"` (the
  // restored documents) was skipped and the exit code was no longer the run's. Now the cleanup ignores the signal: the dropdb and the
  // rm run to their end and the code is the one decided before the cleanup (0 here: the stand-in restore proof passed).
  it.each(['SIGTERM', 'SIGHUP', 'SIGINT'] as const)('%s while the cleanup of a drill that passed drops its database: the drop and the rm finish, exit 0, no work folder', async (signal) => {
    const run: Run = {
      name: `cleanup-signal-${signal}`, target: 'drill', signal, afterFile: 'dropdb-cleanup-started', expectCode: 0,
      env: { FAKE_RESTORE_QUICK: 'pass', FAKE_DROPDB_CLEANUP_SLEEP: '2' }
    };
    const result = await runAndSignal(run);
    expect(result.markers.has('dropdb-cleanup-ended'), `${run.name}: the cleanup's dropdb ran to its end`).toBe(true);
    expectStoppedCleanly(run, result);
  }, 60_000);

  it('a TERM during the restore proof and then a HUP during the cleanup\'s dropdb: 143 (the first signal\'s code), the drop and the rm finish', async () => {
    const run: Run = {
      name: 'cleanup-second-signal', target: 'drill', signal: 'SIGTERM', afterFile: 'restore-started',
      second: { afterFile: 'dropdb-cleanup-started', signal: 'SIGHUP' }, env: { FAKE_DROPDB_CLEANUP_SLEEP: '2' }
    };
    const result = await runAndSignal(run);
    expect(result.markers.has('dropdb-cleanup-ended'), `${run.name}: the cleanup's dropdb ran to its end`).toBe(true);
    expectStoppedCleanly(run, result);
  }, 60_000);

  // restore-verification.sh alone: a second signal while its cleanup removes the work folder (an rm that takes 1.5 s).
  it('restore-verification.sh: a TERM, then a HUP while its cleanup\'s rm runs: 143, the rm finishes, no work folder', async () => {
    const run: Run = {
      name: 'restore-cleanup-second-signal', target: 'restore', signal: 'SIGTERM', afterFile: 'gpg-database-started', pathPrefix: rmBin,
      second: { afterFile: 'rm-log', signal: 'SIGHUP' }, env: { FAKE_GPG_DATABASE: 'busy', FAKE_RM_SLEEP: '1.5' }
    };
    const result = await runAndSignal(run);
    expect(result.rmLog, `${run.name}: the rm ran from its start to its end`).toEqual(['start restore', 'end restore']);
    expectStoppedCleanly(run, result);
  }, 60_000);
});

describe('the drill database drop of the cleanup is bounded (p7/sigterm4 Low-4)', () => {
  // p7-sigterm3-accept Y4: the drill's cleanup dropdb without its bound left every test passing. A drill that passed, whose cleanup
  // dropdb takes 30 s (it ignores TERM, as everything the cleanup starts): with BACKUP_DROPDB_TIMEOUT_SECONDS=1 the drill names it
  // on stderr after 1 s, removes its work folder and ends with 0 (without the bound it would wait the 30 s).
  it('a cleanup dropdb that does not end: named after 1 s and left, the work folder removed, exit 0, long before the dropdb ends', async () => {
    const run: Run = {
      name: 'drill-dropdb-bound', target: 'drill', signal: 'SIGTERM', pathPrefix: rmBin,
      env: { FAKE_RESTORE_QUICK: 'pass', FAKE_DROPDB_CLEANUP_SLEEP: '30', BACKUP_DROPDB_TIMEOUT_SECONDS: '1' }
    };
    const began = Date.now();
    const result = await runAndSignal(run);
    const tookMs = Date.now() - began;
    expect(result.hung, `${run.name}: the drill ended by itself (it did not wait for the dropdb)`).toBe(false);
    expect(result.code, `${run.name}: the drill passed`).toBe(0);
    expect(result.markers.has('dropdb-cleanup-started'), `${run.name}: the cleanup's dropdb started`).toBe(true);
    expect(result.markers.has('dropdb-cleanup-ended'), `${run.name}: and had not ended when the drill did`).toBe(false);
    expect(result.stderr).toMatch(/restore drill database cleanup \(dropdb\) still running after 1s \(pid \d+\); it was left running/);
    expect(result.rmLog, `${run.name}: the work folder was removed after it`).toEqual(['start drill', 'end drill']);
    expect(result.newWorkFolders).toEqual([]);
    expect(tookMs, `${run.name}: the whole run, far below the dropdb's 30 s`).toBeLessThan(15_000);
  }, 60_000);
});

describe('another signal during the stop wait keeps the first signal\'s code and adds no stop wait (p7/sigterm4 Low-3)', () => {
  // p7-sigterm3-accept Low-3 (evidence/models/gap-drive.sh: TERM, then HUP 0.5 s later: rc 129, 4.5 s): the second signal's trap ran
  // inside the first one's stop, with a stop wait of its own, and its code ended the run. The stop now records the other signals
  // only. The stand-in restore proof never hears TERM, so the drill's stop waits its whole BACKUP_STOP_WAIT_SECONDS (2 s), names it
  // on stderr once and then runs the cleanup (the drill database dropped, the work folder removed).
  // The stop wait's stderr line comes about 2.1-2.4 s after the first signal with one wait; before, the second signal's own stop wait
  // ended it, at the delay + 2 s (2.67 s for 0.5 s: too near to tell apart on a loaded machine, so the 1.5 s row pins the time: 3.7 s
  // before, against the bound of 3 s = the 2 s wait + 1 s).
  it.each([
    ['SIGTERM', 'SIGHUP', 143, 500], ['SIGHUP', 'SIGTERM', 129, 500], ['SIGTERM', 'SIGINT', 143, 500], ['SIGTERM', 'SIGHUP', 143, 1500]
  ] as const)('%s while the restore proof runs and %s later: exit %s, one stop wait, the cleanup ran (second signal after %s ms)', async (first, second, code, delayMs) => {
    const run: Run = {
      name: `stop-wait-second-${first}-${second}-${delayMs}`, target: 'drill', signal: first, afterFile: 'restore-started',
      second: { delayMs, signal: second }, env: { FAKE_RESTORE_DEAF: 'always', BACKUP_STOP_WAIT_SECONDS: '2' }
    };
    const result = await runAndSignal(run);
    expect(result.hung, `${run.name}: the script ended by itself`).toBe(false);
    expect(result.killedBy, `${run.name}: the script exited through its trap`).toBeNull();
    console.info(`${run.name}: signal to the stop wait's line ${result.stopLineMs} ms, to the end ${result.elapsedMs} ms, load ${loadavg()[0]!.toFixed(2)}`);
    expect(result.code, `${run.name}: the first signal's code`).toBe(code);
    const waits = result.stderr.match(/restore drill process tree \(children and descendants\) still running after 2s/g) ?? [];
    expect(waits, `${run.name}: one stop wait, not one more for the second signal`).toHaveLength(1);
    expect(result.stopLineMs, `${run.name}: the stop wait ended 2 s after the first signal (+1 s), not 2 s after the second`).toBeLessThan(3_000);
    expect(result.elapsedMs, `${run.name}: from the first signal to the end: one stop wait and the cleanup`).toBeLessThan(3_500);
    expect(result.calls.filter(line => line.startsWith('dropdb ')), `${run.name}: the reset and the cleanup's dropdb`).toHaveLength(2);
    expect(result.newWorkFolders, `${run.name}: the work folder was removed`).toEqual([]);
  }, 60_000);
});

describe('a signal at the very entry of the EXIT cleanup still runs the whole cleanup (p7/sigterm4 Low-2)', () => {
  // p7-sigterm3-accept Low-2 (evidence/models/gap3-sweep.sh): when a script ends (`exit`, or the end of the file) and a TERM, INT or
  // HUP comes before the EXIT trap has reached its `trap ''`, bash runs the signal's trap first; its `exit 143` inside the EXIT trap
  // ended the script there and no line of the cleanup ran (the model: TERM at the 11th rt_sigprocmask, rc 143, nothing of the
  // cleanup). The signal traps and the EXIT trap now call one cleanup that runs once (cleanup_once). Here strace injects a TERM at
  // the n-th rt_sigprocmask of the script's own process, for every n around the cleanup's entry (the last rt_sigprocmask calls
  // before the cleanup sets TERM to SIG_IGN, and the first after), in the real drill (a stand-in restore proof that passes: exit 0),
  // the real restore-verification.sh (RESTORED_STORAGE_DIR missing: exit 2) and the real backup-kanei.sh (a preflight TMPDIR that is
  // too long: exit 2). Whatever n, the cleanup must run to its last step.
  type Shape = { target: Target; env: Record<string, string>; code: number; script?: string };
  const shapes: Record<'drill' | 'restore' | 'backup', Shape> = {
    drill: { target: 'drill', env: { FAKE_RESTORE_QUICK: 'pass' }, code: 0 },
    restore: { target: 'restore', env: { RESTORED_STORAGE_DIR: path.join(tmpdir(), `kanei-missing-${process.pid}-restored`) }, code: 2 },
    backup: { target: 'backup', env: {}, code: 2 }
  };
  let sweepBin = '';

  beforeAll(async () => {
    // the logging rm (as rmBin) and a gpgconf that writes down its call (the backup cleanup's last step)
    sweepBin = path.join(dir, 'sweep-bin');
    await mkdir(sweepBin, { recursive: true, mode: 0o700 });
    await cp(path.join(rmBin, 'rm'), path.join(sweepBin, 'rm'));
    await writeExecutable(path.join(sweepBin, 'gpgconf'), ['#!/bin/sh', 'echo "gpgconf $*" >> "$FAKE_DIR/calls"', 'exit 0']);
  });

  /** The number of rt_sigprocmask calls before the cleanup's `trap ''` (the last rt_sigaction setting SIGTERM to SIG_IGN). */
  function masksBeforeIgnore(trace: string): number | null {
    const lines = trace.split('\n');
    let ignoreAt = -1;
    lines.forEach((line, index) => { if (/^\d+\.\d+ rt_sigaction\(SIGTERM, \{sa_handler=SIG_IGN/.test(line)) ignoreAt = index; });
    if (ignoreAt < 0) return null;
    return lines.slice(0, ignoreAt).filter(line => /^\d+\.\d+ rt_sigprocmask\(/.test(line)).length;
  }

  function cleanupRanToTheEnd(name: string, runName: string, shape: Shape, result: Awaited<ReturnType<typeof runAndSignal>>) {
    if (shape.target === 'drill') {
      expect(result.rmLog, `${name}: the drill cleanup's rm ran to its end`).toEqual(['start drill', 'end drill']);
      expect(result.calls.filter(line => line.startsWith('dropdb ')), `${name}: the reset and the cleanup's dropdb`).toHaveLength(2);
    } else if (shape.target === 'restore') {
      expect(result.rmLog, `${name}: the restore cleanup's rm ran to its end`).toEqual(['start restore', 'end restore']);
    } else {
      expect(result.markers.has('alerts'), `${name}: the failure alert was sent`).toBe(true);
      expect(existsSync(path.join(dir, 'runs', runName, 'state', 'last-attempt.json')), `${name}: the failure was recorded`).toBe(true);
      expect(result.calls.filter(line => line.startsWith('gpgconf ')), `${name}: the cleanup's last step (the keyring agent stop) ran`).toHaveLength(1);
    }
    expect(result.newWorkFolders, `${name}: no work folder is left`).toEqual([]);
  }

  it.each(['drill', 'restore', 'backup'] as const)('%s: a TERM at each rt_sigprocmask around the cleanup entry, the cleanup runs to its end every time', async (which) => {
    const shape = shapes[which];
    const make = (name: string, when: number): Run => ({
      name, target: shape.target, signal: 'SIGTERM', inject: { call: 'rt_sigprocmask', when }, pathPrefix: sweepBin, env: shape.env,
      script: shape.script
    });
    // the baseline: an injection that never comes (no run has that many calls), so the trace shows the plain run
    const baselineRun = make(`entry-${which}-baseline`, 65_535);
    const baseline = await runAndSignal(baselineRun);
    expect(baseline.hung, 'the baseline ended').toBe(false);
    expect(baseline.code, 'the baseline ends with its own code').toBe(shape.code);
    cleanupRanToTheEnd(baselineRun.name, baselineRun.name, shape, baseline);
    const ignoreAt = masksBeforeIgnore(baseline.trace);
    expect(ignoreAt, 'the baseline trace shows the cleanup setting TERM to SIG_IGN').not.toBeNull();
    const outcomes: string[] = [];
    for (let when = Math.max(1, ignoreAt! - 6); when <= ignoreAt! + 2; when += 1) {
      const name = `entry-${which}-${when}`;
      const result = await runAndSignal(make(name, when));
      const injected = /--- SIGTERM \{si_signo=SIGTERM, si_code=SI_KERNEL\} ---/.test(result.trace);
      outcomes.push(`when=${when} injected=${injected} code=${result.code} rm=[${result.rmLog.join('|')}] calls=${result.calls.length}`);
      expect(result.hung, `${name}: the script ended by itself (${outcomes.join('; ')})`).toBe(false);
      expect(result.killedBy, `${name}: not killed by the signal`).toBeNull();
      expect([shape.code, 143], `${name}: its own code, or 143 when the TERM came before the cleanup`).toContain(result.code);
      cleanupRanToTheEnd(`${name} (${outcomes.at(-1)})`, name, shape, result);
    }
    console.info(`cleanup entry sweep ${which} (TERM set to SIG_IGN after rt_sigprocmask ${ignoreAt}): ${outcomes.join('; ')}`);
  }, 180_000);
});
