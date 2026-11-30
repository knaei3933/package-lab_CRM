#!/usr/bin/env bash
# Operator entry point for a monthly isolated restore drill. It creates and
# removes the drill database and restored document folder for each run.
# Required:
#   RESTORE_DATABASE_URL, RESTORE_CONFIRM_TOKEN
#   BACKUP_DATABASE_GPG, BACKUP_DOCUMENTS_GPG, BACKUP_MANIFEST_GPG,
#   RESTORE_GPG_HOMEDIR, RESTORE_SOURCE_STORAGE_DIR, DRILL_REPORT
# Optional:
#   RESTORE_DB_ADMIN_DATABASE  maintenance database used to create/drop target
#   TMPDIR                     drill work root
#   BACKUP_DROPDB_TIMEOUT_SECONDS  limit of the EXIT cleanup's drop of the drill database (1-3600 whole seconds written with 1 to
#                                  4 digits, leading zeros count; default 60). Raising it, raise the unit's TimeoutStopSec too:
#                                  >= BACKUP_STOP_WAIT_SECONDS + this + 50 (default 120 s; ops/BACKUP_RESTORE_OPERATIONS.md §11)
# The target database name must be empty and use kanei_restore_drill_*.
set -euo pipefail
umask 077
require() { [[ -n "${!1:-}" ]] || { echo "missing environment variable: $1" >&2; exit 2; }; }
for name in RESTORE_DATABASE_URL RESTORE_CONFIRM_TOKEN BACKUP_DATABASE_GPG \
  BACKUP_DOCUMENTS_GPG BACKUP_MANIFEST_GPG RESTORE_GPG_HOMEDIR \
  RESTORE_SOURCE_STORAGE_DIR DRILL_REPORT; do
  require "$name"
done
script_dir=$(cd "$(dirname "$0")" && pwd)
# p7/sigterm2 Low-4: TERM, INT and HUP stop the whole process tree (the restore proof and its children) at once, then the EXIT
# cleanup drops the drill database (scripts/lib/stop-tree.sh; BACKUP_STOP_WAIT_SECONDS as in backup-kanei.sh).
# shellcheck source=lib/stop-tree.sh
. "$script_dir/lib/stop-tree.sh"
stop_tree_label='restore drill process tree'
# p7/sigterm4 Low-4: the limit of the EXIT cleanup's dropdb (as in backup-kanei.sh; 1-3600 whole seconds, default 60).
dropdb_timeout_seconds=$(limit_seconds BACKUP_DROPDB_TIMEOUT_SECONDS 60)
work_root=${TMPDIR:-/tmp}
# p7/sigterm5 item 2: everything the cleanup reads is set, and the EXIT trap and the stop traps are set (below), BEFORE the work
# folder is made; the cleanup removes only the folder this run made (work is empty until mktemp has returned its name). Before, a
# TERM between the mktemp and the traps took bash's default action and left an empty kanei-restore-drill-XXXXXX in TMPDIR.
work=
restored_storage=
target_password=
target_database_created=false
target_database=
cleanup_status=0

parse_target_url() {
  local parsed
  if ! parsed=$(node --input-type=module <<'NODE'
let url;
try { url = new URL(process.env.RESTORE_DATABASE_URL); } catch { url = null; }
if (!url || !url.hostname || !url.pathname.slice(1)) {
  console.error('RESTORE_DATABASE_URL is invalid; connection details were not printed');
  process.exit(2);
}
process.stdout.write([
  url.hostname, url.port || '5432', decodeURIComponent(url.pathname.slice(1)),
  decodeURIComponent(url.username || ''), Boolean(url.password), decodeURIComponent(url.password || '')
].join('\t') + '\n');
NODE
  ); then
    echo 'RESTORE_DATABASE_URL is invalid' >&2
    exit 2
  fi
  IFS=$'\t' read -r target_host target_port target_database target_user target_has_password target_password <<< "$parsed"
}

# p7/sigterm4 Medium-1: run only as run_bounded's child (a subshell) and ends by exec'ing dropdb, as in backup-kanei.sh: the process
# left past the limit (and named on stderr) is the dropdb itself, not a shell of this script around it. Refused in the main shell.
drop_drill_database() {
  [[ "$BASHPID" != "$$" ]] || { echo 'drop_drill_database runs only under run_bounded' >&2; return 1; }
  admin_env_args=(env PGHOST="$target_host" PGPORT="$target_port")
  [[ "${target_has_password:-false}" == true ]] && admin_env_args+=(PGPASSWORD="$target_password")
  exec env "${admin_env_args[@]}" PGUSER="$target_user" \
    PGDATABASE="${RESTORE_DB_ADMIN_DATABASE:-postgres}" PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
    dropdb -w --force --if-exists "$target_database" >/dev/null 2>&1
}

