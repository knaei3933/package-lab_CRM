import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * p8/lows-signals (p7-sigterm2-accept Low-5, fixed by p7/sigterm3 18457c2 without a test): how to stop a backup, a drill or a
 * restore proof outside systemd. The three scripts start their work as `set -m` jobs, each in a process group of its own, so a
 * signal to the script's process group (`kill -- -<pgid>`) does not reach the jobs, and a SIGKILL to the script or to its group
 * leaves pg_dump and gpg running. The right advice is one TERM (or INT, HUP) to the script's pid (its trap stops the whole tree
 * and the jobs' groups), no KILL, and for a forced stop the scope or the session (setsid, `pkill -KILL -s <sid>`) once the
 * processes are checked. Before p7/sigterm3, the runbook told to stop by process group; reverting that text passed every test.
 * The text is read only: no process is started here.
 */
const runbook = readFileSync(path.join(process.cwd(), 'ops/BACKUP_RESTORE_OPERATIONS.md'), 'utf8');
const backupScript = readFileSync(path.join(process.cwd(), 'scripts/backup-kanei.sh'), 'utf8');

/** The comment lines at the head of a shell script, without `#` and joined with single spaces. */
function headComment(script: string): string {
  const lines: string[] = [];
  for (const line of script.split('\n').slice(1)) {
    if (!line.startsWith('#')) break;
    lines.push(line.replace(/^#\s?/, '').trim());
  }
  return lines.join(' ').replace(/\s+/g, ' ');
}

describe('the stop advice outside systemd sends TERM to the script, never to its process group (p7-sigterm2-accept Low-5)', () => {
  it('the runbook: one TERM to the pid is enough, no KILL, a process group does not reach the jobs, a forced stop by scope or session', () => {
    const line = runbook.split('\n').find(text => text.includes('**systemd の外**'));
    expect(line, 'the runbook has the line on stopping outside systemd').toBeDefined();
    for (const words of [
      'スクリプトの pid に TERM（INT・HUP でもよい）を 1 回送れば足りる',
      'KILL は使わない',
      'スクリプトだけに SIGKILL を送ると、pg_dump・gpg（それぞれ自分の group）は残って走りつづける',
      '`systemd-run --scope`',
      '`pkill -KILL -s <sid>`',
      '`ps -s <sid> -o pid,pgid,args` で何のプロセスかを確かめてから',
      'process group（`kill -- -<pgid>`）では job にとどかない'
    ]) {
      expect(line, `says ${words}`).toContain(words);
    }
  });

  it('the runbook never tells to signal a process group (kill with a negative pid)', () => {
    // every `kill … -- -<…>` in the runbook is the one that says it does not reach the jobs
    const groupKills = runbook.match(/kill(?:\s+-[A-Z0-9]+)?\s+--\s+-</g) ?? [];
    expect(groupKills, 'kill to a process group is named once').toEqual(['kill -- -<']);
    expect(runbook, 'no TERM or KILL to a process group').not.toMatch(/kill\s+-(?:TERM|KILL|9|15|s\s+\w+)\s+--\s+-</);
    expect(runbook, 'no advice to stop by process group').not.toMatch(/プロセスグループごと/);
  });

  it('the head of backup-kanei.sh gives the same advice', () => {
    const head = headComment(backupScript);
    for (const words of [
      "To stop a run, send TERM (or INT, HUP) once to the script's pid: its trap stops the whole tree and its jobs' groups.",
      'SIGKILL cannot be trapped and is not the way:',
      'a SIGKILL to the script (or to its group, kill -- -<pgid>) leaves pg_dump and gpg running.',
      'by scope (systemd-run --scope) or, for a script started with setsid, by session once its processes are checked (pkill -KILL -s <sid>)'
    ]) {
      expect(head, `says ${words}`).toContain(words);
    }
    expect(head, 'no TERM or KILL to a process group').not.toMatch(/kill\s+-(?:TERM|KILL|9|15)\s+--\s+-</);
  });
});
