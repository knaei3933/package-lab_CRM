import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/sigterm5: the backup script's own pieces, cut out of scripts/backup-kanei.sh and run under scripts/lib/stop-tree.sh with known
 * stand-ins (no database, no gpg). A harness holds a flock on fd 9 as the backup holds its run lock, and every process this file
 * starts writes its pid to a file of the harness, so the finally blocks stop only those.
 * p7/sigterm6 (p7-sigterm5-accept L-2): the harness holds a flock on fd 8 too (a second lock file), as the backup holds its TMPDIR
 * lock there; lock_holders gives the holders of both, tree_snapshot the processes under the harness's own pid, and fd_report each
 * one's pipes and fds into its TMPDIR (/proc/<pid>/fd).
 */
const execFileAsync = promisify(execFile);
const LIB = process.env.STOP_TREE_LIB ?? path.join(process.cwd(), 'scripts/lib/stop-tree.sh');
const BACKUP = process.env.BACKUP_SCRIPT ?? path.join(process.cwd(), 'scripts/backup-kanei.sh');
let dir = '';
let bin = '';
/**
 * p7/sigterm7 (L-2a): the limit on one run of the 70 KB alert harness, once it stops its own alert. Measured before: the old form
 * waited for the alert's own 20.<pid> s sleep (20.1–21.0 s, 20 runs); the new form ends after the 1 s alert limit and the snapshots
 * (1.42–1.51 s, 20 runs at load 3.2–3.7). 10 s is over 6 times the slowest and 15 s under mutant K-orphan's 25 s sleep.
 */
const RUN_LIMIT_MS = 10_000;

