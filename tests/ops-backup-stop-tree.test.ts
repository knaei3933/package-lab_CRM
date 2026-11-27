import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/queue: the process list the backup script stops on SIGTERM/SIGINT (`stop_pids`) must hold the real processes of the tree and
 * nothing else; a listed process is signalled only while it is still the same process (pid AND start time); a leftover that is
 * still running is recognised the same way; and when /proc cannot be read the script's own background jobs still get TERM.
 * The functions are cut out of the real script (SCRIPT may name another copy of it) and run in small harnesses with known children.
 * The start time the harnesses compare with is read here, from /proc, NOT with the script's own functions (so a wrong field
 * in those functions cannot agree with itself).
 */
const execFileAsync = promisify(execFile);
let dir = '';

const FUNCTIONS = ['stop_wait_seconds', 'proc_fields', 'collect_descendants', 'pid_is_running', 'signal_listed_process', 'stop_children'];

function prelude(): string[] {
  return [
    '#!/bin/bash',
    'src=${SCRIPT:?}',
    // a duration no other process on the machine uses (this harness's own pid in the fraction): only its own sleeps are counted
    'dur="20.$$"',
    `for fn in ${FUNCTIONS.join(' ')}; do`,
    '  body=$(awk -v name="$fn" \'$0 ~ "^" name "\\\\(\\\\) \\\\{" {on=1} on {print} on && /^\\}/ {exit}\' "$src")',
    '  [[ -z "$body" ]] || eval "$body"',
    'done',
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

async function run(file: string, script = path.join(process.cwd(), 'scripts/backup-kanei.sh')) {
  const { stdout } = await execFileAsync('bash', [file], { env: { ...process.env, SCRIPT: script }, timeout: 30_000 });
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
    'BACKUP_STOP_WAIT_SECONDS=0 stop_children',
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
    'BACKUP_STOP_WAIT_SECONDS=0 stop_children',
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
      const { stdout } = await execFileAsync('bash', [groupsHarness], { env: { ...process.env, SCRIPT: path.join(process.cwd(), 'scripts/backup-kanei.sh'), BYSTANDER: String(bystander.pid) }, timeout: 30_000 });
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
