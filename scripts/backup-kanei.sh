#!/usr/bin/env bash
# Kanei encrypted backup. Operations definitions may enable it with systemd, but
# installation is an explicit operator action outside this repository.
# Required configuration:
#   DATABASE_URL                   database to dump
#   DOCUMENT_STORAGE_DIR           private document root
#   BACKUP_ROOT                    primary encrypted-artifact directory
#   BACKUP_SECONDARY_ROOT          independent local/mounted destination
#   BACKUP_GPG_PUBLIC_KEY          armored recipient key
#   BACKUP_GPG_HOMEDIR             restricted keyring used only for verification
#   BACKUP_VERIFY_DATABASE_URL     isolated database recreated for restore proof
# Optional configuration:
#   BACKUP_STATE_DIR               default: $BACKUP_ROOT/state
#   BACKUP_RETENTION_DAYS          default: 35
#   BACKUP_DAILY_KEEP              default: 7
#   BACKUP_WEEKLY_KEEP             default: 4
#   BACKUP_MIN_FREE_MB             default: 1024
#   BACKUP_ALERT_CMD               command reading "<subject>\n<body>" on stdin. One left running past its limit keeps this
#                                  script's stdout and stderr: a reader of them through a pipe (`| logger`, a cron mail) waits
#                                  until it ends. Close its output in the command (exec >/dev/null 2>&1; …) or run under systemd.
#   BACKUP_DF_CMD                  df-compatible command; test injection only
#   BACKUP_PRUNE_ENABLED           default: true
#   TMPDIR                         private work area for encrypted intermediates; free space is
#                                  checked against BACKUP_MIN_FREE_MB before any work folder is made
#   BACKUP_PGCONNECT_TIMEOUT       libpq connect timeout in seconds; default: 10
#   BACKUP_SNAPSHOT_TIMEOUT        seconds to wait for the exported snapshot; default: 120
#   BACKUP_DROPDB_TIMEOUT_SECONDS  limit of the EXIT cleanup's drop of the verification database; default: 60
#   BACKUP_ALERT_TIMEOUT_SECONDS   limit of each BACKUP_ALERT_CMD run (failure, refusal and success alerts); default: 30
#   BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS  limit of the wait for the snapshot holder to end (then TERM and 5 s more); default: 30
#                                  These three: whole seconds 1-3600 written with 1 to 4 digits (leading zeros count: 0045 is 45,
#                                  00045 is refused); anything else is ignored, the default is used and one line says so on stderr.
#                                  A step past its limit is named on stderr and left running. Raising them, raise the unit's
#                                  TimeoutStopSec too: >= STOP_WAIT + SNAPSHOT_CLOSE + 5 + DROPDB + ALERT + 10 + 35 (default 180 s;
#                                  ops/BACKUP_RESTORE_OPERATIONS.md §11).
#   BACKUP_STOP_WAIT_SECONDS       on SIGTERM/SIGINT (or a failed stage) the script sends TERM to its whole process tree
#                                  (children and their descendants) and waits up to this many whole seconds for that tree
#                                  to end before it exits, so the run lock is free when the script is. Digits only, 0-3600;
#                                  default: 10. 0 = send TERM and do not wait. Anything else (1.5, 10s, abc, a negative or
#                                  larger number) is ignored: the default 10 is used and one line says so on stderr. If part of
#                                  the tree is still running when the time is up, that is written to stderr and the script exits.
#   Signals: TERM (143), INT (130) and HUP (129, e.g. the terminal is closed) stop the whole process tree the same way, whenever they
#   arrive: one that comes while the dump or document pipeline is being started is handled as soon as it has started, and TERM is sent
#   again every half second of the stop wait (a child that got it before its exec did not see it). To stop a run, send TERM (or INT,
#   HUP) once to the script's pid: its trap stops the whole tree and its jobs' groups. SIGKILL cannot be trapped and is not the way:
#   the jobs of this script run in their own process groups, so a SIGKILL to the script (or to its group, kill -- -<pgid>) leaves
#   pg_dump and gpg running. Under systemd the cgroup (KillMode=control-group, the default) stops them; elsewhere a forced stop is
#   by scope (systemd-run --scope) or, for a script started with setsid, by session once its processes are checked (pkill -KILL -s
#   <sid>), see ops/BACKUP_RESTORE_OPERATIONS.md. The EXIT cleanup ignores TERM, INT and HUP (p7/sigterm3 Low-3).
# Exit codes: 2 = refused or failed before/during publication, 3 = backup published
#   but retention cleanup failed (the published set is kept).
# Credentials stay only in child-process environments and are never written to
# disk, printed, or passed as argv.
set -euo pipefail
umask 077

# p7/sigterm3 Low-1: the stop on TERM, INT and HUP is the shared scripts/lib/stop-tree.sh (as for run-restore-drill.sh and
# restore-verification.sh), found next to this script. Without it the script refuses before it touches anything (no state, no
# work folder, no alert): it never runs without its stop.
script_dir=$(cd "$(dirname "$0")" && pwd)
stop_tree_lib="$script_dir/lib/stop-tree.sh"
if [[ ! -f "$stop_tree_lib" || ! -r "$stop_tree_lib" ]]; then
  echo "refused: the shared stop functions are missing: $stop_tree_lib (install the whole scripts/ tree, scripts/lib/ included)" >&2
  exit 2
fi
# shellcheck source=lib/stop-tree.sh
. "$stop_tree_lib"
stop_tree_label='backup process tree'
stop_tree_left_text='they were not handed the run lock, which is free once this script exits'
# p7/sigterm4 Low-4: the limits of the steps of the EXIT cleanup that wait on something outside (scripts/lib/stop-tree.sh
# limit_seconds: 1-3600 whole seconds, otherwise the default and one line on stderr). See ops/BACKUP_RESTORE_OPERATIONS.md for
# what they add up to under systemd (TimeoutStopSec).
dropdb_timeout_seconds=$(limit_seconds BACKUP_DROPDB_TIMEOUT_SECONDS 60)
alert_timeout_seconds=$(limit_seconds BACKUP_ALERT_TIMEOUT_SECONDS 30)
snapshot_close_timeout_seconds=$(limit_seconds BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS 30)

require_env() {
  local name=$1
  [[ -n "${!name:-}" ]] || { echo "required environment variable is missing: ${name}" >&2; exit 2; }
}
for name in DATABASE_URL DOCUMENT_STORAGE_DIR BACKUP_ROOT BACKUP_SECONDARY_ROOT \
  BACKUP_GPG_PUBLIC_KEY BACKUP_GPG_HOMEDIR BACKUP_VERIFY_DATABASE_URL; do
  require_env "$name"