function prelude(): string[] {
  return [
    '#!/bin/bash',
    // a duration no other process on the machine uses (this harness's own pid in the fraction): only its own sleeps are its own
    'dur="20.$$"',
    '. "${STOP_TREE_LIB:?}"',
    'lock="${0%.sh}.lock"',
    'lock8="${0%.sh}.lock8"',
    'pids="${0%.sh}.pids"',
    'all="${0%.sh}.all"',
    ': > "$lock"; : > "$lock8"; : > "$pids"; : > "$all"',
    'export FAKE_PID_FILE=$pids FAKE_SLEEP=$dur PATH="${FAKE_BIN:?}:$PATH"',
    // holders (fd 9's lock file) and holders8 (fd 8's): the pids other than this shell with an fd on that file. Called in this shell
    // itself (not in a command substitution, whose subshell would hold the fds too); find runs with fds 9 and 8 closed and writes to
    // a file read by builtins.
    'lock_holders() { local h p f var; holders=; holders8=; for var in holders holders8; do if [[ $var == holders ]]; then f=$lock; else f=$lock8; fi; find /proc/[0-9]*/fd -maxdepth 1 -lname "$f" > "${0%.sh}.holders" 2>/dev/null 9<&- 8<&-; while IFS= read -r h; do p=${h#/proc/}; p=${p%%/*}; [[ "$p" == "$$" || " ${!var} " == *" $p "* ]] || printf -v "$var" "%s%s " "${!var}" "$p"; done < "${0%.sh}.holders"; done; echo "$holders" >> "$all"; echo "$holders8" >> "$all"; }',
    // tree_snapshot: the pids under this shell (children, their children, …), one a line in <harness>.tree, read from /proc/*/stat
    // by builtins (the 4th field after the command name in parentheses is the parent pid)
    'tree_snapshot() { local f line p rest pp found=" $$ " grew=1; : > "${0%.sh}.tree"; while (( grew )); do grew=0; for f in /proc/[0-9]*/stat; do line=; read -r line 2>/dev/null < "$f" || continue; p=${line%% *}; rest=${line##*) }; rest=${rest#* }; pp=${rest%% *}; if [[ "$found" == *" $pp "* && "$found" != *" $p "* ]]; then found+="$p "; grew=1; echo "$p" >> "${0%.sh}.tree"; fi; done; done; }',
    // fd_report: for each pid of the snapshot still running, "tree: pid=<pid> comm=<name> pipes=[<fd>,…] tmpfds=[<fd>[d],…]" (the fds
    // on a pipe or a socket (node gives a child its stdio as a socket pair), the fds on a path under $TMPDIR, d when that file is
    // deleted); fd numbers and names only, no path is printed
    'fd_report() { local p fd target comm pipes tmpfds; while IFS= read -r p; do [[ -d /proc/$p ]] || continue; comm=; read -r comm 2>/dev/null < "/proc/$p/comm"; find "/proc/$p/fd" -mindepth 1 -maxdepth 1 -printf "%f %l\\n" > "${0%.sh}.fds" 2>/dev/null; sort -n -o "${0%.sh}.fds" "${0%.sh}.fds"; pipes=; tmpfds=; while read -r fd target; do if [[ "$target" == pipe:* || "$target" == socket:* ]]; then pipes+="$fd,"; fi; if [[ "$target" == "$TMPDIR"/* ]]; then if [[ "$target" == *" (deleted)" ]]; then tmpfds+="${fd}d,"; else tmpfds+="$fd,"; fi; fi; done < "${0%.sh}.fds"; echo "tree: pid=$p comm=$comm pipes=[$pipes] tmpfds=[$tmpfds]"; done < "${0%.sh}.tree"; }',
    // p7/sigterm7 (p7-sigterm6-accept L-2a): outside_report looks past the tree, at every /proc/<pid>/fd of the machine (read only; a
    // pid it cannot read is skipped): the fds on this harness's own stdin, stdout or stderr (a socket or pipe of node; this shell and
    // its parent node are left out) and on a path under this run's own $TMPDIR. One line a pid, "outside: pid=<pid> comm=<name>
    // fds=[<fd>:<stdin|stdout|stderr|tmp|tmpd>,…]" (tmpd: that file is deleted); fd numbers and names only, no path is printed. A
    // process cut off from its parent (a double fork) is not in the tree but still shows here.
    'outside_report() { local t0 t1 t2 dirp fd target p kind comm last= fds=; t0=$(readlink "/proc/$$/fd/0"); t1=$(readlink "/proc/$$/fd/1"); t2=$(readlink "/proc/$$/fd/2"); find /proc/[0-9]*/fd -mindepth 1 -maxdepth 1 -printf "%h %f %l\\n" > "${0%.sh}.allfds" 2>/dev/null < /dev/null 9<&- 8<&-; : > "${0%.sh}.outside"; while read -r dirp fd target; do p=${dirp#/proc/}; p=${p%%/*}; [[ "$p" == "$$" || "$p" == "$PPID" ]] && continue; kind=; if [[ "$target" == socket:* || "$target" == pipe:* ]]; then if [[ "$target" == "$t1" ]]; then kind=stdout; elif [[ "$target" == "$t2" ]]; then kind=stderr; elif [[ "$target" == "$t0" ]]; then kind=stdin; fi; elif [[ "$target" == "$TMPDIR"/* ]]; then if [[ "$target" == *" (deleted)" ]]; then kind=tmpd; else kind=tmp; fi; fi; [[ -n "$kind" ]] && echo "$p $fd $kind" >> "${0%.sh}.outside"; done < "${0%.sh}.allfds"; sort -n -k1,1 -k2,2 -o "${0%.sh}.outside" "${0%.sh}.outside"; while read -r p fd kind; do if [[ -n "$last" && "$p" != "$last" ]]; then comm=; read -r comm 2>/dev/null < "/proc/$last/comm"; echo "outside: pid=$last comm=$comm fds=[$fds]"; fds=; fi; last=$p; fds+="$fd:$kind,"; done < "${0%.sh}.outside"; if [[ -n "$last" ]]; then comm=; read -r comm 2>/dev/null < "/proc/$last/comm"; echo "outside: pid=$last comm=$comm fds=[$fds]"; fi; }',
    // stop_own_alert: KILL the alert stand-in (the first pid in $pids) once the snapshots are taken, only while it is this harness's
    // own `sleep $dur` (its pid in the fraction), and wait up to 2 s until it is gone or a zombie: the harness's stdout then closes
    // at once, so run() takes the alert limit and the snapshots only, and a process left holding the stdout shows as time.
    'stop_own_alert() { local p i line state; local -a args; p=$(head -n 1 "$pids"); [[ "$p" =~ ^[0-9]+$ ]] || { echo "alert stop: no pid"; return 0; }; mapfile -d "" -t args 2>/dev/null < "/proc/$p/cmdline"; if [[ "${args[0]:-}" != sleep || "${args[1]:-}" != "$dur" ]]; then echo "alert stop: not running"; return 0; fi; kill -KILL "$p" 2>/dev/null; for i in $(seq 1 40); do line=; read -r line 2>/dev/null < "/proc/$p/stat" || break; state=${line##*) }; state=${state%% *}; [[ "$state" == Z ]] && break; sleep 0.05; done; line=; read -r line 2>/dev/null < "/proc/$p/stat"; state=${line##*) }; state=${state%% *}; if [[ -z "$line" || "$state" == Z ]]; then echo "alert stop: ended"; else echo "alert stop: RUNNING"; fi; }',
    'exec 9<"$lock"',
    'exec 8<"$lock8"',
    'flock -n 9 && echo "lock: taken"',
    'flock -n 8 && echo "lock8: taken"'
  ];
}

