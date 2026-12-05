import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';

/**
 * p7/sigterm5 item 1 with the real holder: the snapshot JavaScript, the coproc block and close_snapshot of scripts/backup-kanei.sh
 * (cut out of the script) run with the real node against a scratch database of their own. The harness keeps a copy of the coproc's
 * write end, so node does not see the end of its stdin when close_snapshot closes it (as a holder stuck in a query would not end):
 * after the 1 s limit, close_snapshot's TERM must reach node itself, which then rolls back and disconnects. Nothing is left: no
 * node, no idle-in-transaction session, no fd on the run lock.
 */
const execFileAsync = promisify(execFile);
const repo = process.cwd();
const LIB = process.env.STOP_TREE_LIB ?? path.join(repo, 'scripts/lib/stop-tree.sh');
const BACKUP = process.env.BACKUP_SCRIPT ?? path.join(repo, 'scripts/backup-kanei.sh');
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('the snapshot holder test requires the isolated local database kanei_crm_mvp_test (for its server)');
}
const runId = `${process.pid}${Date.now()}`;
const scratchDb = `kanei_backup_runtime_${runId}`;
const adminUrl = (() => { const url = new URL(databaseUrl); url.pathname = '/postgres'; return url.toString(); })();
const scratchUrl = (() => { const url = new URL(databaseUrl); url.pathname = `/${scratchDb}`; return url.toString(); })();
let dir = '';

async function admin(sqlText: string) {
  if (!/^kanei_backup_runtime_\d+$/.test(scratchDb)) throw new Error(`refusing scratch database name: ${scratchDb}`);
  const client = new pg.Client({ connectionString: adminUrl });
  await client.connect();
  try { await client.query(sqlText); } finally { await client.end(); }
}

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'kanei-sg5db-'));
  await admin(`create database "${scratchDb}" template template0 encoding 'UTF8'`);
  const client = new pg.Client({ connectionString: scratchUrl });
  await client.connect();
  try {
    await client.query('create table probe_rows (id integer primary key)');
    await client.query('insert into probe_rows values (1), (2), (3)');
  } finally { await client.end(); }
}, 60_000);

afterAll(async () => {
  await admin(`drop database if exists "${scratchDb}" with (force)`).catch(() => undefined);
  if (dir) await rm(dir, { recursive: true, force: true });
}, 60_000);