done

# A passwordless URL (CI form) takes its password from PGPASSWORD. Capture it once, before the
# first URL is parsed, so the isolated verification URL sees the same value.
inherited_password=${PGPASSWORD:-}
unset PGPASSWORD

mkdir -p "$BACKUP_ROOT"
chmod 0700 "$BACKUP_ROOT"
state_dir=${BACKUP_STATE_DIR:-$BACKUP_ROOT/state}
mkdir -p "$state_dir"
chmod 0700 "$state_dir"
restore_home=$(pwd)

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
timestamp=$(date -u +%Y%m%d%H%M%S)
work=
failure_tmp="$state_dir/.last-attempt.$$.tmp"
failure_reason='backup failed'
published=false
success_marker_published=false
verify_database_created=false
verify_database=
alert_sent=false
cleanup_status=0
snapshot_pid=
snapshot_in=
refused_quietly=false

protected_name() {
  case "$1" in
    kanei_crm_mvp|kanei_crm_mvp_test|*prod*|*production*) return 0 ;;
    *) return 1 ;;
  esac
}

atomic_state() {
  local target=$1 source=$2
  chmod 0600 "$source"
  mv -f "$source" "$target"
}

write_failure_state() {
  local reason=${1:-backup failed} status=${2:-failed}
  node --input-type=module - "$failure_tmp" "$timestamp" "$started" "$reason" "$status" 9>&- 8>&- <<'JS'
import { writeFile } from 'node:fs/promises';
const [path, timestamp, started, reason, status] = process.argv.slice(2);
await writeFile(path, JSON.stringify({
  status, backup_succeeded: status !== 'failed',
  timestamp, started_at: started, failed_at: new Date().toISOString(), reason
}, null, 2) + '\n');
JS
  atomic_state "$state_dir/last-attempt.json" "$failure_tmp"
}

# p7/sigterm4 Medium-1: run only as run_bounded's child (a subshell), and it ends by exec'ing the alert command. The subshell holds
# the copy of the run lock fd that bash keeps above fd 10 for the `9>&-` of the run_bounded call (close-on-exec): a subshell that
# only forked and waited kept it, so an alert left past its limit held the run lock after the script had ended. With exec, the
# process left is the alert command itself, and the copy is closed. The text goes in by a here-string (no helper process that
# could hold the copy while it writes). Called in the script's own shell it would replace the script: refused.
run_alert_command() {
  [[ "$BASHPID" != "$$" ]] || { echo 'run_alert_command runs only under run_bounded' >&2; return 1; }
  exec bash -c -- "$BACKUP_ALERT_CMD" 9>&- 8>&- <<< "$1"$'\n'"$2"
}

# p7/sigterm3 Low-3: the alert command is bounded (30 s, run_bounded): it runs mostly in the EXIT cleanup, which ignores TERM (and so
# does the command it starts), and an alert that hangs (a mail relay that does not answer) must not keep the run for ever.
send_alert() {
  local subject=$1 body=$2
  [[ -n "${BACKUP_ALERT_CMD:-}" ]] || return 0
  if run_bounded "$alert_timeout_seconds" 'backup alert command' run_alert_command "$subject" "$body" 9>&- 8>&-; then
    alert_sent=true
  else
    echo 'backup alert command failed; state and operator log still record the result' >&2
  fi
}

# p7/sigterm4 Medium-1: as run_alert_command, run only as run_bounded's child and ends by exec'ing dropdb (env execs it in turn), so a
# dropdb left past its limit is the process named on stderr and holds no copy of the run lock fd.
drop_verify_database() {
  [[ "$BASHPID" != "$$" ]] || { echo 'drop_verify_database runs only under run_bounded' >&2; return 1; }
  exec env PGHOST="$verify_host" PGPORT="$verify_port" \
    PGUSER="$verify_user" PGDATABASE="${BACKUP_VERIFY_ADMIN_DATABASE:-postgres}" \
    PGPASSWORD="$verify_password" \
    PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
    dropdb -w --force --if-exists "$verify_database" 9>&- 8>&- \
      >/dev/null 2>&1
}

# p7/sigterm3 Low-3: bounded (60 s, BACKUP_DROPDB_TIMEOUT_SECONDS; scripts/lib/stop-tree.sh run_bounded; the cleanup ignores TERM, so a
# dropdb that hangs would otherwise keep the run, and its lock, for ever). The process left past the limit is the dropdb itself
# (drop_verify_database execs it, p7/sigterm4 Medium-1) and holds no lock fd (9>&- 8>&-, and no subshell that kept a copy), so it does
# not block the next run's lock. It still holds the DROP of the verification database: see ops/BACKUP_RESTORE_OPERATIONS.md.
cleanup_verify_database() {
  [[ -n "$verify_database" && "$verify_database_created" == true ]] || return 0
  run_bounded "$dropdb_timeout_seconds" 'isolated verification database cleanup (dropdb)' drop_verify_database 9>&- 8>&- \
    || echo 'isolated verification database cleanup failed; inspect PostgreSQL' >&2
}

# The stop itself (stop_tree: TERM to the whole tree and to the processes of this script's running jobs' groups, TERM again every
# half second, the bounded wait, the tree and the groups read once more before it returns) and the recording of a signal while a
# job is being started (defer_signals / resume_signals) are the shared functions of scripts/lib/stop-tree.sh (sourced at the top).
# p7/sigterm4 Low-2: no `exit` here: the cleanup is run at once (cleanup_once, scripts/lib/stop-tree.sh), so a signal that comes as
# the script ends, before the EXIT trap has reached its first step, still gets the whole cleanup.
# p7/sigterm4 Low-3: the first step records the other signals only (record_late_signals): the code and failure_reason stay the first
# signal's, and a second signal during the stop wait no longer runs a stop of its own inside this one.
on_signal() {
  record_late_signals
  local code=$1 signal=$2
  failure_reason="terminated by ${signal}"
  stop_tree
  cleanup_once "$code"
}