async function harness(name: string, lines: string[]): Promise<string> {
  const file = path.join(dir, `${name}.sh`);
  await writeFile(file, [...prelude(), ...lines, 'true', ''].join('\n'), { mode: 0o700 });
  return file;
}

async function run(file: string, extra: Record<string, string> = {}) {
  const { stdout } = await execFileAsync('bash', [file], {
    env: { ...process.env, STOP_TREE_LIB: LIB, BACKUP_SCRIPT: BACKUP, FAKE_BIN: bin, ...extra }, timeout: 60_000
  });
  // the harness prints pids, counts and times only
  console.info(`${path.basename(file)}:\n${stdout}`);
  return stdout;
}

/** KILL what a harness left (its stand-ins ignore TERM), by the pids it wrote down, only while each is its sleep or its own shell. */
async function killLeft(file: string) {
  const left = new Set<string>();
  for (const list of [`${file.replace(/\.sh$/, '')}.pids`, `${file.replace(/\.sh$/, '')}.all`]) {
    if (existsSync(list)) for (const pid of (await readFile(list, 'utf8')).split(/\s+/).filter(entry => /^\d+$/.test(entry))) left.add(pid);
  }
  for (const pid of left) {
    let commandLine = '';
    try { commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
    if (commandLine.startsWith('sleep\0') || commandLine.includes(file)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } }
  }
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-sg5-'));
  bin = path.join(dir, 'bin');
  await mkdir(bin, { recursive: true, mode: 0o700 });
  // the stand-in node of the snapshot holder: writes its pid, then sleeps without reading its stdin (one stuck in a query or a
  // connect); FAKE_NODE_DEAF=1: it ignores TERM too (the sleep inherits that)
  await writeFile(path.join(bin, 'node'), [
    '#!/bin/sh',
    'echo $$ >> "$FAKE_PID_FILE"',
    'if [ "${FAKE_NODE_DEAF:-}" = 1 ]; then trap "" TERM; fi',
    'exec sleep "$FAKE_SLEEP"',
    ''
  ].join('\n'), { mode: 0o700 });
});

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('the snapshot holder of the coproc is node itself (p7/sigterm5 item 1)', () => {
  // p7-sigterm4-accept out-of-scope 1 (evidence/m1-coproc-snapshot-fd.txt, snapshot-close-wrapper-realorder.txt): bash 5.1 ran
  // `coproc SNAPSHOT { env … node … 9>&- 8>&-; }` as a shell of the script that forked node and waited: SNAPSHOT_PID was that shell,
  // which held the run lock fd 9; close_snapshot's TERM reached only it, node was left running, and the "still running 5s after
  // TERM" line was never written. Here the very coproc block and close_snapshot of backup-kanei.sh (cut out of the script) run with
  // a stand-in node that does not end when its stdin closes, and a 1 s limit.
  const lines = (deaf: boolean) => [
    'eval "$(awk \'/^close_snapshot\\(\\) \\{/,/^\\}/\' "${BACKUP_SCRIPT:?}")"',
    'block=$(awk \'/^coproc SNAPSHOT \\{/,/^\\}/\' "$BACKUP_SCRIPT")',
    'declare -F close_snapshot >/dev/null && echo "function: close_snapshot"',
    '[[ "$block" == *node* ]] && echo "coproc block: found"',
    'connection_host=127.0.0.1 connection_port=1 connection_database=probe connection_user=probe connection_password=probe',
    'snapshot_js="" expected_rows_file=/nonexistent snapshot_close_timeout_seconds=1',
    deaf ? 'export FAKE_NODE_DEAF=1' : 'unset FAKE_NODE_DEAF',
    'set -m',
    'eval "$block"',
    'set +m',
    'snapshot_pid=$SNAPSHOT_PID snapshot_in=${SNAPSHOT[1]}',
    'echo "$snapshot_pid" >> "$all"',
    'remember_job_group "$snapshot_pid"',
    'for i in $(seq 1 50); do [[ -s "$pids" ]] && break; sleep 0.1; done',
    'node_pid=$(head -n 1 "$pids")',
    'echo "node pid: $node_pid"',
    'echo "snapshot pid: $snapshot_pid"',
    'lock_holders',
    'echo "holders while open: [${holders}]"',
    'begin=$(date +%s%N)',
    'close_snapshot 2> "${0%.sh}.err"',
    'echo "close ms=$(( ($(date +%s%N) - begin) / 1000000 ))"',
    'named=$(grep -o "still running 5s after TERM (pid [0-9]*)" "${0%.sh}.err" | grep -o "(pid [0-9]*)" | tr -dc "0-9")',
    'echo "named: [$named]"',
    'kill -0 "$node_pid" 2>/dev/null && echo "node: RUNNING" || echo "node: ended"',
    'echo "snapshot_pid after: [${snapshot_pid}] groups: ${#stop_groups[@]}"',
    '# the script ends: its own lock fd is closed',
    'exec 9<&-',
    'sleep 0.2',
    'lock_holders',
    'echo "holders after: [${holders}]"',
    'flock -n "$lock" true && echo "lock after: free" || echo "lock after: HELD"'
  ];

  it('a holder that ends at TERM: SNAPSHOT_PID is the holder, the TERM after the 1 s limit ends it, no process holds the lock', async () => {
    const file = await harness('snapshot-term', lines(false));
    try {
      const stdout = await run(file);
      expect(stdout).toContain('lock: taken');
      expect(stdout).toContain('function: close_snapshot');
      expect(stdout).toContain('coproc block: found');
      const nodePid = /^node pid: (\d+)$/m.exec(stdout)?.[1];
      expect(nodePid, 'the stand-in node started').toMatch(/^\d+$/);
      expect(/^snapshot pid: (\d+)$/m.exec(stdout)?.[1], 'SNAPSHOT_PID is the node process itself, not a shell around it').toBe(nodePid);
      expect(stdout, 'no process of the coproc holds the run lock while the holder runs').toContain('holders while open: []');
      const ms = Number(/close ms=(\d+)/.exec(stdout)?.[1]);
      expect(ms, 'the 1 s limit, then the TERM').toBeGreaterThanOrEqual(900);
      expect(ms, 'the TERM ends the holder at once').toBeLessThan(3_500);
      expect(stdout, 'the TERM reached node: it has ended').toContain('node: ended');
      expect(stdout, 'nothing was named as left running').toContain('named: []');
      expect(stdout).toContain('snapshot_pid after: [] groups: 0');
      expect(stdout).toContain('holders after: []');
      expect(stdout).toContain('lock after: free');
    } finally {
      await killLeft(file);
    }
  }, 60_000);

  it('a holder that ignores TERM: the line "still running 5s after TERM" names the node pid, and the left node holds no lock', async () => {
    const file = await harness('snapshot-deaf', lines(true));
    try {
      const stdout = await run(file);
      const nodePid = /^node pid: (\d+)$/m.exec(stdout)?.[1];
      expect(nodePid, 'the stand-in node started').toMatch(/^\d+$/);
      expect(/^snapshot pid: (\d+)$/m.exec(stdout)?.[1], 'SNAPSHOT_PID is the node process itself').toBe(nodePid);
      const ms = Number(/close ms=(\d+)/.exec(stdout)?.[1]);
      expect(ms, '1 s, the TERM, then 5 s more').toBeGreaterThanOrEqual(5_500);
      expect(ms).toBeLessThan(9_000);
      expect(/^named: \[(\d*)\]$/m.exec(stdout)?.[1], 'the stderr line names the node that was left').toBe(nodePid);
      expect(stdout, 'the deaf node is still running (left, not killed)').toContain('node: RUNNING');
      expect(stdout, 'the left node holds no fd on the run lock').toContain('holders after: []');
      expect(stdout).toContain('lock after: free');
    } finally {
      await killLeft(file);
    }
  }, 60_000);
});

