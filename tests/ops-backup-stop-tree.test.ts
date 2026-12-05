import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/queue: the process list the backup script stops on SIGTERM/SIGINT (`stop_pids`) must hold the real processes of the tree and
 * nothing else; a listed process is signalled only while it is still the same process (pid AND start time); a leftover that is
 * still running is recognised the same way; and when /proc cannot be read the script's own background jobs still get TERM.
 * p7/sigterm3 Low-1: backup-kanei.sh has no copy of these functions any more; it sources scripts/lib/stop-tree.sh (as
 * run-restore-drill.sh and restore-verification.sh do), so the harnesses source that very file (STOP_TREE_LIB may name another
 * copy of it) and run its functions with known children. The start time the harnesses compare with is read here, from /proc, NOT
 * with the lib's own functions (so a wrong field in those functions cannot agree with itself).
 */
const execFileAsync = promisify(execFile);
let dir = '';
const LIB = process.env.STOP_TREE_LIB ?? path.join(process.cwd(), 'scripts/lib/stop-tree.sh');

function prelude(): string[] {
  return [
    '#!/bin/bash',
    // a duration no other process on the machine uses (this harness's own pid in the fraction): only its own sleeps are counted
    'dur="20.$$"',
    '. "${STOP_TREE_LIB:?}"',
    // the 20th field after the "(comm) " part of /proc/<pid>/stat (the start time), read independently of the script
    'real_start() { awk \'{ n = split($0, parts, ") "); split(parts[n], f, " "); print f[20] }\' "/proc/$1/stat"; }',
    // true when the pid is gone or has ended (a zombie counts as ended), checked for up to 2 seconds
    'gone_within_2s() { local i state; for i in $(seq 1 20); do state=$(ps -o stat= -p "$1" 2>/dev/null); [[ -z "$state" || "$state" == Z* ]] && return 0; sleep 0.1; done; return 1; }'
  ];
}

async function harness(name: string, lines: string[]): Promise<string> {
  const file = path.join(dir, `${name}.sh`);
  await writeFile(file, [...prelude(), ...lines].join('\n'), { mode: 0o700 });
  return file;
}

async function run(file: string, extra: Record<string, string> = {}) {
  const { stdout } = await execFileAsync('bash', [file], { env: { ...process.env, STOP_TREE_LIB: LIB, ...extra }, timeout: 30_000 });
  return stdout;
}

let treeHarness = '';
let guardHarness = '';
let runningHarness = '';
let jobsHarness = '';
let groupsHarness = '';
let zombieHarness = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-stop-tree-'));
  treeHarness = await harness('tree', [
    // The children write nothing (an orphan holding stdout open would keep the test waiting for its end).
    'sleep $dur >/dev/null 2>&1 & first=$!',
    '( sleep $dur >/dev/null 2>&1 & wait ) >/dev/null 2>&1 & second=$!',
    'sleep 0.4',
    'stop_pids=()',
    'collect_descendants "$$"',
    'echo "first=$first second=$second"',
    'for entry in "${stop_pids[@]}"; do pid=${entry%%:*}; if kill -0 "$pid" 2>/dev/null; then echo "alive $pid"; else echo "gone $pid"; fi; done',
    'for entry in "${stop_pids[@]}"; do kill "${entry%%:*}" 2>/dev/null || true; done',
    'kill "$first" "$second" 2>/dev/null || true',
    'wait 2>/dev/null || true',
    'true'
  ]);
  guardHarness = await harness('guard', [
    'sleep $dur >/dev/null 2>&1 & victim=$!',
    'sleep 0.3',
    'start=$(real_start "$victim")',
    '# an entry whose start time is not the process that now holds the pid (a reused pid): must be left alone',
    'signal_listed_process "$victim:$((start + 1))"',
    'sleep 0.3',
    'if kill -0 "$victim" 2>/dev/null; then echo "reused-pid: left alone"; else echo "reused-pid: KILLED"; fi',
    '# the entry as it was listed (the real start time): signalled, and it must stop within 2 s (not merely at the end of its sleep)',
    'signal_listed_process "$victim:$start"',
    'if gone_within_2s "$victim"; then echo "listed: stopped"; else echo "listed: still running"; fi',
    'kill "$victim" 2>/dev/null || true',
    'wait 2>/dev/null || true',
    'true'
  ]);
  runningHarness = await harness('running', [
    'sleep $dur >/dev/null 2>&1 & victim=$!',
    'sleep 0.3',
    'start=$(real_start "$victim")',
    'pid_is_running "$victim:$start" && echo "same process: running" || echo "same process: NOT running"',
    '# the pid now belongs to another process (another start time): that is not the listed process',
    'pid_is_running "$victim:$((start + 1))" && echo "reused pid: running" || echo "reused pid: not running"',
    'kill "$victim" 2>/dev/null; wait "$victim" 2>/dev/null',
    'pid_is_running "$victim:$start" && echo "ended: running" || echo "ended: not running"',
    'true'
  ]);
  jobsHarness = await harness('jobs', [
    '# /proc cannot be read: nothing is found by the tree walk',
    'proc_fields() { return 1; }',
    'sleep $dur >/dev/null 2>&1 & job=$!',
    'sleep 0.3',
    'BACKUP_STOP_WAIT_SECONDS=0 stop_tree',
    'if gone_within_2s "$job"; then echo "job: stopped"; else echo "job: still running"; fi',
    'kill "$job" 2>/dev/null || true',
    'wait 2>/dev/null || true',
    'true'
  ]);
  groupsHarness = await harness('groups', [
    '# /proc cannot be read, and the jobs are started the way the script starts them: with job control on, in their own groups',
    'proc_fields() { return 1; }',
    'set -m',
    '# a coproc whose child is a grandchild, and a pipeline of two',
    'coproc HOLDER { sleep $dur >/dev/null 2>&1; }',
    'sleep $dur >/dev/null 2>&1 | sleep $dur >/dev/null 2>&1 &',
    'set +m',
    'sleep 0.5',
    'before=$(ps -eo args | grep -c "^sleep $dur" || true)',
    'echo "own sleeps before: $before"',
    'BACKUP_STOP_WAIT_SECONDS=0 stop_tree',
    'for i in $(seq 1 20); do n=$(ps -eo pid,pgid,args | awk -v d="$dur" \'$3=="sleep" && $4==d {c++} END {print c+0}\'); [[ "$n" == "0" ]] && break; sleep 0.1; done',
    'echo "own sleeps left: $n"',
    '# this shell and a process of ours outside the jobs are still here',
    'echo "shell: alive"',
    'kill -0 "${BYSTANDER:?}" 2>/dev/null && echo "bystander: alive" || echo "bystander: KILLED"',
    'true'
  ]);
  zombieHarness = await harness('zombie', [
    '# a process that has ended but whose parent has not collected it (a zombie)',
    'dir=$(mktemp -d)',
    '( sleep 0.3 & echo $! > "$dir/pid"; exec sleep 5 ) >/dev/null 2>&1 &',
    'sleep 0.2',
    'z=$(cat "$dir/pid")',
    'start=$(real_start "$z")',
    'sleep 0.7',
    'echo "state: $(ps -o stat= -p "$z" | tr -d " ")"',
    'pid_is_running "$z:$start" && echo "zombie: running" || echo "zombie: not running"',
    'kill $! 2>/dev/null; wait 2>/dev/null; rm -rf "$dir"',
    'true'
  ]);
}, 30_000);

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