close_snapshot() {
  # Closing the holder's stdin makes it ROLLBACK and disconnect; no idle-in-transaction session stays.
  if [[ -n "$snapshot_in" ]]; then
    eval "exec ${snapshot_in}>&-" 2>/dev/null
    snapshot_in=
  fi
  if [[ -n "$snapshot_pid" ]]; then
    # p7/sigterm3 Low-3: bounded. It ends once it has read the end of its stdin, but one stuck in a query (or connecting) would not:
    # 30 s (BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS), then one TERM (the stop's signal) and 5 s more; still running then, it is named on
    # stderr and left (no KILL).
    if ! wait_bounded "$snapshot_pid" "$snapshot_close_timeout_seconds" && kill -0 "$snapshot_pid" 2>/dev/null; then
      kill -TERM "$snapshot_pid" 2>/dev/null || true
      if ! wait_bounded "$snapshot_pid" 5 && kill -0 "$snapshot_pid" 2>/dev/null; then
        echo "source snapshot holder still running 5s after TERM (pid ${snapshot_pid}); it was left running" >&2
      fi
    fi
    forget_job_group "$snapshot_pid"
    snapshot_pid=
  fi
}

# p7/sigterm3 Low-3: the cleanup ignores TERM, INT and HUP from its first step on (`trap ''`, inherited by what it starts). Before, a
# second signal during it (its dropdb, the failure record, the alert) ran on_signal once that step was over, which exited inside the
# cleanup: the removal of the work folder and the alert were skipped and the exit code changed. The code is the one decided before
# the cleanup (2, 3, 143 / 130 / 129); failure_reason keeps the first signal. The steps that wait on something outside are bounded:
# the snapshot holder 30 s (+5 s after a TERM), the verification database drop 60 s, the alert command 30 s, the keyring agent stop 10 s.
# p7/sigterm4 Low-2: run by cleanup_once (scripts/lib/stop-tree.sh) with the status: from the EXIT trap and from the signal traps,
# once. cleanup_once's first step is the `trap '' TERM INT HUP`.
cleanup() {
  cleanup_status=$1
  set +e
  # A run refused because another run owns the shared TMPDIR changes nothing: no state, no artifacts, no alert.
  [[ "$refused_quietly" == true ]] && exit "$cleanup_status"
  close_snapshot
  cleanup_verify_database
  if (( cleanup_status != 0 )); then
    if [[ "$published" == false ]]; then
      write_failure_state "$failure_reason" failed
      # Remove only this run's exact final names and partial names.
      rm -f -- \
        "$BACKUP_ROOT/kanei-database-${timestamp}.dump.gpg" \
        "$BACKUP_ROOT/kanei-documents-${timestamp}.tar.gpg" \
        "$BACKUP_ROOT/kanei-manifest-${timestamp}.json.gpg" \
        "$BACKUP_SECONDARY_ROOT/.kanei-database-${timestamp}.dump.gpg.partial" \
        "$BACKUP_SECONDARY_ROOT/.kanei-documents-${timestamp}.tar.gpg.partial" \
        "$BACKUP_SECONDARY_ROOT/.kanei-manifest-${timestamp}.json.gpg.partial" \
        "$BACKUP_SECONDARY_ROOT/kanei-database-${timestamp}.dump.gpg" \
        "$BACKUP_SECONDARY_ROOT/kanei-documents-${timestamp}.tar.gpg" \
        "$BACKUP_SECONDARY_ROOT/kanei-manifest-${timestamp}.json.gpg"
    elif [[ "$success_marker_published" == true ]]; then
      write_failure_state "$failure_reason" retention_cleanup_failed
    else
      write_failure_state "$failure_reason" publication_cleanup_failed
    fi
  fi
  [[ -z "$work" ]] || rm -rf -- "$work"
  rm -f -- "$failure_tmp"
  if (( cleanup_status != 0 )) && [[ "$alert_sent" == false ]]; then
    if [[ "$published" == true && "$success_marker_published" == true ]]; then
      send_alert "KANEI backup RETENTION FAILED ${timestamp}" \
        "result: backup succeeded and published; retention cleanup failed; published set was retained; reason: ${failure_reason}; inspect operator logs"
    else
      send_alert "KANEI backup FAILED ${timestamp}" \
        "result: failure; no new success marker was written; reason: ${failure_reason}; inspect operator logs"
    fi
  fi
  # The keyring's gpg-agent (started by the round trip or the restore proof) would outlive the run when it is not started by systemd
  # (fix3 L-2). Stop it, whichever way the run ended; a missing gpgconf or an agent that is not running changes nothing. Bounded (10 s).
  gpgconf --homedir "$BACKUP_GPG_HOMEDIR" --kill gpg-agent >/dev/null 2>&1 9>&- 8>&- &
  agent_stop_pid=$!
  if ! wait_bounded "$agent_stop_pid" 10 && kill -0 "$agent_stop_pid" 2>/dev/null; then
    echo "keyring gpg-agent stop still running after 10s (pid ${agent_stop_pid}); it was left running" >&2
  fi
  cd "$restore_home"
  exit "$cleanup_status"
}
# Prevent overlapping daily runs. The lock is taken before anything else is
# touched: a refused run changes no state file, work folder, or destination.
# A lock file that is a symbolic link would be followed by the redirection and its target truncated (a key file, a
# dump). Refuse a link before opening anything. The checks and the open are not one step, so the open itself cannot
# change anything either (L-2): a missing lock file is created with noclobber (O_EXCL, which never follows a symbolic
# link), the lock is then opened READ-ONLY (no create, no truncate; flock works on a read-only descriptor), and what was
# opened must be the very regular file now at the path (same device and inode), or the run is refused.
lock_fd_matches_path() {
  local fd=$1 lock_path=$2 opened at_path
  opened=$(stat -L -c '%d:%i:%F' "/proc/self/fd/$fd" 2>/dev/null) || return 1
  at_path=$(stat -c '%d:%i:%F' -- "$lock_path" 2>/dev/null) || return 1
  [[ "$opened" == "$at_path" && "$opened" == *:regular* ]]
}
# The lock is opened read-only, so in a shared sticky folder (TMPDIR=/tmp) a lock file made by ANOTHER user opens too, and if
# that user keeps it flocked every run would be refused as "another backup is using this TMPDIR" with nothing recorded (L-A).
# What was opened must belong to this user; a foreign one is refused like the other lock refusals.
lock_fd_owned_by_me() {
  local owner
  owner=$(stat -L -c '%u' "/proc/self/fd/$1" 2>/dev/null) || return 1
  [[ "$owner" == "$(id -u)" ]]
}
# A refusal because of what is at the run lock path (fix3 L-1) is not a normal overlap: someone has to look. It is written to
# stderr and sent to BACKUP_ALERT_CMD once. last-attempt.json is NOT written: this run does not hold the run lock, so it could
# overwrite the record of the run that does. "another backup is already running" stays as it was (stderr only).
refuse_run_lock() {
  local reason=$1
  echo "$reason" >&2
  send_alert "KANEI backup FAILED ${timestamp}" \
    "result: refused at the run lock; nothing was changed and last-attempt.json was not written; reason: ${reason}; inspect operator logs"
  exit 2
}
if [[ -L "$state_dir/backup.lock" ]]; then
  refuse_run_lock "refused: $state_dir/backup.lock is a symbolic link"