describe('a long alert text given to an alert command that reads nothing holds no run lock (p7/sigterm5 item 3, accept Low-1)', () => {
  // p7-sigterm4-accept Low-1 (evidence/m1-long-hang.txt, m1-herestring-sizes.txt): run_alert_command gives the subject and body
  // by a here-string, which bash 5.1 writes to a pipe (up to 64 KB) or a deleted temporary file (from 64 KB on): no process of its
  // own. A process substitution (`< <(printf …)`, mutant K-procsub) is a forked subshell that keeps the copy of the lock fd; with a
  // short text it ends at once, but a text longer than a pipe holds, given to a command that does not read it, keeps it writing,
  // and the run lock held, after the script has ended. Here: a 70 KB body, an alert command that sleeps without reading its stdin,
  // the 1 s limit, the lock fd closed as the script does when it exits.
  // p7/sigterm6 (p7-sigterm5-accept L-2): the test looked at fd 9's holders only. Now the harness holds fd 8 too (the TMPDIR lock's
  // place), the run has a TMPDIR of its own, and once the script has closed both fds it looks at (a) the holders of both lock files,
  // (b) the files in that TMPDIR (bash writes a here-string longer than a pipe holds to a temporary file there, deleted at once) and
  // (c) every process under the harness's own pid: its pipes and its fds into the TMPDIR (/proc/<pid>/fd). Two call forms: run_bounded
  // with the fds closed on the call (as before), and send_alert itself (cut out of the script too), as the script calls it.
  it.each([
    { form: 'run_bounded', call: 'run_bounded 1 "probe alert" run_alert_command "subject" "$body" 9>&- 8>&- 2>> "${0%.sh}.err"', rc: '124' },
    { form: 'send_alert', call: 'alert_timeout_seconds=1; send_alert "subject" "$body" 2>> "${0%.sh}.err"', rc: '0' }
  ])('70 KB body by $form, the alert left past its limit: the pid named is the alert command; no fd 9, fd 8, TMPDIR file or pipe is left', async ({ form, call, rc }) => {
    const tmp = path.join(dir, `tmp-${form}`);
    await mkdir(tmp, { mode: 0o700 });
    const file = await harness(`alert-long-${form}`, [
      'eval "$(awk \'/^run_alert_command\\(\\) \\{/,/^\\}/\' "${BACKUP_SCRIPT:?}")"',
      'eval "$(awk \'/^send_alert\\(\\) \\{/,/^\\}/\' "$BACKUP_SCRIPT")"',
      'declare -F run_alert_command >/dev/null && echo "function: run_alert_command"',
      'declare -F send_alert >/dev/null && echo "function: send_alert"',
      'BACKUP_ALERT_CMD=\'echo $$ >> "$FAKE_PID_FILE"; exec sleep "$FAKE_SLEEP"\'',
      'body=$(head -c 71680 /dev/zero | tr "\\0" x)',
      'echo "body bytes: ${#body}"',
      '# the EXIT cleanup\'s form: signals ignored, the step bounded, the lock fds closed on the call',
      'trap \'\' TERM INT HUP',
      call,
      'echo "alert rc=$?"',
      'named=$(grep -o "(pid [0-9]*)" "${0%.sh}.err" | tr -dc "0-9")',
      'echo "named: [$named]"',
      'echo "alert pid: [$(head -n 1 "$pids")]"',
      'echo "failed lines: $(grep -c "backup alert command failed" "${0%.sh}.err")"',
      '# the script ends: its own lock fds are closed',
      'exec 9<&- 8<&-',
      'sleep 0.3',
      'tree_snapshot',
      'lock_holders',
      'echo "holders after: [${holders}]"',
      'echo "holders8 after: [${holders8}]"',
      'fd_report',
      'outside_report',
      'echo "tmp files: [$(ls -A "$TMPDIR" | tr "\\n" " ")]"',
      'flock -n "$lock" true && echo "lock after: free" || echo "lock after: HELD"',
      'flock -n "$lock8" true && echo "lock8 after: free" || echo "lock8 after: HELD"',
      'stop_own_alert'
    ]);
    try {
      const began = Date.now();
      const stdout = await run(file, { TMPDIR: tmp });
      const elapsed = Date.now() - began;
      // p7/sigterm7 (p7-sigterm6-accept L-2a): (d) every process of the machine with an fd on the harness's stdin/stdout/stderr or
      // on a file of this run's TMPDIR, the tree or not: only the alert command (its stdin the deleted here-string file, its stdout
      // the harness's); and (e) the run ends within RUN_LIMIT_MS once the harness has stopped its alert: a process cut off from the
      // tree that keeps the stdout open keeps execFile waiting. Both are soft, so a failure names both.
      const outside = [...stdout.matchAll(/^outside: pid=(\d+) comm=(\S*) fds=\[([^\]]*)\]$/gm)]
        .map(match => ({ pid: match[1], comm: match[2], fds: match[3] }));
      const alertPidSeen = /^alert pid: \[(\d*)\]$/m.exec(stdout)?.[1];
      expect.soft(outside, `processes holding the harness's stdio or a TMPDIR file: ${outside.map(entry => `pid=${entry.pid} comm=${entry.comm} fds=[${entry.fds}]`).join('; ')}`)
        .toEqual([{ pid: alertPidSeen, comm: 'sleep', fds: '0:tmpd,1:stdout,' }]);
      expect.soft(elapsed, `the run took ${elapsed} ms (limit ${RUN_LIMIT_MS} ms): something kept the harness's stdout open after it ended`).toBeLessThan(RUN_LIMIT_MS);
      expect(stdout, 'the harness stopped its own alert stand-in').toContain('alert stop: ended');
      expect(stdout).toContain('lock: taken');
      expect(stdout, 'the harness holds fd 8 too').toContain('lock8: taken');
      expect(stdout).toContain('function: run_alert_command');
      expect(stdout).toContain('function: send_alert');
      expect(stdout).toContain('body bytes: 71680');
      expect(stdout, 'the alert command is left past its 1 s limit').toContain(`alert rc=${rc}\n`);
      expect(stdout, 'send_alert says the alert failed; run_bounded alone does not').toContain(`failed lines: ${form === 'send_alert' ? 1 : 0}\n`);
      const alertPid = /^alert pid: \[(\d*)\]$/m.exec(stdout)?.[1];
      expect(alertPid, 'the alert command started').toMatch(/^\d+$/);
      expect(/^named: \[(\d*)\]$/m.exec(stdout)?.[1], 'the pid named on stderr is the alert command itself').toBe(alertPid);
      // (a) neither lock file has a holder once the script has closed its own fds
      expect(stdout, 'no process holds the run lock (fd 9)').toContain('holders after: []');
      expect(stdout, 'no process holds the TMPDIR lock (fd 8)').toContain('holders8 after: []');
      expect(stdout).toContain('lock after: free');
      expect(stdout).toContain('lock8 after: free');
      // (b) no file is left in the TMPDIR while the alert still runs
      expect(stdout, 'no here-string temporary file is left in the TMPDIR').toContain('tmp files: []');
      // (c) under the harness's pid only the alert command is left: its one pipe is fd 1 (the harness's stdout, a socket pair from node, as the script's
      // stdout), its stdin the deleted here-string file; no other process holds a pipe or a file of the TMPDIR
      const tree = [...stdout.matchAll(/^tree: pid=(\d+) comm=(\S*) pipes=\[([^\]]*)\] tmpfds=\[([^\]]*)\]$/gm)]
        .map(match => ({ pid: match[1], comm: match[2], pipes: match[3], tmpfds: match[4] }));
      expect(tree).toEqual([{ pid: alertPid, comm: 'sleep', pipes: '1,', tmpfds: '0d,' }]);
    } finally {
      await killLeft(file);
    }
    expect(await readdir(tmp), 'after the run, the TMPDIR is empty').toEqual([]);
  }, 60_000);

  it('run_alert_command execs the alert command with the text as a here-string, the lock fds closed (its form is fixed)', async () => {
    const script = await readFile(BACKUP, 'utf8');
    const body = /^run_alert_command\(\) \{\n([\s\S]*?)\n\}$/m.exec(script)?.[1] ?? '';
    const lines = body.split('\n').map(line => line.trim()).filter(line => line && !line.startsWith('#'));
    expect(lines, 'the guard, then one exec').toHaveLength(2);
    expect(lines[1]).toBe('exec bash -c -- "$BACKUP_ALERT_CMD" 9>&- 8>&- <<< "$1"$\'\\n\'"$2"');
    expect(lines[1], 'no process substitution and no pipe feeds the alert command').not.toMatch(/<\(|\|/);
  });
});