describe('backup stop: the process list holds the real tree and no helper process of its own', () => {
  it('lists exactly the children and the grandchild, all of them still running', async () => {
    const stdout = await run(treeHarness);
    const ids = /first=(\d+) second=(\d+)/.exec(stdout)!;
    const listed = [...stdout.matchAll(/^(alive|gone) (\d+)$/gm)].map(match => ({ state: match[1]!, pid: match[2]! }));
    expect(listed.map(entry => entry.state)).toEqual(['alive', 'alive', 'alive']); // none is a helper that has already gone
    const pids = listed.map(entry => entry.pid);
    expect(pids).toContain(ids[1]);
    expect(pids).toContain(ids[2]);
    expect(new Set(pids).size).toBe(3);
  });

  it('signals the process that was listed (it stops within 2 s), and leaves alone a pid that has since been taken by another process', async () => {
    const stdout = await run(guardHarness);
    expect(stdout).toContain('reused-pid: left alone');
    expect(stdout).toContain('listed: stopped');
  });
});

describe('backup stop: waiting for the leftovers', () => {
  it('counts a leftover as running only while it is the same process, and not once it has ended', async () => {
    const stdout = await run(runningHarness);
    expect(stdout).toContain('same process: running');
    expect(stdout).toContain('reused pid: not running');
    expect(stdout).toContain('ended: not running');
  });

  it('with /proc unreadable, a coproc\'s child and every member of a pipeline are stopped too, and nothing outside the jobs is', async () => {
    // sleeps that are not the harness's own: they must neither be signalled nor be counted (a plain 20 and a 25)
    const bystander = spawn('sleep', ['25'], { stdio: 'ignore' });
    const plainTwenty = spawn('sleep', ['20'], { stdio: 'ignore' });
    try {
      const stdout = await run(groupsHarness, { BYSTANDER: String(bystander.pid) });
      expect(stdout).toContain('own sleeps left: 0');
      expect(stdout).toContain('shell: alive');
      expect(stdout).toContain('bystander: alive');
      // a plain `sleep 20` of someone else was neither counted as the harness's nor stopped: still running (no exit code) and not ended by any signal
      expect(plainTwenty.exitCode).toBeNull();
      expect(plainTwenty.signalCode).toBeNull();
    } finally {
      bystander.kill();
      plainTwenty.kill();
    }
  });

  it('a zombie (ended, not yet collected by its parent) does not count as running', async () => {
    const stdout = await run(zombieHarness);
    expect(stdout).toContain('state: Z');
    expect(stdout).toContain('zombie: not running');
  });

  it('with /proc unreadable, the script\'s own background jobs still get TERM', async () => {
    expect(await run(jobsHarness)).toContain('job: stopped');
  });
});