# p7/sigterm3 Low-3: the cleanup ignores TERM, INT and HUP from its first step on (`trap ''`, inherited by dropdb and rm). Before, a
# signal during the dropdb ran the stop trap once the dropdb was over, which exited 143 / 129 inside the cleanup: the rm of the work
# folder (the restored documents) was skipped and the exit code was no longer the run's. The code is the one decided before the
# cleanup (0, 1, or 143 / 130 / 129). The dropdb is bounded (60 s, run_bounded: past that it is named on stderr and left running).
# p7/sigterm4 Low-2: run once by cleanup_once (scripts/lib/stop-tree.sh) with the status, from the EXIT trap and from the stop traps;
# cleanup_once's first step is the `trap '' TERM INT HUP`.
cleanup() {
  cleanup_status=$1
  set +e
  if [[ "$target_database_created" == true && -n "$target_database" ]]; then
    run_bounded "$dropdb_timeout_seconds" 'restore drill database cleanup (dropdb)' drop_drill_database \
      || echo 'restore drill database cleanup failed; inspect PostgreSQL' >&2
  fi
  [[ -z "$work" ]] || rm -rf -- "$work"
  exit "$cleanup_status"
}
trap 'cleanup_once $?' EXIT
# The trap stops the tree and then exits 143 / 130 / 129, so cleanup runs only after the restore proof has stopped (before, a TERM
# or INT waited for the foreground restore proof to end, and HUP had no trap: the database was dropped while the proof ran on).
install_stop_traps
# p7/sigterm5 item 2: the mktemp runs with the signals only recorded (defer_signals) until its name is in `work`, so a signal is
# never handled in the moment between the folder being made and its name being known; it is handled right after (the stop, then
# the cleanup, which removes the folder).
defer_signals
if ! work=$(mktemp -d "$work_root/kanei-restore-drill-XXXXXX"); then
  work=
  resume_signals
  # the code stays the one set -e gave before (mktemp's 1); mktemp has said why on stderr
  echo 'restore drill work folder could not be created under TMPDIR' >&2
  exit 1
fi
resume_signals
chmod 0700 "$work"
restored_storage="$work/restored-documents"
mkdir -p "$restored_storage"

parse_target_url
# The password lives only in this process environment and its children; no file is written.
[[ "${target_has_password:-false}" == true ]] && export PGPASSWORD="$target_password"
case "$target_database" in
  kanei_restore_drill_*) ;;
  *) echo 'restore drill target must use kanei_restore_drill_' >&2; exit 2 ;;
esac
[[ "$target_database" != *prod* && "$target_database" != *production* ]] || {
  echo 'refusing protected restore drill target' >&2; exit 2;
}
mkdir -p "$(dirname "$DRILL_REPORT")"
chmod 0700 "$(dirname "$DRILL_REPORT")"
admin_env_args=(env PGHOST="$target_host" PGPORT="$target_port")
[[ "${target_has_password:-false}" == true ]] && admin_env_args+=(PGPASSWORD="$target_password")
if ! env "${admin_env_args[@]}" PGUSER="$target_user" \
  PGDATABASE="${RESTORE_DB_ADMIN_DATABASE:-postgres}" PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  dropdb -w --force --if-exists "$target_database"; then
  echo 'could not reset restore drill database' >&2; exit 2;
fi
# Marked before createdb (p7/sigterm2): a signal while createdb runs is handled when it returns, and the cleanup must then drop
# what it may have created (dropdb --if-exists, so a database that was not created changes nothing).
target_database_created=true
if ! env "${admin_env_args[@]}" PGUSER="$target_user" \
  PGDATABASE="${RESTORE_DB_ADMIN_DATABASE:-postgres}" PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  createdb -w --template=template0 --encoding=UTF8 "$target_database"; then
  echo 'could not create restore drill database' >&2; exit 2;
fi

# The restore proof runs as a background job this script waits for (run_job, scripts/lib/stop-tree.sh): the assignments below are
# in its environment as they were for the foreground command.
if ! RESTORE_DATABASE_URL="$RESTORE_DATABASE_URL" \
  RESTORE_TARGET_DB="$target_database" \
  RESTORE_CONFIRM_TOKEN="$RESTORE_CONFIRM_TOKEN" \
  BACKUP_DATABASE_GPG="$BACKUP_DATABASE_GPG" BACKUP_DOCUMENTS_GPG="$BACKUP_DOCUMENTS_GPG" \
  BACKUP_MANIFEST_GPG="$BACKUP_MANIFEST_GPG" \
  RESTORE_GPG_HOMEDIR="$RESTORE_GPG_HOMEDIR" \
  RESTORED_STORAGE_DIR="$restored_storage" \
  RESTORE_SOURCE_STORAGE_DIR="$RESTORE_SOURCE_STORAGE_DIR" \
  RESTORE_REPORT="$DRILL_REPORT" \
  PGHOST="$target_host" PGPORT="$target_port" \
  PGDATABASE="$target_database" PGUSER="$target_user" \
  run_job \
  "$script_dir/restore-verification.sh"; then
  echo 'restore drill failed; report remains for diagnosis' >&2
  exit 1
fi
node --input-type=module - "$DRILL_REPORT" <<'JS'
import { readFile } from 'node:fs/promises';
const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (report.passed !== true || report.schema_preflight?.ok !== true) process.exit(1);
console.log(JSON.stringify({
  passed: report.passed, target: report.target,
  table_rows_match: report.row_count_mismatches.length === 0,
  table_count: report.database.tables,
  document_hashes_checked: report.documents.checked,
  schema_preflight: report.schema_preflight.ok,
  rpo_seconds: report.rpo_seconds, rto_seconds: report.rto_seconds
}));
JS
printf 'restore drill passed: %s\n' "$DRILL_REPORT"