describe('what the runbook says of the second settings and of a left alert is what the scripts do (p7/sigterm5 item 8)', () => {
  // p7-sigterm4-accept out-of-scope 3 and 4: the runbook said "whole seconds 1-3600, leading zeros read as decimal" but not that
  // only 1 to 4 digits are read (00000001 is refused), nor that an alert command left running keeps the script's stdout and stderr.
  it.each([
    ['0045', '45', false], ['0001', '1', false], ['3600', '3600', false], ['00045', '60', true], ['00000001', '60', true], ['03600', '60', true]
  ] as const)('limit_seconds %j gives %s (warns: %s): 1 to 4 digits, leading zeros counted', async (raw, expected, warns) => {
    const file = await harness(`digits-${raw}`, [
      'value=$(limit_seconds PROBE_LIMIT 60 2> "${0%.sh}.err")',
      'echo "value=$value"',
      'echo "warned=$(grep -c "must be whole seconds" "${0%.sh}.err")"'
    ]);
    const stdout = await run(file, { PROBE_LIMIT: raw });
    expect(stdout).toContain(`value=${expected}\n`);
    expect(stdout).toContain(`warned=${warns ? 1 : 0}\n`);
  });

  it('§11 states the 1-4 digit rule, the TimeoutStopSec sums, and that a left alert keeps the output (pipe readers wait)', async () => {
    const runbook = await readFile(path.join(process.cwd(), 'ops/BACKUP_RESTORE_OPERATIONS.md'), 'utf8');
    const section = runbook.slice(runbook.indexOf('## 11.'), runbook.indexOf('\n## ', runbook.indexOf('## 11.') + 1));
    expect(section).toContain('数字だけの 1〜4 けた（前の 0 もけたに数える）で、値が 1〜3600');
    expect(section).toContain('`00045`・`00000001` のような 5 けた以上は、値が 3600 以下でも使われず、既定にもどる');
    expect(section).toContain('既定で 10＋30＋5＋60＋30＋10＋35＝180 秒');
    expect(section).toContain('既定で 10＋60＋50＝120 秒');
    expect(section).toContain('`backup-kanei.sh 2>&1 | logger`');
    expect(section).toContain('受け手は、スクリプトが終わっても、残った通知が終わるまで EOF を待つ');
    // the units hold the sums the runbook names
    for (const [unit, seconds] of [['kanei-backup.service', '180s'], ['kanei-restore-drill.service', '120s']] as const) {
      expect(await readFile(path.join(process.cwd(), 'ops/systemd', unit), 'utf8')).toMatch(new RegExp(`^TimeoutStopSec=${seconds}$`, 'm'));
    }
  });
});