describe('a remembered job group is the job\'s only while it is the same group (p7/sigterm3 Low-4)', () => {
  // p7-sigterm2-accept Low-4 (evidence/group-reuse.sh): the number of a remembered group was enough to take its processes for the
  // job's. Here the remembered group's number is that of an unrelated group outside the tree (a `setsid sleep` started by this test,
  // leading a group of its own), and its remembered leader has another start time than that process: the number was freed and taken
  // again. Even inside the 2 s grace (an anchor seen just now), that process is neither listed nor signalled.
  it('a group number now led by an unrelated process (another start time) is not listed and gets no signal', async () => {
    const bystanderFile = path.join(dir, 'reuse-bystander.pid');
    const bystander = spawn('setsid', ['sleep', `25.${process.pid}3`], { stdio: 'ignore' });
    await writeFile(bystanderFile, String(bystander.pid));
    try {
      const file = await harness('group-reuse', [
        'b=${BYSTANDER:?}',
        'for i in $(seq 1 30); do [[ "$(cut -d" " -f5 "/proc/$b/stat" 2>/dev/null)" == "$b" ]] && break; sleep 0.1; done',
        'echo "bystander leads its group: $([[ "$(cut -d" " -f5 "/proc/$b/stat")" == "$b" ]] && echo yes || echo no)"',
        'sleep $dur >/dev/null 2>&1 & own=$!',
        'sleep 0.3',
        'start=$(real_start "$b")',
        'up=$(cut -d" " -f1 /proc/uptime)',
        '# the remembered group: its leader had the pid that is now the bystander\'s, with an earlier start time; seen just now',
        'stop_groups=("$b")',
        'stop_group_anchors[$b]="$b:$((start - 1))"',
        'stop_group_leader[$b]=$((start - 1))',
        'stop_group_seen[$b]=${up/./}',
        'stop_pids=()',
        'collect_descendants "$$"',
        'for entry in "${stop_pids[@]}"; do [[ "${entry%%:*}" == "$b" ]] && echo "bystander: LISTED"; done',
        'BACKUP_STOP_WAIT_SECONDS=1 stop_tree 2>/dev/null',
        'if gone_within_2s "$own"; then echo "own child: stopped"; else echo "own child: still running"; fi',
        'kill -0 "$b" 2>/dev/null && echo "bystander: alive" || echo "bystander: SIGNALLED"',
        'kill "$own" 2>/dev/null; wait 2>/dev/null',
        'true'
      ]);
      const stdout = await run(file, { BYSTANDER: String(bystander.pid) });
      expect(stdout).toContain('bystander leads its group: yes');
      expect(stdout).not.toContain('bystander: LISTED');
      expect(stdout).toContain('own child: stopped');
      expect(stdout).toContain('bystander: alive');
      expect(bystander.exitCode).toBeNull();
      expect(bystander.signalCode).toBeNull();
    } finally {
      // the bystander is stopped by the pid written to its file
      try { process.kill(Number(await readFile(bystanderFile, 'utf8')), 'SIGTERM'); } catch { /* gone */ }
    }
  });

  // p8/lows-signals: the bystander above is a `setsid` process, in another session, so since p7/sigterm4 Low-4 the session check
  // alone keeps it out, and the start-time checks of a remembered group (anchor_in_group, group_has_new_leader) were no longer
  // pinned: dropping the start-time compare of anchor_in_group passed every test. Here the group number is reused in the SAME
  // session (a `set -m` job of a subshell of this harness that has ended, so its sleep leads a group of its own, outside the tree,
  // in the harness's session, as another job of the same terminal or the same run would). Only the start times tell it apart.
  it('a group number now led by an unrelated process of the same session (another start time) is not listed and gets no signal', async () => {
    const file = await harness('group-reuse-same-session', [
      'pidfile="${0%.sh}.bystander"',
      '( set -m; sleep "25.$$" >/dev/null 2>&1 & echo $! > "$pidfile" )',
      'b=$(cat "$pidfile")',
      'for i in $(seq 1 30); do [[ "$(cut -d" " -f5 "/proc/$b/stat" 2>/dev/null)" == "$b" ]] && break; sleep 0.1; done',
      'echo "bystander leads its group: $([[ "$(cut -d" " -f5 "/proc/$b/stat")" == "$b" ]] && echo yes || echo no)"',
      'echo "bystander in this session: $([[ "$(cut -d" " -f6 "/proc/$b/stat")" == "$(cut -d" " -f6 "/proc/$$/stat")" ]] && echo yes || echo no)"',
      'echo "bystander outside the tree: $([[ "$(cut -d" " -f4 "/proc/$b/stat")" != "$$" ]] && echo yes || echo no)"',
      'sleep $dur >/dev/null 2>&1 & own=$!',
      'sleep 0.3',
      'start=$(real_start "$b")',
      'up=$(cut -d" " -f1 /proc/uptime)',
      '# the remembered group: its leader had the pid that is now the bystander\'s, with an earlier start time; seen just now',
      'stop_groups=("$b")',
      'stop_group_anchors[$b]="$b:$((start - 1))"',
      'stop_group_leader[$b]=$((start - 1))',
      'stop_group_seen[$b]=${up/./}',
      'stop_pids=()',
      'collect_descendants "$$"',
      'for entry in "${stop_pids[@]}"; do [[ "${entry%%:*}" == "$b" ]] && echo "bystander: LISTED"; done',
      'BACKUP_STOP_WAIT_SECONDS=1 stop_tree 2>/dev/null',
      'if gone_within_2s "$own"; then echo "own child: stopped"; else echo "own child: still running"; fi',
      'kill -0 "$b" 2>/dev/null && echo "bystander: alive" || echo "bystander: SIGNALLED"',
      '# the bystander is this harness\'s own sleep (its pid read back from its file, checked by its command line)',
      '[[ "$(tr "\\0" " " < "/proc/$b/cmdline" 2>/dev/null)" == "sleep 25.$$ " ]] && kill "$b" 2>/dev/null',
      'kill "$own" 2>/dev/null; wait 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    expect(stdout).toContain('bystander leads its group: yes');
    expect(stdout).toContain('bystander in this session: yes');
    expect(stdout).toContain('bystander outside the tree: yes');
    expect(stdout).not.toContain('bystander: LISTED');
    expect(stdout).toContain('own child: stopped');
    expect(stdout).toContain('bystander: alive');
  });

  // `jobs -p` also names a job that has ended and has not been reported yet (p7-sigterm2-accept logs/item1-jobs-p-done.txt): with /proc
  // unreadable, the stop sent TERM to its pid and its group id, which may belong to another process by then. Only running jobs now.
  it('with /proc unreadable, a job that has just ended gets no signal; the job that runs does', async () => {
    const file = await harness('jobs-ended', [
      '# next to the harness, in the test\'s own folder (removed after the file)',
      'log="${0%.sh}.signals"',
      ': > "$log"',
      'live=none',
      '# /proc cannot be read; every signal the stop sends is written down, and only the running job\'s is sent for real',
      'proc_fields() { return 1; }',
      'kill() { local last; printf "%s\\n" "$*" >> "$log"; for last; do :; done; if [[ "$last" == "-$live" || "$last" == "$live" ]]; then builtin kill "$@"; return; fi; return 0; }',
      'set -m',
      'sleep 0.2 >/dev/null 2>&1 & ended=$!',
      'set +m',
      '# wait for the job to end with builtins only: bash has not reported it yet (a foreground command, or another job that is still',
      '# running, lets bash drop it from the list: in stop_tree the command substitution before the send does; a job that ends between',
      '# that and the send is the case here)',
      'for (( i = 0; i < 20000000; i += 1 )); do builtin kill -0 "$ended" 2>/dev/null || break; done',
      'builtin kill -0 "$ended" 2>/dev/null && echo "ended job: STILL RUNNING" || echo "ended job: ended"',
      '# the /proc-less send of the stop, at once',
      'signal_own_jobs',
      '# then a job that runs gets it',
      'set -m',
      'sleep $dur >/dev/null 2>&1 & live=$!',
      'set +m',
      'sleep 0.2',
      'signal_own_jobs',
      'unset -f kill',
      'grep -q -E -- "(^| |-)$ended\\$" "$log" && echo "ended job: SIGNALLED" || echo "ended job: no signal"',
      'grep -q -E -- "(^| |-)$live\\$" "$log" && echo "live job: signalled" || echo "live job: no signal"',
      'if gone_within_2s "$live"; then echo "live job: stopped"; else echo "live job: still running"; fi',
      'kill "$live" 2>/dev/null; wait 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    expect(stdout).toContain('ended job: ended');
    expect(stdout).toContain('ended job: no signal');
    expect(stdout).toContain('live job: signalled');
    expect(stdout).toContain('live job: stopped');
  });
});

describe('the lib\'s guards against signalling others (p7/sigterm3 Low-6)', () => {
  // p7-sigterm2-accept Low-6: mutants X1 (no start-time check before a TERM), X2 (forget_job_group forgets nothing), X3 (the
  // script's own group is remembered too) and X8 (nothing sent with /proc unreadable) survived. X1 and X8 are caught by the cases
  // above, which now run the lib (a reused pid is left alone; with /proc unreadable the jobs get TERM). These two catch X3 and X2.

  // The harness leads a session and group of its own (setsid): its own group holds only the harness and its children, never the test
  // runner. A process of that group that has left the tree (a double fork: init adopted it) must not be taken for a job's.
  it('the script\'s own process group is never remembered: a process of it outside the tree is not listed', async () => {
    const file = await harness('own-group', [
      'pidfile="${0%.sh}.orphan"',
      '# a process of this harness\'s own group that is no longer in its tree',
      '( sleep $dur >/dev/null 2>&1 & echo $! > "$pidfile" ) >/dev/null 2>&1',
      'orphan=$(cat "$pidfile")',
      'echo "orphan in own group: $([[ "$(cut -d" " -f5 "/proc/$orphan/stat")" == "$(cut -d" " -f5 "/proc/$$/stat")" ]] && echo yes || echo no)"',
      '# a child started without job control: it is in this script\'s own group, and remember_job_group must not take that group',
      'sleep $dur >/dev/null 2>&1 & child=$!',
      'sleep 0.2',
      'remember_job_group "$child"',
      'echo "groups remembered: ${#stop_groups[@]}"',
      'stop_pids=()',
      'collect_descendants "$$"',
      'for entry in "${stop_pids[@]}"; do [[ "${entry%%:*}" == "$orphan" ]] && echo "orphan: LISTED"; [[ "${entry%%:*}" == "$child" ]] && echo "child: listed"; done',
      'kill "$child" "$orphan" 2>/dev/null; wait 2>/dev/null',
      'true'
    ]);
    const { stdout } = await execFileAsync('setsid', ['-w', 'bash', file], { env: { ...process.env, STOP_TREE_LIB: LIB }, timeout: 30_000 });
    expect(stdout).toContain('orphan in own group: yes');
    expect(stdout).toContain('groups remembered: 0');
    expect(stdout).toContain('child: listed');
    expect(stdout).not.toContain('orphan: LISTED');
  });

  // A job (its own group) that leaves a process in its group when it ends. While the group is remembered that process is found there
  // (it has left the tree); once the job's `wait` has returned and forget_job_group has run, it is not looked for any more.
  it('after forget_job_group, the processes of the job\'s group are not collected any more', async () => {
    const file = await harness('forget', [
      'pidfile="${0%.sh}.left"',
      'set -m',
      'sh -c \'sleep "$1" >/dev/null 2>&1 & echo $! > "$2"; sleep 0.3; exit 0\' sh "$dur" "$pidfile" >/dev/null 2>&1 & job=$!',
      'set +m',
      'remember_job_group "$job"',
      'wait "$job"',
      'left=$(cat "$pidfile")',
      'echo "left in the job group: $([[ "$(cut -d" " -f5 "/proc/$left/stat")" == "$job" ]] && echo yes || echo no)"',
      'stop_pids=()',
      'collect_descendants "$$"',
      'for entry in "${stop_pids[@]}"; do [[ "${entry%%:*}" == "$left" ]] && echo "before forget: listed"; done',
      'forget_job_group "$job"',
      'echo "groups remembered: ${#stop_groups[@]}"',
      'stop_pids=()',
      'collect_descendants "$$"',
      'for entry in "${stop_pids[@]}"; do [[ "${entry%%:*}" == "$left" ]] && echo "after forget: LISTED"; done',
      'kill "$left" 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    expect(stdout).toContain('left in the job group: yes');
    expect(stdout).toContain('before forget: listed');
    expect(stdout).toContain('groups remembered: 0');
    expect(stdout).not.toContain('after forget: LISTED');
  });
});

describe('a step of an EXIT cleanup ends in bounded time (p7/sigterm3 Low-3)', () => {
  // The cleanups ignore TERM, INT and HUP (and so does what they start), so a step that waits on something outside is bounded instead:
  // run_bounded returns 124 when the time is up, names the step on stderr and leaves it running (no KILL, as for the stop wait).
  it('run_bounded: a step past its time returns 124 at once, is named on stderr and left running; a quick one gives its own status', async () => {
    const file = await harness('bounded', [
      'pidfile="${0%.sh}.pid"',
      'trap \'\' TERM INT HUP',
      'begin=$(date +%s%N)',
      'run_bounded 1 "probe step" sh -c \'echo $$ > "$1"; exec sleep "$2"\' sh "$pidfile" "$dur" 2> "${0%.sh}.err"',
      'rc=$?',
      'echo "slow rc=$rc ms=$(( ($(date +%s%N) - begin) / 1000000 ))"',
      'echo "slow stderr: $(cat "${0%.sh}.err")"',
      'left=$(cat "$pidfile")',
      'kill -0 "$left" 2>/dev/null && echo "slow step: left running" || echo "slow step: gone"',
      'kill -0 "$left" 2>/dev/null && [[ "$(tr "\\0" " " < "/proc/$left/cmdline")" == "sleep $dur " ]] && builtin kill -KILL "$left"',
      'run_bounded 5 "quick step" sh -c "exit 7"',
      'echo "quick rc=$?"',
      'wait 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    const slow = /slow rc=(\d+) ms=(\d+)/.exec(stdout);
    expect(slow?.[1]).toBe('124');
    expect(Number(slow?.[2])).toBeGreaterThanOrEqual(900);
    expect(Number(slow?.[2])).toBeLessThan(3_000);
    expect(stdout).toMatch(/slow stderr: probe step still running after 1s \(pid \d+\); it was left running/);
    expect(stdout).toContain('slow step: left running');
    expect(stdout).toContain('quick rc=7');
  });
});

describe('backup-kanei.sh without the shared stop functions (p7/sigterm3 Low-1)', () => {
  // The script alone in a folder (scripts/lib/ not installed next to it), and a link to the real script from another folder (the
  // lib is looked for next to the link, as for run-restore-drill.sh and restore-verification.sh): refused with a code that is not 0,
  // before anything is touched (no backup root, no state, nothing in TMPDIR). It never runs without its stop.
  it.each(['copy', 'symlink'] as const)('a %s of the script with no scripts/lib/ next to it is refused before any work', async (shape) => {
    const solo = path.join(dir, `solo-${shape}`);
    const work = path.join(solo, 'tmp');
    await mkdir(work, { recursive: true, mode: 0o700 });
    const script = path.join(solo, 'backup-kanei.sh');
    const real = path.join(process.cwd(), 'scripts/backup-kanei.sh');
    if (shape === 'copy') await copyFile(real, script);
    else await symlink(real, script);
    const env = {
      NODE_ENV: 'test' as const, // the type requires it; nothing else of the test runner's environment is passed on but PATH
      PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: solo, LANG: 'C', TMPDIR: work,
      DATABASE_URL: 'postgresql://kanei@127.0.0.1:1/kanei_stop_lib_missing', DOCUMENT_STORAGE_DIR: path.join(solo, 'documents'),
      BACKUP_ROOT: path.join(solo, 'backup-root'), BACKUP_SECONDARY_ROOT: path.join(solo, 'secondary'),
      BACKUP_GPG_PUBLIC_KEY: path.join(solo, 'recipient.asc'), BACKUP_GPG_HOMEDIR: path.join(solo, 'keyring'),
      BACKUP_VERIFY_DATABASE_URL: 'postgresql://kanei@127.0.0.1:1/kanei_backup_verify_stop_lib_missing'
    };
    const began = Date.now();
    const error = await execFileAsync('bash', [script], { env, timeout: 30_000 }).then(() => null, (value: { code?: number; stderr?: string }) => value);
    expect(Date.now() - began).toBeLessThan(10_000);
    expect(error, 'the script did not succeed').not.toBeNull();
    expect(error!.code).toBe(2);
    expect(error!.stderr).toContain(`refused: the shared stop functions are missing: ${path.join(solo, 'lib', 'stop-tree.sh')}`);
    expect(existsSync(env.BACKUP_ROOT), 'no backup root was made').toBe(false);
    expect(existsSync(env.BACKUP_SECONDARY_ROOT), 'no secondary destination was made').toBe(false);
    expect(await readdir(work), 'nothing in TMPDIR').toEqual([]);
  });
});

describe('a cleanup step left running past its limit holds no run lock (p7/sigterm4 Medium-1)', () => {
  // p7-sigterm3-accept Medium-1 (evidence/models/bk-bounds.sh): run_bounded starts a shell FUNCTION with `"$@" &`, a subshell. The
  // `9>&- 8>&-` on the call makes bash keep a copy of the lock fds above 10 (close-on-exec) while the call runs, and a subshell that
  // only forks (never execs) keeps that copy: the dropdb / alert left running past its limit kept the run lock after the script had
  // ended. Here the very functions of backup-kanei.sh and run-restore-drill.sh (cut out of the scripts) run under run_bounded with a
  // 1 s limit, a flock held on fd 9 as the backup holds its run lock, a dropdb and an alert command that sleep; the harness then
  // closes its own fd 9 (as the script does when it exits). The lock must be free, no process may point at the lock file, and the
  // pid named on stderr must be the step itself (the function exec'd it), not a shell around it.
  it('backup: the left dropdb and alert hold no lock fd, the lock is free, the named pids are the steps themselves; drill: the named pid is the dropdb', async () => {
    const backup = process.env.BACKUP_SCRIPT ?? path.join(process.cwd(), 'scripts/backup-kanei.sh');
    const drill = process.env.DRILL_SCRIPT ?? path.join(process.cwd(), 'scripts/run-restore-drill.sh');
    const bin = path.join(dir, 'bounded-bin');
    await mkdir(bin, { recursive: true, mode: 0o700 });
    // the stand-in dropdb: writes its pid to the file named by FAKE_PID_FILE, then sleeps (as one waiting on a DROP that does not end)
    await writeFile(path.join(bin, 'dropdb'), ['#!/bin/sh', 'echo $$ >> "$FAKE_PID_FILE"', 'exec sleep "$FAKE_SLEEP"', ''].join('\n'), { mode: 0o700 });
    const file = await harness('bounded-lock', [
      'lock="${0%.sh}.lock"',
      'pids="${0%.sh}.pids"',
      ': > "$lock"; : > "$pids"',
      'export FAKE_PID_FILE=$pids FAKE_SLEEP=$dur PATH="${FAKE_BIN:?}:$PATH"',
      'exec 9<"$lock"',
      'flock -n 9 && echo "lock: taken"',
      'eval "$(awk \'/^drop_verify_database\\(\\) \\{/,/^\\}/\' "${BACKUP_SCRIPT:?}")"',
      'eval "$(awk \'/^run_alert_command\\(\\) \\{/,/^\\}/\' "$BACKUP_SCRIPT")"',
      'eval "$(awk \'/^drop_drill_database\\(\\) \\{/,/^\\}/\' "${DRILL_SCRIPT:?}")"',
      'for f in drop_verify_database run_alert_command drop_drill_database; do declare -F "$f" >/dev/null && echo "function: $f"; done',
      'verify_host=127.0.0.1 verify_port=1 verify_user=probe verify_password=probe verify_database=kanei_backup_verify_probe',
      'target_host=127.0.0.1 target_port=1 target_user=probe target_has_password=false target_database=kanei_restore_drill_probe',
      'BACKUP_ALERT_CMD=\'echo $$ >> "$FAKE_PID_FILE"; exec sleep "$FAKE_SLEEP"\'',
      'export FAKE_PID_FILE FAKE_SLEEP',
      '# the EXIT cleanup\'s form: signals ignored, each step bounded, the lock fds closed on the call',
      'trap \'\' TERM INT HUP',
      'run_bounded 1 "probe dropdb" drop_verify_database 9>&- 8>&- > "${0%.sh}.out" 2>> "${0%.sh}.err"',
      'echo "dropdb rc=$?"',
      'run_bounded 1 "probe alert" run_alert_command "subject" "body" 9>&- 8>&- >> "${0%.sh}.out" 2>> "${0%.sh}.err"',
      'echo "alert rc=$?"',
      '# the script ends: its own lock fd is closed',
      'exec 9<&-',
      'sleep 0.2',
      'flock -n "$lock" true && echo "lock after: free" || echo "lock after: HELD"',
      '# every fd of every process that points at the lock file (find -lname: one process, not one per fd)',
      'echo "lock holders: $(find /proc/[0-9]*/fd -maxdepth 1 -lname "$lock" 2>/dev/null | wc -l)"',
      'named=$(grep -o "(pid [0-9]*)" "${0%.sh}.err" | tr -dc "0-9 \\n" | tr "\\n" " ")',
      'echo "named: $named"',
      'echo "steps: $(tr "\\n" " " < "$pids")"',
      'all="${0%.sh}.all"',
      'cat "$pids" >> "$all"; echo "$named" >> "$all"',
      '# the drill\'s dropdb (the drill holds no lock; the step must still be the dropdb itself)',
      ': > "$pids"',
      'run_bounded 1 "probe drill dropdb" drop_drill_database >> "${0%.sh}.out" 2> "${0%.sh}.drill.err"',
      'echo "drill rc=$?"',
      'drill_named=$(grep -o "(pid [0-9]*)" "${0%.sh}.drill.err" | tr -dc "0-9")',
      'echo "drill named: $drill_named"',
      'echo "drill step: $(tr -dc "0-9" < "$pids")"',
      'cat "$pids" >> "$all"; echo "$drill_named" >> "$all"',
      'true'
    ]);
    const all = `${file.replace(/\.sh$/, '')}.all`;
    try {
      const stdout = await run(file, { FAKE_BIN: bin, BACKUP_SCRIPT: backup, DRILL_SCRIPT: drill });
      expect(stdout).toContain('lock: taken');
      expect(stdout).toContain('function: drop_verify_database');
      expect(stdout).toContain('function: run_alert_command');
      expect(stdout).toContain('function: drop_drill_database');
      expect(stdout).toContain('dropdb rc=124');
      expect(stdout).toContain('alert rc=124');
      expect(stdout, 'no process holds the run lock once the script has closed its own fd').toContain('lock holders: 0');
      expect(stdout).toContain('lock after: free');
      const named = /^named: (.*)$/m.exec(stdout)?.[1]?.trim().split(/\s+/).sort() ?? [];
      const steps = /^steps: (.*)$/m.exec(stdout)?.[1]?.trim().split(/\s+/).sort() ?? [];
      expect(named, 'two steps were named on stderr').toHaveLength(2);
      expect(named, 'the pids named on stderr are the dropdb and the alert command themselves').toEqual(steps);
      expect(stdout).toContain('drill rc=124');
      const drillNamed = /^drill named: (\d*)$/m.exec(stdout)?.[1];
      expect(drillNamed, 'the drill named its dropdb').toMatch(/^\d+$/);
      expect(/^drill step: (\d*)$/m.exec(stdout)?.[1], 'the pid the drill named is the dropdb itself').toBe(drillNamed);
    } finally {
      // every process this harness left (the steps, and the shells around them before the fix) ignores TERM: KILL, by the pids it
      // wrote down and named, and only while the command line is the stand-in's sleep or this harness's own shell
      const leftPids = existsSync(all) ? (await readFile(all, 'utf8')).split(/\s+/).filter(Boolean) : [];
      for (const pid of new Set(leftPids)) {
        let commandLine = '';
        try { commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
        if (commandLine.startsWith('sleep\0') || commandLine.includes(file)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } }
      }
    }
  });
});

describe('the 2 s grace of a remembered group, its anchors and its session (p7/sigterm4 Low-4)', () => {
  // A "reborn" group (p7-sigterm3-accept evidence/models/grace-hole.sh): its leader has ended and only a member is left, outside the
  // tree. The remembered state is written by hand as if the group had been a job's: an anchor that no longer runs, a leader with
  // another start time, last seen <age> ago (1/100 s). The member is this harness's own sleep, stopped by its pid at the end.
  const rebornGroup = (name: string, shape: 'setsid' | 'job', age: number) => harness(name, [
    'pidfile="${0%.sh}.member"',
    shape === 'setsid'
      // another session (setsid): the group id is the session id
      ? 'setsid sh -c \'sleep "$1" >/dev/null 2>&1 & echo $! > "$2"; exit 0\' sh "$dur" "$pidfile"'
      // this harness's session: a job (set -m) whose leader starts the member and ends
      : 'set -m; ( sleep $dur >/dev/null 2>&1 & echo $! > "$pidfile"; exit 0 ) & set +m',
    'for i in $(seq 1 30); do [[ -s "$pidfile" ]] && break; sleep 0.1; done',
    'member=$(cat "$pidfile")',
    'sleep 0.3',
    'f=($(sed "s/.*) //" "/proc/$member/stat"))',
    'g=${f[2]}; s=${f[3]}',
    'own=($(sed "s/.*) //" "/proc/$$/stat"))',
    'echo "same session: $([[ "$s" == "${own[3]}" ]] && echo yes || echo no); leader alive: $([[ -e /proc/$g ]] && echo yes || echo no)"',
    'up=$(cut -d" " -f1 /proc/uptime); now=${up/./}',
    'stop_groups=("$g")',
    'stop_group_anchors[$g]="$g:1"',
    'stop_group_leader[$g]=1',
    `stop_group_seen[$g]=$(( now - ${age} ))`,
    'stop_pids=()',
    'collect_descendants "$$"',
    'listed=no; for e in "${stop_pids[@]}"; do [[ "${e%%:*}" == "$member" ]] && listed=yes; done',
    'echo "member listed: $listed"',
    'BACKUP_STOP_WAIT_SECONDS=1 stop_tree 2>/dev/null',
    'sleep 0.3',
    'if [[ -e /proc/$member && "$(tr "\\0" " " < "/proc/$member/cmdline")" == "sleep $dur " ]]; then echo "member: running"; kill "$member"; else echo "member: STOPPED"; fi',
    'true'
  ]);

  it('a group of another session is never taken for the job\'s, even inside the grace: its member is neither listed nor signalled', async () => {
    const stdout = await run(await rebornGroup('grace-other-session', 'setsid', 0));
    expect(stdout).toContain('same session: no; leader alive: no');
    expect(stdout).toContain('member listed: no');
    expect(stdout).toContain('member: running');
  });

  it.each([
    [50, 'yes'], [150, 'yes'], [250, 'no'], [30000, 'no']
  ] as const)('a group of this session whose anchors have ended, last seen %s/100 s ago: listed (and stopped) %s — the grace is 2 s', async (age, listed) => {
    const stdout = await run(await rebornGroup(`grace-age-${age}`, 'job', age));
    expect(stdout).toContain('same session: yes; leader alive: no');
    expect(stdout).toContain(`member listed: ${listed}`);
    expect(stdout).toContain(listed === 'yes' ? 'member: STOPPED' : 'member: running');
  });

  // G3: the grace runs from the last time an anchor was seen, not from when the group was remembered. A job that, 1.9 s after it
  // started, forks a member and ends: looked at 1.5 s in (the anchors seen then), the member is in the grace at 2.8 s (1.3 s after),
  // though 2.8 s have gone by since the group was remembered.
  it('the grace runs from the last look that saw an anchor (a member forked as the job ends, 1.3 s after that look, is stopped)', async () => {
    const file = await harness('grace-refresh', [
      'pidfile="${0%.sh}.member"',
      'set -m',
      '( sleep 1.9; sleep $dur >/dev/null 2>&1 & echo $! > "$pidfile"; exit 0 ) >/dev/null 2>&1 & job=$!',
      'set +m',
      'remember_job_group "$job"',
      'sleep 1.5',
      'stop_pids=()',
      'collect_descendants "$$"',
      'echo "first look: ${#stop_pids[@]} listed"',
      'for i in $(seq 1 40); do [[ -s "$pidfile" ]] && break; sleep 0.05; done',
      'member=$(cat "$pidfile")',
      'wait "$job" 2>/dev/null',
      '# about 2.8 s since the group was remembered, 1.3 s since the first look',
      'sleep 0.9',
      'stop_pids=()',
      'collect_descendants "$$"',
      'listed=no; for e in "${stop_pids[@]}"; do [[ "${e%%:*}" == "$member" ]] && listed=yes; done',
      'echo "member listed: $listed"',
      'kill "$member" 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    expect(stdout).toMatch(/first look: [1-9]\d* listed/);
    expect(stdout).toContain('member listed: yes');
  });

  // G4: a pipeline's job pid ($!) is its LAST member; the group's leader is the first. The leader is an anchor too: while it runs,
  // the group is the job's however long ago the last member ended. Here the last member ends at 0.5 s, the leader runs on with a
  // process it double-forked (outside the tree), and the first look is 2.6 s in.
  it('a pipeline whose last member has ended is still the job\'s while its first member (the leader) runs', async () => {
    const file = await harness('leader-anchor', [
      'pidfile="${0%.sh}.orphan"',
      'set -m',
      'sh -c \'( sleep "$1" >/dev/null 2>&1 & echo $! > "$2" ); exec sleep "$1"\' sh "$dur" "$pidfile" | sleep 0.5 &',
      'last=$!',
      'set +m',
      'remember_job_group "$last"',
      'for i in $(seq 1 30); do [[ -s "$pidfile" ]] && break; sleep 0.1; done',
      'orphan=$(cat "$pidfile")',
      'leader=$(cut -d" " -f5 "/proc/$orphan/stat")',
      'echo "leader is not the job pid: $([[ "$leader" != "$last" ]] && echo yes || echo no)"',
      'sleep 2.6',
      'kill -0 "$last" 2>/dev/null && echo "last member: RUNNING" || echo "last member: ended"',
      'stop_pids=()',
      'collect_descendants "$$"',
      'listed=no; for e in "${stop_pids[@]}"; do [[ "${e%%:*}" == "$orphan" ]] && listed=yes; done',
      'echo "orphan listed: $listed"',
      'kill "$orphan" "$leader" 2>/dev/null; wait 2>/dev/null',
      'true'
    ]);
    const stdout = await run(file);
    expect(stdout).toContain('leader is not the job pid: yes');
    expect(stdout).toContain('last member: ended');
    expect(stdout).toContain('orphan listed: yes');
  });

  // Y5: backup-kanei.sh close_snapshot (cut out of the script) with a holder that does not end at the end of its stdin (a query that
  // hangs) but ends at TERM: after BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS (1 s here) it gets TERM and close_snapshot returns.
  it('close_snapshot: a holder that does not end when its stdin closes gets TERM after the limit, and close_snapshot returns', async () => {
    const backup = process.env.BACKUP_SCRIPT ?? path.join(process.cwd(), 'scripts/backup-kanei.sh');
    const file = await harness('snapshot-bound', [
      'eval "$(awk \'/^close_snapshot\\(\\) \\{/,/^\\}/\' "${BACKUP_SCRIPT:?}")"',
      'declare -F close_snapshot >/dev/null && echo "function: close_snapshot"',
      'snapshot_close_timeout_seconds=1',
      'set -m',
      'coproc SNAP { exec sleep $dur >/dev/null 2>&1; }',
      'set +m',
      'holder=$SNAP_PID',
      'snapshot_pid=$SNAP_PID snapshot_in=${SNAP[1]}',
      'remember_job_group "$snapshot_pid"',
      'sleep 0.2',
      'begin=$(date +%s%N)',
      'close_snapshot 2> "${0%.sh}.err"',
      'echo "close ms=$(( ($(date +%s%N) - begin) / 1000000 ))"',
      'echo "holder pid: $holder"',
      'kill -0 "$holder" 2>/dev/null && echo "holder: RUNNING" || echo "holder: ended"',
      'kill -0 "$holder" 2>/dev/null && builtin kill "$holder"',
      'echo "snapshot_pid after: [${snapshot_pid}] groups: ${#stop_groups[@]}"',
      'true'
    ]);
    const stdout = await run(file, { BACKUP_SCRIPT: backup });
    expect(stdout).toContain('function: close_snapshot');
    expect(stdout).toMatch(/holder pid: \d+/);
    const ms = Number(/close ms=(\d+)/.exec(stdout)?.[1]);
    expect(ms).toBeGreaterThanOrEqual(900);
    expect(ms, 'the limit (1 s), then the TERM ends the holder at once').toBeLessThan(3_000);
    expect(stdout).toContain('holder: ended');
    expect(stdout).toContain('snapshot_pid after: [] groups: 0');
  });
});

describe('the limits of the bounded cleanup steps are operator settings, checked before use (p7/sigterm4 Low-4)', () => {
  // limit_seconds reads BACKUP_DROPDB_TIMEOUT_SECONDS, BACKUP_ALERT_TIMEOUT_SECONDS and BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS: whole
  // seconds 1-3600 are taken as given (leading zeros as decimal), unset / empty gives the default, anything else the default and one
  // line on stderr naming the variable.
  it.each([
    ['', '60', false], ['1', '1', false], ['3600', '3600', false], ['0045', '45', false], ['0008', '8', false],
    ['0', '60', true], ['3601', '60', true], ['1.5', '60', true], ['10s', '60', true], ['-5', '60', true], ['abc', '60', true],
    ['12345', '60', true], [' 7', '60', true], ['$(true)', '60', true]
  ] as const)('limit_seconds with %j gives %s (warns: %s)', async (raw, expected, warns) => {
    const file = await harness(`limit-${Buffer.from(raw).toString('hex') || 'empty'}`, [
      'value=$(limit_seconds PROBE_LIMIT 60 2> "${0%.sh}.err")',
      'echo "value=$value"',
      'echo "stderr=$(cat "${0%.sh}.err")"'
    ]);
    const stdout = await run(file, { PROBE_LIMIT: raw });
    expect(stdout).toContain(`value=${expected}\n`);
    if (warns) expect(stdout).toContain('stderr=PROBE_LIMIT must be whole seconds from 1 to 3600 (digits only); using the default 60');
    else expect(stdout).toContain('stderr=\n');
  });
});