fi
# Something other than a regular file (a directory, a FIFO) at the lock path is refused the same way (L-3).
if [[ -e "$state_dir/backup.lock" && ! -f "$state_dir/backup.lock" ]]; then
  refuse_run_lock "refused: $state_dir/backup.lock is not a regular file"
fi
[[ -e "$state_dir/backup.lock" ]] || ( set -o noclobber; : > "$state_dir/backup.lock" ) 2>/dev/null || true
# A failed open (a lock file this user cannot read, e.g. mode 0200) is not a race and is reported as what it is (L-B).
if ! { exec 9<"$state_dir/backup.lock"; } 2>/dev/null; then
  refuse_run_lock "refused: $state_dir/backup.lock could not be opened for reading"
fi
if ! lock_fd_matches_path 9 "$state_dir/backup.lock"; then
  refuse_run_lock "refused: $state_dir/backup.lock changed while it was opened"
fi
if ! lock_fd_owned_by_me 9; then
  refuse_run_lock "refused: $state_dir/backup.lock is owned by another user"
fi
if ! flock -n 9; then
  echo 'another backup is already running' >&2
  exit 2
fi

trap 'cleanup_once $?' EXIT
trap 'on_signal 143 SIGTERM' TERM
trap 'on_signal 130 SIGINT' INT
trap 'on_signal 129 SIGHUP' HUP

# TMPDIR must be an existing, writable directory (create it once: install -d -m 0700 <dir>).
tmp_root=${TMPDIR:-/tmp}
if [[ ! -d "$tmp_root" || ! -w "$tmp_root" ]]; then
  failure_reason="TMPDIR is not a usable directory: $tmp_root"
  { echo "$failure_reason" >&2; exit 2; }
