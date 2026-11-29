import { existsSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const backup = readFileSync('scripts/backup-kanei.sh', 'utf8');

/**
 * True when `statement` stands on a line of its own in `text`: trailing blanks are allowed, and so is a comment, but only after at
 * least one blank (`EXIT#c` is one word to bash: "invalid signal specification"). Lines end only at "\n" and a "\r" is part of the
 * line (a CRLF line is `EXIT\r` to bash), so a JS `$` that also matches before "\r" is not used (L-5).
 */
function onItsOwnLine(text: string, statement: string): boolean {
  const pin = new RegExp(`^${statement.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:[ \\t]+#[^\\r]*|[ \\t]*)$`);
  return text.split('\n').some(line => pin.test(line));
}
const restore = readFileSync('scripts/restore-verification.sh', 'utf8');
const restoreNode = readFileSync('scripts/restore-verification.mjs', 'utf8');

describe('backup/restore operational contract', () => {
  it('passes libpq fields only through child environments, never a password file', () => {
    for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGPASSWORD', 'PGCONNECT_TIMEOUT']) {
      expect(backup).toContain(`${name}=`);
    }
    expect(backup).not.toContain('mkfifo');
    expect(backup).not.toMatch(/pgpass(?!word)|PGPASSFILE/i);
    expect(backup).not.toContain('"$DATABASE_URL"');
    expect(backup).toContain('"$pg_dump_cmd" -w --format=custom --snapshot="$snapshot_id" "$connection_database"');
    // p7/queue M-2: the run-lock fds (9, 8) are closed for every command the script starts, so no child keeps the lock.
    expect(backup).toContain('if ! client_version_output=$("$pg_dump_cmd" --version 9>&- 8>&-); then');
    expect(backup).toContain('"$connection_database" 9>&- 8>&- \\');
    // The other long-lived children keep the lock fds closed too: the snapshot node inside the coproc, both gpg encryptions,
    // the document tar and the restore proof. (The stop's tree wait is a second guard; a lost closure should still be seen.)
    expect(backup).toContain('node --input-type=module -e "$snapshot_js" "$expected_rows_file" 9>&- 8>&-');
    expect(backup).toContain('--output "$db_gpg" --encrypt 9>&- 8>&- &');
    expect(backup).toContain('--output "$docs_gpg" --encrypt 9>&- 8>&- &');
    expect(backup).toContain('tar --create --directory="$DOCUMENT_STORAGE_DIR" --numeric-owner . 9>&- 8>&- \\');
    expect(backup).toContain('"$restore_script" 9>&- 8>&-');
    expect((backup.match(/9>&- 8>&-/g) ?? []).length).toBeGreaterThanOrEqual(18);
    // The jobs get process groups of their own only if job control is on exactly around the three background starts.
    expect(backup).toMatch(/\nset -m\ncoproc SNAPSHOT \{[\s\S]*?\nset \+m\nsnapshot_pid=\$SNAPSHOT_PID/);
    expect(backup).toMatch(/\nset -m\nenv PGHOST=[\s\S]*?--output "\$db_gpg" --encrypt 9>&- 8>&- &\ndump_pipeline_pid=\$!\nset \+m\n/);
    expect(backup).toMatch(/\nset -m\ntar --create[\s\S]*?--output "\$docs_gpg" --encrypt 9>&- 8>&- &\ndocs_pipeline_pid=\$!\nset \+m\n/);
    // whole lines, so a commented-out trap does not pass
    for (const line of ["trap 'cleanup_once $?' EXIT", "trap 'on_signal 143 SIGTERM' TERM", "trap 'on_signal 130 SIGINT' INT", "trap 'on_signal 129 SIGHUP' HUP"]) {
      // a whole statement on its own line: trailing blanks or a trailing comment are allowed, a leading '#' is not
      expect(onItsOwnLine(backup, line), line).toBe(true);
    }
  });

  it('the trap-line pin accepts trailing blanks or a comment and still rejects a commented-out trap', () => {
    const line = 'trap cleanup EXIT';
    expect(onItsOwnLine(`x\n${line}\ny`, line)).toBe(true);
    expect(onItsOwnLine(`x\n${line}`, line)).toBe(true);
    expect(onItsOwnLine(`x\n${line}   \ny`, line)).toBe(true);
    expect(onItsOwnLine(`x\n${line}\t\ny`, line)).toBe(true);
    expect(onItsOwnLine(`x\n${line}  # runs on every exit\ny`, line)).toBe(true);
    expect(onItsOwnLine(`x\n${line}\t# runs on every exit\ny`, line)).toBe(true);
    expect(onItsOwnLine(`x\n# ${line}\ny`, line)).toBe(false);
    expect(onItsOwnLine(`x\n  ${line}\ny`, line)).toBe(false);
    expect(onItsOwnLine(`x\n${line} || true\ny`, line)).toBe(false);
    // L-5: bash reads both of these as a bad signal name and stops with rc 1
    expect(onItsOwnLine(`x\n${line}#c\ny`, line)).toBe(false);
    expect(onItsOwnLine(`x\r\n${line}\r\ny\r\n`, line)).toBe(false);
    expect(onItsOwnLine(`x\n${line} # comment\r\ny`, line)).toBe(false);
  });

  it('restores via stdin and libpq environment without a credential URL argument', () => {
    expect(restore).not.toContain('mkfifo');
    expect(restore).not.toContain('pg_restore --dbname="$RESTORE_DATABASE_URL"');
    expect(restore).toContain('export PGHOST=');
    expect(restore).toContain('export PGDATABASE=');
    expect(restoreNode).not.toContain('new pg.Client({ connectionString: databaseUrl })');
    expect(restoreNode).toContain('new pg.Client()');
  });

  it('requires the restore source so hashes cannot silently read the live storage', () => {
    expect(restore).toContain('RESTORE_SOURCE_STORAGE_DIR; do');
    expect(restoreNode).toContain('const mapped = relative(sourceRoot, recorded);');
    expect(restoreNode).toContain("if (isAbsolute(mapped) || mapped.startsWith('..'))");
    expect(restoreNode).toContain('const candidate = join(restoredRoot, mapped);');
    expect(restore).toContain('"${PG_RESTORE_CMD:-pg_restore}" -w --dbname="$PGDATABASE" --no-owner --exit-on-error');
    expect(restore).toContain('pg_restore accepts a custom-format stream on stdin');
    expect(restore).toContain('node "$script_dir/restore-verification.mjs"');
  });

  it('writes no restore credential file and keeps the work directory trapped', () => {
    expect(restore).toContain('work=$(mktemp -d "${TMPDIR:-/tmp}/kanei-restore-XXXXXX")');
    expect(onItsOwnLine(restore, "trap 'cleanup_once $?' EXIT")).toBe(true);
    expect(restore).not.toContain('mkfifo');
    expect(restore).not.toMatch(/pgpass(?!word|file)/i);
    expect(drill).not.toMatch(/pgpass(?!word)|PGPASSFILE/i);
  });
});
const prune = readFileSync('scripts/prune-kanei-backups.sh', 'utf8');
const health = readFileSync('scripts/backup-health-check.sh', 'utf8');
const preflight = readFileSync('scripts/run-schema-preflight.mjs', 'utf8');
const drill = readFileSync('scripts/run-restore-drill.sh', 'utf8');
const synthetic = readFileSync('scripts/create-synthetic-restore-data.mjs', 'utf8');
const operations = readFileSync('ops/BACKUP_RESTORE_OPERATIONS.md', 'utf8');
const custody = readFileSync('ops/BACKUP_KEY_CUSTODY.md', 'utf8');
const timer = readFileSync('ops/systemd/kanei-backup.timer', 'utf8');
const drillTimer = readFileSync('ops/systemd/kanei-restore-drill.timer', 'utf8');

describe('backup scheduling and retention contract', () => {
  it('requires an independent destination and publish-success only after restore proof', () => {
    for (const name of ['BACKUP_SECONDARY_ROOT', 'BACKUP_GPG_HOMEDIR', 'BACKUP_VERIFY_DATABASE_URL']) {
      expect(backup).toMatch(new RegExp(`\\b${name}\\b`));
    }
    expect(backup).toContain('secondary backup copy hash mismatch');
    expect(backup.indexOf('secondary backup copy hash mismatch')).toBeLessThan(backup.indexOf("status: 'success'"));
    expect(backup).toContain('isolated restore verification failed');
    expect(backup).toContain('last-success.json');
    expect(backup).toContain('status, backup_succeeded: status !== \'failed\'');
    expect(backup).toContain('flock -n 9');
    expect(backup).toContain('insufficient free space');
    expect(backup).toContain('[[ "$secondary_db_sha" == "$db_sha" && "$secondary_docs_sha" == "$docs_sha" && \\');
    expect(backup).toContain('if (report.ok !== true) process.exit(1);');
    expect(backup).toContain("[[ \"$verify_database\" != kanei_backup_verify_* ]]");
  });

  it('does not delete unverified or current backups and limits destructive deletion', () => {
    expect(prune).toContain("mode=plan");
    expect(prune).toContain('verified success state is missing');
    expect(prune).toContain('current backup is not a fully verified success');
    expect(prune).toContain('current backup is not a fully verified success');
    expect(prune).toContain('value !== state.timestamp');
    expect(prune).toContain('BACKUP_PRUNE_MAX_DELETE');
    expect(prune).toContain('refusing a zero-retention policy');
    expect(prune).toContain('incomplete historical sets are intentionally never partially deleted');
    expect(prune).toContain('BACKUP_SECONDARY_ROOT');
    expect(prune).toContain('current secondary ${kind} hash mismatch; deletion is disabled');
    expect(prune).toContain('state.verified !== true');
  });

  it('detects stale, altered, and half-copied successful backups', () => {
    expect(health).toContain('BACKUP_MAX_AGE_HOURS');
    expect(health).toContain('success age is');
    expect(health).toContain('hash mismatch');
    expect(health).toContain('secondary');
    expect(health).toContain('restore report does not pass');
  });

  it('uses systemd rather than installing cron and defaults to daily and monthly verification', () => {
    expect(timer).toContain('OnCalendar=*-*-* 02:00:00');
    expect(timer).toContain('Persistent=true');
    expect(drillTimer).toContain('OnCalendar=Sat *-*-1..7 03:00:00');
    expect(existsSync('ops/systemd/kanei-backup.service')).toBe(true);
    expect(existsSync('ops/kanei-backup.env.example')).toBe(true);
    expect(operations).toContain('sudo systemctl enable --now');
    expect(operations).toContain('sudo systemctl disable --now');
  });

  it('requires application schema-preflight and detailed restore evidence', () => {
    expect(preflight).toContain('checkSchemaPreflight');
    expect(restore).toContain('run-schema-preflight.mjs');
    expect(restoreNode).toContain('--schema-report');
    expect(restoreNode).toContain('schema_preflight: schemaReport');
    expect(restoreNode).toContain('table_rows:');
    expect(drill).toContain('kanei_restore_drill_');
    expect(synthetic).toContain('createHash');
    expect(operations).toContain('rto_seconds');
    expect(restoreNode).toContain('actualRows[row.table_name] = count;');
    expect(restoreNode).toContain('row_count_mismatches');
    expect(restoreNode).toContain("const databaseName = 'kanei_crm_mvp_test';");
    expect(restoreNode).toContain("if (['kanei_crm_mvp', databaseName].includes(database) ||");
    expect(restoreNode).toContain("['prod', 'production'].some(name => database.toLowerCase().includes(name))");
    expect(restore).toContain('BACKUP_MANIFEST_GPG');
  });

  it('keeps key custody and destinations outside repository source', () => {
    expect(custody).toContain('秘密鍵・パスフレーズ・接続情報をリポジトリ');
    expect(custody).toContain('鍵をなくしたとき');
    expect(custody).toContain('入れかえ');
    expect(operations).toContain('BACKUP_SECONDARY_ROOT');
    expect(operations).not.toMatch(/@(?!example\.invalid)[a-z0-9.-]+\.(com|net|org|jp)\b/i);
    const envExample = readFileSync('ops/kanei-backup.env.example', 'utf8');
    expect(envExample).toContain('<inject the full URL from the approved secret store');
    expect(envExample).not.toMatch(/postgresql:\/\/[^ \n`]+:[^ \n`]+@/);
  });
});

describe('the systemd units wait for the whole bounded stop and cleanup (p7/sigterm4 Low-1)', () => {
  // p7-sigterm3-accept Low-1: the backup's longest stop with the defaults is 145 s, over systemd's default TimeoutStopSec of 90 s
  // (after which the cgroup is KILLed, cutting the failure alert). Each term is read from the scripts' own defaults, so a default
  // that grows without the unit fails here.
  const lib = readFileSync('scripts/lib/stop-tree.sh', 'utf8');
  const drill = readFileSync('scripts/run-restore-drill.sh', 'utf8');
  const number = (text: string, pattern: RegExp, what: string) => {
    const found = pattern.exec(text)?.[1];
    expect(found, `${what} is found`).toMatch(/^\d+$/);
    return Number(found);
  };
  const stopSeconds = (unit: string) => {
    const found = /^TimeoutStopSec=(\d+)s$/m.exec(readFileSync(unit, 'utf8'))?.[1];
    expect(found, `${unit} states TimeoutStopSec in seconds`).toMatch(/^\d+$/);
    return Number(found);
  };
  const stopWait = number(lib, /BACKUP_STOP_WAIT_SECONDS must be whole seconds from 0 to 3600 \(digits only\); using the default (\d+)'/, 'the stop wait default');

  it('kanei-backup.service: TimeoutStopSec is above the stop wait + snapshot holder (+5 s) + dropdb + alert + agent stop', () => {
    const snapshot = number(backup, /limit_seconds BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS (\d+)\)/, 'the snapshot holder limit');
    const afterTerm = number(backup, /wait_bounded "\$snapshot_pid" (\d+) && kill -0/, 'the wait after the snapshot holder TERM');
    const dropdb = number(backup, /limit_seconds BACKUP_DROPDB_TIMEOUT_SECONDS (\d+)\)/, 'the dropdb limit');
    const alert = number(backup, /limit_seconds BACKUP_ALERT_TIMEOUT_SECONDS (\d+)\)/, 'the alert limit');
    const agent = number(backup, /wait_bounded "\$agent_stop_pid" (\d+)/, 'the agent stop limit');
    const sum = stopWait + snapshot + afterTerm + dropdb + alert + agent;
    expect(sum).toBe(145);
    // 20 s at least for what is not bounded by a number (the failure record, the removals, the exit)
    expect(stopSeconds('ops/systemd/kanei-backup.service')).toBeGreaterThanOrEqual(sum + 20);
  });

  it('kanei-restore-drill.service: TimeoutStopSec is above the stop wait + the drill database drop', () => {
    const dropdb = number(drill, /limit_seconds BACKUP_DROPDB_TIMEOUT_SECONDS (\d+)\)/, 'the drill dropdb limit');
    expect(drill).toContain('run_bounded "$dropdb_timeout_seconds" \'restore drill database cleanup (dropdb)\' drop_drill_database');
    expect(stopSeconds('ops/systemd/kanei-restore-drill.service')).toBeGreaterThanOrEqual(stopWait + dropdb + 20);
  });

  it('the operations document gives the same sum and says the units go to production only after the owner approves', () => {
    const operations = readFileSync('ops/BACKUP_RESTORE_OPERATIONS.md', 'utf8');
    expect(operations).toContain('**145 秒**');
    expect(operations).toContain('`TimeoutStopSec=180s`');
    expect(operations).toContain('`TimeoutStopSec=120s`');
    expect(operations).toContain('代表の承認のあと');
    expect(operations).not.toContain('`TimeoutStopSec`（既定 90 秒）のあとは');
  });

  // p7/sigterm4 Low-5: every alert goes through send_alert (run_bounded with the alert limit): the success and the run-lock refusal
  // alerts are bounded too, and the document says so.
  it('every alert is bounded by the alert limit, and the operations document says it covers the success and refusal alerts', () => {
    const operations = readFileSync('ops/BACKUP_RESTORE_OPERATIONS.md', 'utf8');
    expect(backup).toContain('if run_bounded "$alert_timeout_seconds" \'backup alert command\' run_alert_command "$subject" "$body" 9>&- 8>&-; then');
    // the only caller of the alert command is send_alert; the three alert kinds go through it
    // code lines naming it: the definition, its refusal message, the send_alert call (comments not counted)
    expect(backup.split('\n').filter(line => !/^\s*#/.test(line) && line.includes('run_alert_command'))).toHaveLength(3);
    expect(backup).toMatch(/send_alert "KANEI backup completed \$\{timestamp\}"/);
    expect(backup).toMatch(/refuse_run_lock\(\) \{[\s\S]*?send_alert "KANEI backup FAILED \$\{timestamp\}"/);
    expect(operations).toContain('成功の通知（`KANEI backup completed …`）と run lock の断りの通知');
  });
});
