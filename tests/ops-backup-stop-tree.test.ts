import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * p7/queue (5th review L-1): the list of processes to stop (`stop_pids`) must hold the real processes of the tree and nothing
 * else. The list was built with `done < <(pgrep -P "$1")`: the process substitution is itself a child of the script, so it was
 * listed and was already gone when the signal went out (a pid that could have been reused). The functions are cut out of the real
 * script (SCRIPT may name another copy of it) and run in a small harness with known children.
 */
const execFileAsync = promisify(execFile);
let dir = '';
let harness = '';
let guardHarness = '';

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-stop-tree-'));
  harness = path.join(dir, 'harness.sh');
  await writeFile(harness, [
    '#!/bin/bash',
    'src=${SCRIPT:?}',
    'for fn in proc_fields collect_descendants pid_is_running signal_listed_process; do',
    '  body=$(awk -v name="$fn" \'$0 ~ "^" name "\\\\(\\\\) \\\\{" {on=1} on {print} on && /^\\}/ {exit}\' "$src")',
    '  [[ -z "$body" ]] || eval "$body"',
    'done',
    // The children write nothing (an orphan holding stdout open would keep the test waiting for its end).
    'sleep 20 >/dev/null 2>&1 & first=$!',
    '( sleep 20 >/dev/null 2>&1 & wait ) >/dev/null 2>&1 & second=$!',
    'sleep 0.4',
    'stop_pids=()',
    'collect_descendants "$$"',
    'echo "first=$first second=$second"',
    'for entry in "${stop_pids[@]}"; do pid=${entry%%:*}; if kill -0 "$pid" 2>/dev/null; then echo "alive $pid"; else echo "gone $pid"; fi; done',
    'for entry in "${stop_pids[@]}"; do kill "${entry%%:*}" 2>/dev/null || true; done',
    'kill "$first" "$second" 2>/dev/null || true',
    'wait 2>/dev/null || true',
    'true'
  ].join('\n'), { mode: 0o700 });
  guardHarness = path.join(dir, 'guard-harness.sh');
  await writeFile(guardHarness, [
    '#!/bin/bash',
    'src=${SCRIPT:?}',
    'for fn in proc_fields signal_listed_process; do',
    '  body=$(awk -v name="$fn" \'$0 ~ "^" name "\\\\(\\\\) \\\\{" {on=1} on {print} on && /^\\}/ {exit}\' "$src")',
    '  eval "$body"',
    'done',
    'sleep 20 >/dev/null 2>&1 & victim=$!',
    'sleep 0.3',
    'proc_fields "$victim"; real_start=$proc_start',
    '# an entry whose start time is not the process that now holds the pid (a reused pid): must be left alone',
    'signal_listed_process "$victim:$((real_start + 1))"',
    'sleep 0.3',
    'if kill -0 "$victim" 2>/dev/null; then echo "reused-pid: left alone"; else echo "reused-pid: KILLED"; fi',
    '# the entry as it was listed (same pid and start time): signalled',
    'signal_listed_process "$victim:$real_start"',
    'sleep 0.3',
    'wait "$victim" 2>/dev/null',
    'if kill -0 "$victim" 2>/dev/null; then echo "listed: still running"; else echo "listed: stopped"; fi',
    'true'
  ].join('\n'), { mode: 0o700 });
}, 30_000);

afterAll(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
});

async function run(script: string) {
  const { stdout } = await execFileAsync('bash', [harness], { env: { ...process.env, SCRIPT: script }, timeout: 30_000 });
  const ids = /first=(\d+) second=(\d+)/.exec(stdout)!;
  const listed = [...stdout.matchAll(/^(alive|gone) (\d+)$/gm)].map(match => ({ state: match[1]!, pid: match[2]! }));
  return { first: ids[1]!, second: ids[2]!, listed };
}

describe('backup stop: the process list holds the real tree and no helper process of its own', () => {
  it('lists exactly the children and the grandchild, all of them still running', async () => {
    const { first, second, listed } = await run(path.join(process.cwd(), 'scripts/backup-kanei.sh'));
    expect(listed.map(entry => entry.state)).toEqual(['alive', 'alive', 'alive']); // none is a helper that has already gone
    const pids = listed.map(entry => entry.pid);
    expect(pids).toContain(first);
    expect(pids).toContain(second);
    expect(new Set(pids).size).toBe(3);
  });

  it('signals the process that was listed, and leaves alone a pid that has since been taken by another process', async () => {
    const { stdout } = await execFileAsync('bash', [guardHarness], { env: { ...process.env, SCRIPT: path.join(process.cwd(), 'scripts/backup-kanei.sh') }, timeout: 30_000 });
    expect(stdout).toContain('reused-pid: left alone');
    expect(stdout).toContain('listed: stopped');
  });
});