describe('close_snapshot stops the real snapshot holder and its transaction (p7/sigterm5 item 1)', () => {
  it('the holder is node itself; at the limit its TERM makes it roll back and disconnect; no node, session or lock holder is left', async () => {
    const file = path.join(dir, 'real-holder.sh');
    await writeFile(file, [
      '#!/bin/bash',
      '. "${STOP_TREE_LIB:?}"',
      'lock="${0%.sh}.lock"; all="${0%.sh}.all"; : > "$lock"; : > "$all"',
      'lock_holders() { local h p; holders=; find /proc/[0-9]*/fd -maxdepth 1 -lname "$lock" > "${0%.sh}.holders" 2>/dev/null 9<&-; while IFS= read -r h; do p=${h#/proc/}; p=${p%%/*}; [[ "$p" == "$$" || " $holders " == *" $p "* ]] || holders+="$p "; done < "${0%.sh}.holders"; echo "$holders" >> "$all"; }',
      'sessions() { PGPASSWORD="$PROBE_PASSWORD" psql -w -h "$PROBE_HOST" -p "$PROBE_PORT" -U "$PROBE_USER" -d postgres -Atc "select count(*) from pg_stat_activity where datname = \'$PROBE_DB\' and state like \'idle in transaction%\'" 9<&-; }',
      'exec 9<"$lock"',
      'flock -n 9 && echo "lock: taken"',
      'eval "$(awk \'/^close_snapshot\\(\\) \\{/,/^\\}/\' "${BACKUP_SCRIPT:?}")"',
      'eval "$(awk \'/^snapshot_js=\\$\\(cat <<.JS.$/,/^\\)$/\' "$BACKUP_SCRIPT")"',
      'block=$(awk \'/^coproc SNAPSHOT \\{/,/^\\}/\' "$BACKUP_SCRIPT")',
      '[[ "$snapshot_js" == *pg_export_snapshot* ]] && echo "snapshot js: found"',
      'connection_host=$PROBE_HOST connection_port=$PROBE_PORT connection_database=$PROBE_DB connection_user=$PROBE_USER connection_password=$PROBE_PASSWORD',
      'expected_rows_file="${0%.sh}.rows.json" snapshot_close_timeout_seconds=1',
      'set -m',
      'eval "$block"',
      'set +m',
      'snapshot_pid=$SNAPSHOT_PID snapshot_in=${SNAPSHOT[1]}',
      'echo "$snapshot_pid $(cat "/proc/$snapshot_pid/task/$snapshot_pid/children" 2>/dev/null)" >> "$all"',
      'remember_job_group "$snapshot_pid"',
      '# a copy of the write end: closing snapshot_in does not end node\'s stdin',
      'exec {keep}>&"$snapshot_in"',
      'IFS= read -r -t 30 -u "${SNAPSHOT[0]}" line',
      'echo "line: ${line%% *}"',
      'echo "snapshot comm: $(cat "/proc/$snapshot_pid/comm")"',
      'node_pid=$snapshot_pid',
      '[[ "$(cat "/proc/$snapshot_pid/comm")" == node ]] || node_pid=$(cat "/proc/$snapshot_pid/task/$snapshot_pid/children" | tr -dc "0-9")',
      'echo "$node_pid" >> "$all"',
      'echo "sessions open: $(sessions)"',
      'lock_holders',
      'echo "holders while open: [${holders}]"',
      'begin=$(date +%s%N)',
      'close_snapshot 2> "${0%.sh}.err"',
      'echo "close ms=$(( ($(date +%s%N) - begin) / 1000000 ))"',
      'echo "stderr lines: $(grep -c . "${0%.sh}.err")"',
      'kill -0 "$node_pid" 2>/dev/null && echo "node: RUNNING" || echo "node: ended"',
      's=; for i in $(seq 1 30); do s=$(sessions); [[ "$s" == 0 ]] && break; sleep 0.1; done',
      'echo "sessions after: $s"',
      'exec {keep}>&-',
      'exec 9<&-',
      'sleep 0.2',
      'lock_holders',
      'echo "holders after: [${holders}]"',
      'flock -n "$lock" true && echo "lock after: free" || echo "lock after: HELD"',
      'true',
      ''
    ].join('\n'), { mode: 0o700 });
    const url = new URL(databaseUrl);
    try {
      const { stdout } = await execFileAsync('bash', [file], {
        cwd: repo,
        env: {
          ...process.env, STOP_TREE_LIB: LIB, BACKUP_SCRIPT: BACKUP, PROBE_HOST: url.hostname, PROBE_PORT: url.port, PROBE_USER: decodeURIComponent(url.username),
          PROBE_PASSWORD: decodeURIComponent(url.password), PROBE_DB: scratchDb
        },
        timeout: 60_000
      });
      // the harness prints pids, counts and times only
      console.info(`real-holder.sh:\n${stdout}`);
      expect(stdout).toContain('lock: taken');
      expect(stdout).toContain('snapshot js: found');
      expect(stdout, 'the holder exported its snapshot').toContain('line: snapshot');
      expect(stdout, 'SNAPSHOT_PID is node itself (bash 5.1 execs it), not a shell around it').toContain('snapshot comm: node');
      expect(stdout, 'its transaction is open while it holds the snapshot').toContain('sessions open: 1');
      expect(stdout, 'no process of the coproc holds the run lock').toContain('holders while open: []');
      const ms = Number(/close ms=(\d+)/.exec(stdout)?.[1]);
      expect(ms, 'the 1 s limit, then the TERM').toBeGreaterThanOrEqual(900);
      expect(ms, 'node ends at the TERM (ROLLBACK, disconnect), not 5 s later').toBeLessThan(4_000);
      expect(stdout, 'nothing was named as left running').toContain('stderr lines: 0');
      expect(stdout, 'the TERM reached node: it has ended').toContain('node: ended');
      expect(stdout, 'no idle-in-transaction session of the snapshot is left').toContain('sessions after: 0');
      expect(stdout).toContain('holders after: []');
      expect(stdout).toContain('lock after: free');
    } finally {
      const list = `${file.replace(/\.sh$/, '')}.all`;
      const left = existsSync(list) ? (await readFile(list, 'utf8')).split(/\s+/).filter(entry => /^\d+$/.test(entry)) : [];
      for (const pid of new Set(left)) {
        let commandLine = '';
        try { commandLine = await readFile(`/proc/${pid}/cmdline`, 'utf8'); } catch { continue; }
        if (commandLine.includes(dir)) { try { process.kill(Number(pid), 'SIGKILL'); } catch { /* gone */ } }
      }
    }
  }, 90_000);
});