fi
# The schema preflight (tsx) opens a unix socket under TMPDIR; refuse a path that cannot fit before any work.
preflight_tmp=${KANEI_PREFLIGHT_TMPDIR:-$tmp_root}
if (( ${#preflight_tmp} > 60 )); then
  failure_reason='TMPDIR is too long for the schema preflight tool (unix socket limit); use a shorter existing directory in TMPDIR or KANEI_PREFLIGHT_TMPDIR'
  { echo "$failure_reason" >&2; exit 2; }
fi
# The sweep below removes stale work folders in TMPDIR, so TMPDIR needs its own lock: two runs with
# different state folders but the same TMPDIR must not delete each other's work folders.
if [[ -L "$tmp_root/.kanei-backup-tmp.lock" ]]; then
  failure_reason="refused: $tmp_root/.kanei-backup-tmp.lock is a symbolic link"
  { echo "$failure_reason" >&2; exit 2; }
fi
if [[ -e "$tmp_root/.kanei-backup-tmp.lock" && ! -f "$tmp_root/.kanei-backup-tmp.lock" ]]; then
  failure_reason="refused: $tmp_root/.kanei-backup-tmp.lock is not a regular file"
  { echo "$failure_reason" >&2; exit 2; }
fi
[[ -e "$tmp_root/.kanei-backup-tmp.lock" ]] || ( set -o noclobber; : > "$tmp_root/.kanei-backup-tmp.lock" ) 2>/dev/null || true
if ! { exec 8<"$tmp_root/.kanei-backup-tmp.lock"; } 2>/dev/null; then
  failure_reason="refused: $tmp_root/.kanei-backup-tmp.lock could not be opened for reading"
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! lock_fd_matches_path 8 "$tmp_root/.kanei-backup-tmp.lock"; then
  failure_reason="refused: $tmp_root/.kanei-backup-tmp.lock changed while it was opened"
  { echo "$failure_reason" >&2; exit 2; }
fi
# Checked before the flock, so a foreign lock is never mistaken for another run of this user (that one stays quiet).
if ! lock_fd_owned_by_me 8; then
  failure_reason="refused: $tmp_root/.kanei-backup-tmp.lock is owned by another user"
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! flock -n 8; then
  refused_quietly=true
  echo 'another backup is using this TMPDIR' >&2
  exit 2
fi

if ! mkdir -p "$BACKUP_SECONDARY_ROOT" || ! chmod 0700 "$BACKUP_SECONDARY_ROOT"; then
  failure_reason='secondary backup destination is unavailable'
  { echo "$failure_reason" >&2; exit 2; }
fi

# Only the lock holder may clean SIGKILL residue. Remove only this operator's
# stale work directories whose exact backup-generated names validate.
for stale_dir in "${TMPDIR:-/tmp}"/kanei-backup-work-*.??????; do
  [[ -d "$stale_dir" ]] || continue
  stale_name=$(basename "$stale_dir")
  [[ "$stale_name" =~ ^kanei-backup-work-[0-9]{14}\.[A-Za-z0-9]{6}$ ]] || continue
  [[ $(stat -c %u "$stale_dir") == "$(id -u)" ]] || continue
  rm -rf -- "$stale_dir"
done

[[ -d "$DOCUMENT_STORAGE_DIR" ]] || { failure_reason='DOCUMENT_STORAGE_DIR is not a directory'; { echo "$failure_reason" >&2; exit 2; }; }
[[ -r "$BACKUP_GPG_PUBLIC_KEY" ]] || { failure_reason='BACKUP_GPG_PUBLIC_KEY is not readable'; { echo "$failure_reason" >&2; exit 2; }; }
[[ -d "$BACKUP_GPG_HOMEDIR" ]] || { failure_reason='BACKUP_GPG_HOMEDIR is not a directory'; { echo "$failure_reason" >&2; exit 2; }; }
# fix6 Low-1: --no-options keeps gpg from reading the keyring's gpg.conf, but the gpg-agent that gpg starts read the keyring's own
# gpg-agent.conf: log-file + debug-level guru there wrote the secret key's values and the session keys to that file, and
# pinentry-program made a decryption wait for that program. An agent already running is used as it is. So, now that this run holds
# the lock: stop the agent of THIS keyring only (gpgconf --homedir; a parallel run has a keyring of its own, §11), wait until it no
# longer answers, and name --agent-program '<gpg-agent>|--no-options' on every gpg, so the agent any of them starts (here or in the
# restore proof, which does the same) reads no gpg-agent.conf. scdaemon and dirmngr are not started by these gpg calls (no card,
# no key server), so their scdaemon.conf / dirmngr.conf are not read.
stop_keyring_agent() {
  local home=$1 tenth answer
  gpgconf --homedir "$home" --kill gpg-agent >/dev/null 2>&1 9>&- 8>&- || return 1
  for (( tenth = 0; tenth < 50; tenth += 1 )); do
    answer=$(gpg-connect-agent --homedir "$home" --no-autostart 'GETINFO pid' /bye 2>/dev/null 9>&- 8>&-) || answer=
    [[ $'\n'"$answer" == *$'\n''D '* ]] || return 0
    sleep 0.1
  done
  return 1
}
keyring_agent_program=$(command -v gpg-agent 2>/dev/null) || keyring_agent_program=
if [[ "$keyring_agent_program" != /* || "$keyring_agent_program" == *'|'* ]]; then
  failure_reason='gpg-agent was not found as an absolute path without "|" (needed to start the keyring agent with --no-options)'
  { echo "$failure_reason" >&2; exit 2; }
fi
keyring_agent_option="${keyring_agent_program}|--no-options"
if ! stop_keyring_agent "$BACKUP_GPG_HOMEDIR"; then
  failure_reason='the gpg-agent of BACKUP_GPG_HOMEDIR could not be stopped before the run'
  { echo "$failure_reason" >&2; exit 2; }
fi
# gpg --list-secret-keys ends with rc 0 on a keyring that holds no secret key, so look for a secret-key record ("sec") in the
# machine-readable listing instead of trusting the exit code (seven-accept1 L-3).
secret_key_listing=$(gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --batch --quiet --with-colons --list-secret-keys 2>/dev/null 9>&- 8>&-) || secret_key_listing=
if ! grep -q '^sec:' <<< "$secret_key_listing"; then
  failure_reason='verification keyring has no secret key'
  { echo "$failure_reason" >&2; exit 2; }
fi
unset secret_key_listing
# A secret key alone does not prove this keyring can restore what this run will write (L-E): the encryption subkey's secret may be
# missing (ssb#), the secret may belong to another key, or BACKUP_GPG_PUBLIC_KEY may have no usable encryption key (sign-only,
# expired, revoked). So, before the verification database is touched, one short text is encrypted to BACKUP_GPG_PUBLIC_KEY the way
# the backup is (dump, documents and manifest: the same --no-options, --homedir, --trust-model, --recipient-file and --no-encrypt-to), and decrypted
# with this keyring the way the restore proof does. Ciphertext and text stay in pipes and variables: nothing of the round trip is
# written to a file. Every gpg of this script names --homedir "$BACKUP_GPG_HOMEDIR": the runner's ~/.gnupg / GNUPGHOME and their
# gpg.conf are never used (under ProtectHome=true that home cannot even be created; an encrypt-to there would add a recipient).
# The keyring's OWN gpg.conf is not read either: every gpg here (and in restore-verification.sh) names --no-options (fix5 Low-A),
# so a recipient / hidden-recipient / recipient-file / hidden-recipient-file / symmetric + passphrase there adds no recipient and
# no password, and show-session-key / override-session-key there change no decryption. The encryptions keep --no-encrypt-to too
# (fix4 Low-1). Everything gpg needs is named on the command line (--homedir, --batch, --trust-model always, --recipient-file).
keyring_probe="kanei backup keyring probe ${timestamp} $$"
if ! keyring_probe_cipher=$(printf '%s\n' "$keyring_probe" | gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --batch --quiet --yes \
    --trust-model always --no-encrypt-to --armor --recipient-file "$BACKUP_GPG_PUBLIC_KEY" --encrypt 2>/dev/null 9>&- 8>&-) \
  || [[ -z "$keyring_probe_cipher" ]]; then
  failure_reason='BACKUP_GPG_PUBLIC_KEY cannot encrypt a test message (no usable encryption key: missing, expired or revoked)'
  { echo "$failure_reason" >&2; exit 2; }
fi
# fix7 L-1: the --no-options agent reads no pinentry-program, but it still runs the default pinentry (pinentry-curses) when this gpg
# has a terminal (GPG_TTY or a ttyname): run from a terminal with a passphrase key, the round trip waited for someone to type.
# --pinentry-mode error makes the agent refuse at once instead, so the run ends with the reason below. Only the decryption needs
# it: the secret-key listing and the encryptions never ask the agent for a passphrase (public-key encryption uses no secret key).
if ! keyring_probe_plain=$(printf '%s\n' "$keyring_probe_cipher" | gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --pinentry-mode error --batch --quiet \
    --decrypt 2>/dev/null 9>&- 8>&-) \
  || [[ "$keyring_probe_plain" != "$keyring_probe" ]]; then
  failure_reason='verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY'
  { echo "$failure_reason" >&2; exit 2; }
fi
unset keyring_probe keyring_probe_cipher keyring_probe_plain
retention_days=${BACKUP_RETENTION_DAYS:-35}
daily_keep=${BACKUP_DAILY_KEEP:-7}
weekly_keep=${BACKUP_WEEKLY_KEEP:-4}
minimum_free_mb=${BACKUP_MIN_FREE_MB:-1024}
[[ "$retention_days" =~ ^[0-9]+$ && "$daily_keep" =~ ^[0-9]+$ && "$weekly_keep" =~ ^[0-9]+$ ]] || {
  failure_reason='retention values must be non-negative integers'; { echo "$failure_reason" >&2; exit 2; }
}
(( daily_keep > 0 || weekly_keep > 0 )) || {
  failure_reason='at least one daily or weekly backup must be retained'; { echo "$failure_reason" >&2; exit 2; }
}
[[ "$minimum_free_mb" =~ ^[0-9]+$ ]] || { failure_reason='BACKUP_MIN_FREE_MB must be an integer'; { echo "$failure_reason" >&2; exit 2; }; }

check_space() {
  local path=$1 df_cmd=${BACKUP_DF_CMD:-df} available_kb
  available_kb=$("$df_cmd" -P "$path" | awk 'NR==2 {print $4}')
  [[ "$available_kb" =~ ^[0-9]+$ ]] || { failure_reason='free-space inspection failed'; { echo "$failure_reason" >&2; exit 2; }; }
  (( available_kb / 1024 >= minimum_free_mb )) || {
    failure_reason="insufficient free space at $path (required ${minimum_free_mb} MB)"
    { echo "$failure_reason" >&2; exit 2; }
  }
}
check_space "$BACKUP_ROOT"
check_space "$BACKUP_SECONDARY_ROOT"
# The work area holds the encrypted intermediates: check it before creating anything in it.
check_space "${TMPDIR:-/tmp}"

if ! work=$(mktemp -d "${TMPDIR:-/tmp}/kanei-backup-work-${timestamp}.XXXXXX"); then
  work=
  failure_reason='work directory could not be created under TMPDIR'
  { echo "$failure_reason" >&2; exit 2; }
fi
chmod 0700 "$work"
restored_docs="$work/restored-documents"
mkdir -p "$restored_docs"
state_tmp="$work/state.json"
success_tmp="$work/success.json"

# Parse the primary database connection without exposing the URL or password.
parse_url() {
  local url_name=$1
  local output_var=$2 output
  output=$(DATABASE_URL_NAME="$url_name" node --input-type=module 9>&- 8>&- <<'JS'
let url;
try {
  url = new URL(process.env[process.env.DATABASE_URL_NAME ?? '']);
  if (!url.hostname || !url.pathname.slice(1)) throw new Error('missing host or database');
} catch {
  console.error('DATABASE_URL is invalid; connection details were not printed');
  process.exit(2);
}
const connection = [
  url.hostname, url.port || '5432', decodeURIComponent(url.pathname.slice(1)),
  decodeURIComponent(url.username || ''), Boolean(url.password), decodeURIComponent(url.password || '')
].join('\t') + '\n';
process.stdout.write(connection);
JS
) || {
    failure_reason='database URL is invalid'
    { echo "$failure_reason" >&2; exit 2; }
  }
  printf -v "$output_var" '%s' "$output"
}
parse_url DATABASE_URL primary_connection
IFS=$'\t' read -r connection_host connection_port connection_database connection_user connection_has_password connection_password <<< "$primary_connection"
if [[ "${connection_has_password:-false}" != true ]]; then
  connection_password=$inherited_password
fi

# Recreate only an explicitly configured isolated verification database.
parse_url BACKUP_VERIFY_DATABASE_URL verify_connection
IFS=$'\t' read -r verify_host verify_port verify_database verify_user verify_has_password verify_password <<< "$verify_connection"
if [[ "${verify_has_password:-false}" != true ]]; then
  verify_password=$inherited_password
fi
if protected_name "$verify_database" || [[ "$verify_database" != kanei_backup_verify_* ]]; then
  failure_reason='restore verification target must be a kanei_backup_verify_ scratch database'
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! env PGHOST="$verify_host" PGPORT="$verify_port" \
  PGUSER="$verify_user" PGPASSWORD="$verify_password" PGDATABASE="${BACKUP_VERIFY_ADMIN_DATABASE:-postgres}" \
  PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  dropdb -w --force --if-exists "$verify_database" 9>&- 8>&-; then
  failure_reason='could not reset isolated restore verification database'
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! env PGHOST="$verify_host" PGPORT="$verify_port" \
  PGUSER="$verify_user" PGPASSWORD="$verify_password" PGDATABASE="${BACKUP_VERIFY_ADMIN_DATABASE:-postgres}" \
  PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  createdb -w --template=template0 --encoding=UTF8 "$verify_database" 9>&- 8>&-; then
  failure_reason='could not create isolated restore verification database'
  { echo "$failure_reason" >&2; exit 2; }
fi
verify_database_created=true
echo 'backup stage: verify database prepared'

# Create and encrypt artifacts in private temporary storage. No plaintext dump,
# tar, or connection file reaches either backup destination.
echo 'backup stage: client compatibility'
pg_dump_cmd=${PG_DUMP_CMD:-pg_dump}
if ! client_version_output=$("$pg_dump_cmd" --version 9>&- 8>&-); then
  failure_reason='pg_dump client version inspection failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
client_major=$(printf '%s\n' "$client_version_output" | awk '{split($3, version, "."); print version[1]}')
server_major=$(env PGHOST="$connection_host" PGPORT="$connection_port" PGDATABASE="$connection_database" \
  PGUSER="$connection_user" PGPASSWORD="$connection_password" \
  PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  psql -w --tuples-only --no-align -c 'show server_version_num' 9>&- 8>&- | awk '{printf "%d\n", int($1/10000)}')
if [[ ! "$client_major" =~ ^[0-9]+$ || ! "$server_major" =~ ^[0-9]+$ || "$client_major" -lt "$server_major" ]]; then
  failure_reason='pg_dump client is older than PostgreSQL server'
  { echo "$failure_reason" >&2; exit 2; }
fi
echo 'backup stage: database snapshot'
# One REPEATABLE READ transaction exports a snapshot, counts every table inside
# it, and stays open (stdin held by this script) until pg_dump has used the same
# snapshot. Counts and dump therefore describe the same instant. EOF on stdin,
# SIGTERM, or this script dying all end with ROLLBACK and a closed connection.
snapshot_js=$(cat <<'JS'
import { writeFile } from 'node:fs/promises';
import pg from 'pg';
const client = new pg.Client();
let finished = false;
const finish = async (code) => {
  if (finished) return;
  finished = true;
  try { await client.query('ROLLBACK'); } catch { /* connection may already be gone */ }
  try { await client.end(); } catch { /* ignore */ }
  process.exit(code);
};
process.on('SIGTERM', () => finish(143));
process.on('SIGINT', () => finish(130));
client.on('error', () => process.exit(1));
try {
  await client.connect();
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const snapshot = (await client.query('select pg_export_snapshot() as id')).rows[0].id;
  const names = (await client.query("select quote_ident(table_name) as quoted_name, table_name from information_schema.tables where table_schema='public' order by table_name")).rows;
  const rows = {};
  for (const name of names) {
    rows[name.table_name] = Number((await client.query(`select count(*)::bigint as value from ${name.quoted_name}`)).rows[0].value);
  }
  await writeFile(process.argv[1], JSON.stringify(rows, null, 2) + '\n', { mode: 0o600 });
  process.stdout.write(`snapshot ${snapshot}\n`);
} catch {
  console.error('source snapshot or row counting failed');
  await finish(1);
}
process.stdin.resume();
await new Promise(resolve => process.stdin.once('end', resolve));
await finish(0);
JS
)
db_gpg="$work/database.dump.gpg"
docs_gpg="$work/documents.tar.gpg"
manifest="$work/MANIFEST.json"
expected_rows_file="$work/expected-table-rows.json"
# Each background job below is started with job control on, so it gets its OWN process group (its leader is a child of this
# script, never this script's group): the /proc-less fallback in stop_tree can then stop a whole job, pipeline members and
# coproc descendants alike, with one signal to that group. Each job's group is remembered while it runs (remember_job_group, and
# forget_job_group once its `wait` has returned), so the stop also reaches a process of the job that has left the tree (its parent
# ended at the TERM after forking it: p7-sigterm2-accept Low-1).
# p7/sigterm5 item 1: the coproc's shell EXECs the holder (env execs node in turn), so SNAPSHOT_PID is node itself. Before, bash
# 5.1 forked node and waited in a shell of this script around it: that shell held the run lock fd 9 (the `9>&- 8>&-` was on node
# only), close_snapshot's TERM reached only that shell (it ended, node did not get the TERM and kept running, its stdin still open
# when a copy of the write end was held elsewhere), and the "still running 5s after TERM (pid …)" line named the shell, or never
# came. With exec, the TERM, the wait and the pid on stderr are node's, and no process of the coproc holds fd 9 or 8.
set -m
coproc SNAPSHOT {
  exec env PGHOST="$connection_host" PGPORT="$connection_port" PGDATABASE="$connection_database" \
    PGUSER="$connection_user" PGPASSWORD="$connection_password" \
    PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
    node --input-type=module -e "$snapshot_js" "$expected_rows_file" 9>&- 8>&-
}
set +m
snapshot_pid=$SNAPSHOT_PID
remember_job_group "$snapshot_pid"
snapshot_in=${SNAPSHOT[1]}
snapshot_line=
if ! IFS= read -r -t "${BACKUP_SNAPSHOT_TIMEOUT:-120}" -u "${SNAPSHOT[0]}" snapshot_line \
  || [[ ! "$snapshot_line" =~ ^snapshot\ [0-9A-Fa-f-]+$ ]]; then
  failure_reason='source snapshot or row counting failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
snapshot_id=${snapshot_line#snapshot }
echo 'backup stage: database dump and encryption'
# A signal during the start of the pipeline is handled once both members exist (defer_signals above).
defer_signals
set -m
env PGHOST="$connection_host" PGPORT="$connection_port" \
  PGUSER="$connection_user" PGPASSWORD="$connection_password" \
  PGCONNECT_TIMEOUT="${BACKUP_PGCONNECT_TIMEOUT:-10}" \
  "$pg_dump_cmd" -w --format=custom --snapshot="$snapshot_id" "$connection_database" 9>&- 8>&- \
  | gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --batch --yes --trust-model always --no-encrypt-to --recipient-file "$BACKUP_GPG_PUBLIC_KEY" \
    --output "$db_gpg" --encrypt 9>&- 8>&- &
dump_pipeline_pid=$!
set +m
remember_job_group "$dump_pipeline_pid"
resume_signals
if ! wait "$dump_pipeline_pid"; then
  stop_tree
  failure_reason='pg_dump or database encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
forget_job_group "$dump_pipeline_pid"
close_snapshot
[[ -s "$db_gpg" ]] || { failure_reason='encrypted database segment is empty'; { echo "$failure_reason" >&2; exit 2; }; }

echo 'backup stage: document archive and encryption'
defer_signals
set -m
tar --create --directory="$DOCUMENT_STORAGE_DIR" --numeric-owner . 9>&- 8>&- \
  | gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --batch --yes --trust-model always --no-encrypt-to --recipient-file "$BACKUP_GPG_PUBLIC_KEY" \
    --output "$docs_gpg" --encrypt 9>&- 8>&- &
docs_pipeline_pid=$!
set +m
remember_job_group "$docs_pipeline_pid"
resume_signals
if ! wait "$docs_pipeline_pid"; then
  stop_tree
  failure_reason='document archive or encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
forget_job_group "$docs_pipeline_pid"
[[ -s "$docs_gpg" ]] || { failure_reason='encrypted document segment is empty'; { echo "$failure_reason" >&2; exit 2; }; }
echo 'backup stage: manifest'
db_sha=$(sha256sum "$db_gpg" | awk '{print $1}')
docs_sha=$(sha256sum "$docs_gpg" | awk '{print $1}')
cat > "$manifest" <<JSON
{
  "backup_started_at": "${started}",
  "backup_completed_at": "$(date -u +%Y-%m-%dT%H:%M:%SZ)",
  "database": {"format":"pg_dump/custom encrypted stream","sha256_encrypted":"${db_sha}"},
  "document_storage": {"archive":"documents.tar.gpg","sha256_encrypted":"${docs_sha}"},
  "table_rows": $(cat "$expected_rows_file"),
  "retention_days": ${retention_days},
  "encrypted": true,
  "plaintext_intermediates": false
}
JSON
chmod 0600 "$manifest"
if ! gpg --no-options --homedir "$BACKUP_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --batch --yes --trust-model always --no-encrypt-to \
  --recipient-file "$BACKUP_GPG_PUBLIC_KEY" --output "$work/manifest.json.gpg" --encrypt "$manifest" 9>&- 8>&-; then
  failure_reason='manifest encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi

# The restore proof uses the fresh bytes before publication. A failed copy or
# failed restore therefore never reaches either success destination (script_dir: set at the top).
restore_script=${BACKUP_RESTORE_SCRIPT:-$script_dir/restore-verification.sh}
[[ -x "$restore_script" ]] || { failure_reason='restore verification script is missing'; { echo "$failure_reason" >&2; exit 2; }; }
restore_report="$state_dir/restore-${timestamp}.json"
schema_report="$work/schema-preflight.json"
echo 'backup stage: isolated restore verification'
# p7/sigterm2 Low-4: the restore proof is a background job this script waits for, like the pipelines above. In the foreground, a
# TERM, INT or HUP to this script alone waited until the whole restore proof had ended (bash runs a trap only after the foreground
# command); during `wait` the trap runs at once and stops the restore proof's tree. Its own group (set -m), and a signal during its
# start only recorded (defer_signals), as for the pipelines.
defer_signals
set -m
RESTORE_DATABASE_URL="$BACKUP_VERIFY_DATABASE_URL" \
  RESTORE_TARGET_DB="$verify_database" \
  RESTORE_CONFIRM_TOKEN='kanei-restore-confirm-20261119' \
  BACKUP_DATABASE_GPG="$db_gpg" BACKUP_DOCUMENTS_GPG="$docs_gpg" \
  RESTORE_GPG_HOMEDIR="$BACKUP_GPG_HOMEDIR" \
  RESTORED_STORAGE_DIR="$restored_docs" RESTORE_SOURCE_STORAGE_DIR="$DOCUMENT_STORAGE_DIR" \
  RESTORE_REPORT="$restore_report" RESTORE_SCHEMA_REPORT="$schema_report" \
  BACKUP_MANIFEST_GPG="$work/manifest.json.gpg" \
  PGPASSWORD="$verify_password" PGHOST="$verify_host" PGPORT="$verify_port" \
  PGDATABASE="$verify_database" PGUSER="$verify_user" \
  "$restore_script" 9>&- 8>&- &
restore_job_pid=$!
set +m
remember_job_group "$restore_job_pid"
resume_signals
if ! wait "$restore_job_pid"; then
  failure_reason='isolated restore verification failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
forget_job_group "$restore_job_pid"
# fail-closed if schema-preflight verification did not produce a passing report
if ! node --input-type=module - "$schema_report" 9>&- 8>&- <<'JS'
import { readFile } from 'node:fs/promises';
const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (report.ok !== true) process.exit(1);
JS
then
  failure_reason='schema preflight report did not pass'
  { echo "$failure_reason" >&2; exit 2; }
fi

# Stage in the secondary first, verify byte hashes, then publish both sides.
secondary_db="$BACKUP_SECONDARY_ROOT/.kanei-database-${timestamp}.dump.gpg.partial"
secondary_docs="$BACKUP_SECONDARY_ROOT/.kanei-documents-${timestamp}.tar.gpg.partial"
secondary_manifest="$BACKUP_SECONDARY_ROOT/.kanei-manifest-${timestamp}.json.gpg.partial"
if ! install -m 0600 "$db_gpg" "$secondary_db" || ! install -m 0600 "$docs_gpg" "$secondary_docs" || \
  ! install -m 0600 "$work/manifest.json.gpg" "$secondary_manifest"; then
  failure_reason='secondary backup staging failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
secondary_db_sha=$(sha256sum "$secondary_db" | awk '{print $1}')
secondary_docs_sha=$(sha256sum "$secondary_docs" | awk '{print $1}')
secondary_manifest_sha=$(sha256sum "$secondary_manifest" | awk '{print $1}')
primary_manifest_sha=$(sha256sum "$work/manifest.json.gpg" | awk '{print $1}')
  [[ "$secondary_db_sha" == "$db_sha" && "$secondary_docs_sha" == "$docs_sha" && \
  "$secondary_manifest_sha" == "$primary_manifest_sha" ]] || {
  failure_reason='secondary backup copy hash mismatch'; { echo "$failure_reason" >&2; exit 2; }
}

output_db="$BACKUP_ROOT/kanei-database-${timestamp}.dump.gpg"
output_docs="$BACKUP_ROOT/kanei-documents-${timestamp}.tar.gpg"
output_manifest="$BACKUP_ROOT/kanei-manifest-${timestamp}.json.gpg"
if ! install -m 0600 "$db_gpg" "$output_db" || ! install -m 0600 "$docs_gpg" "$output_docs" || \
  ! install -m 0600 "$work/manifest.json.gpg" "$output_manifest"; then
  failure_reason='primary backup publication failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
mv -f -- "$secondary_db" "$BACKUP_SECONDARY_ROOT/kanei-database-${timestamp}.dump.gpg"
mv -f -- "$secondary_docs" "$BACKUP_SECONDARY_ROOT/kanei-documents-${timestamp}.tar.gpg"
mv -f -- "$secondary_manifest" "$BACKUP_SECONDARY_ROOT/kanei-manifest-${timestamp}.json.gpg"
completed=$(date -u +%Y-%m-%dT%H:%M:%SZ)
published=true

if ! node --input-type=module - "$success_tmp" "$timestamp" "$started" "$completed" \
  "$output_db" "$output_docs" "$output_manifest" \
  "$BACKUP_SECONDARY_ROOT/kanei-database-${timestamp}.dump.gpg" \
  "$BACKUP_SECONDARY_ROOT/kanei-documents-${timestamp}.tar.gpg" \
  "$BACKUP_SECONDARY_ROOT/kanei-manifest-${timestamp}.json.gpg" \
  "$restore_report" "$db_sha" "$docs_sha" "$primary_manifest_sha" 9>&- 8>&- <<'JS'
import { copyFile, writeFile } from 'node:fs/promises';
const a = process.argv.slice(2);
const [statePath, timestamp, started, completed, primaryDb, primaryDocs, primaryManifest,
  secondaryDb, secondaryDocs, secondaryManifest, restoreReport, dbSha, docsSha, manifestSha] = a;
const value = {
  status: 'success', verified: true, secondary_copied: true,
  timestamp, started_at: started, completed_at: completed,
  primary: { database: primaryDb, documents: primaryDocs, manifest: primaryManifest },
  secondary: { database: secondaryDb, documents: secondaryDocs, manifest: secondaryManifest },
  hashes: { database: dbSha, documents: docsSha, manifest: manifestSha },
  restore_report: restoreReport
};
await writeFile(statePath, JSON.stringify(value, null, 2) + '\n');
await copyFile(restoreReport, `${restoreReport}.verified`);
JS
then
  failure_reason='success state generation failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
cp -f "$success_tmp" "$state_tmp"
atomic_state "$state_dir/last-attempt.json" "$success_tmp"
atomic_state "$state_dir/last-success.json" "$state_tmp"
success_marker_published=true
chmod 0600 "$restore_report" "$restore_report.verified"

if [[ "${BACKUP_PRUNE_ENABLED:-true}" == true ]]; then
  if ! BACKUP_ROOT="$BACKUP_ROOT" BACKUP_STATE_DIR="$state_dir" \
    BACKUP_SECONDARY_ROOT="$BACKUP_SECONDARY_ROOT" \
    BACKUP_RETENTION_DAYS="$retention_days" \
    "$script_dir/prune-kanei-backups.sh" --execute --timestamp "$timestamp"; then
    failure_reason='verified retention cleanup failed'
    { echo "$failure_reason" >&2; exit 3; }
  fi
fi

if [[ "$alert_sent" == false ]]; then
  send_alert "KANEI backup completed ${timestamp}" \
    "result: success; restore/schema verification passed; primary and secondary hashes matched"
fi
printf 'backup complete and restore-verified: %s, %s, %s\n' "$output_db" "$output_docs" "$output_manifest"
