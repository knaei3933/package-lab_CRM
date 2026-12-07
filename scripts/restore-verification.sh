#!/usr/bin/env bash
# T-30 isolated restore test. Refuses canonical/production targets, requires a
# confirmed empty scratch DB, and streams decrypted bytes without plaintext.
# Required:
#   RESTORE_DATABASE_URL, RESTORE_TARGET_DB, RESTORE_CONFIRM_TOKEN
#   BACKUP_DATABASE_GPG, BACKUP_DOCUMENTS_GPG, BACKUP_MANIFEST_GPG,
#   RESTORE_GPG_HOMEDIR
#   RESTORED_STORAGE_DIR, RESTORE_SOURCE_STORAGE_DIR
# Optional: RESTORE_REPORT, PG_RESTORE_CMD, PGPASSFILE, PGPASSWORD
set -euo pipefail
umask 077
require() { [[ -n "${!1:-}" ]] || { echo "missing env: $1" >&2; exit 2; }; }
for name in RESTORE_DATABASE_URL RESTORE_TARGET_DB RESTORE_CONFIRM_TOKEN BACKUP_DATABASE_GPG \
  BACKUP_DOCUMENTS_GPG BACKUP_MANIFEST_GPG RESTORE_GPG_HOMEDIR RESTORED_STORAGE_DIR \
  RESTORE_SOURCE_STORAGE_DIR; do
  require "$name"
done
[[ "$RESTORE_CONFIRM_TOKEN" == 'kanei-restore-confirm-20261119' ]] || {
  echo 'restore confirmation token mismatch' >&2;
  exit 2;
}
# tsx opens a unix socket under TMPDIR (path limit ~107 bytes). Check first, before any heavy work;
# KANEI_PREFLIGHT_TMPDIR may point to a short directory.
preflight_tmp=${KANEI_PREFLIGHT_TMPDIR:-${TMPDIR:-/tmp}}
if (( ${#preflight_tmp} > 60 )); then
  echo 'TMPDIR is too long for the schema preflight tool (unix socket limit); use a shorter existing directory in TMPDIR or KANEI_PREFLIGHT_TMPDIR' >&2
  exit 2
fi
# p7/sigterm2 Low-5: TERM, INT and HUP stop the whole process tree (gpg, pg_restore, tar and their children), then exit 143 / 130
# / 129, so cleanup removes the work folder only after them. The two decrypting pipelines are background jobs this script waits
# for: in the foreground, a trap waited for the pipeline (and for ever when it ran while the pipeline was being started: gpg blocks
# writing to a pipe whose reader is not there yet). What is partly restored stays as before: the target database and
# RESTORED_STORAGE_DIR belong to the caller (the drill and backup-kanei.sh drop or remove them).
# p7/sigterm4 Low-2: the shared functions are sourced before the work folder is made and the EXIT trap is set (the trap calls
# cleanup_once, which they define; a missing lib now stops the script before it has made anything).
script_dir=$(cd "$(dirname "$0")" && pwd)
# shellcheck source=lib/stop-tree.sh
. "$script_dir/lib/stop-tree.sh"
stop_tree_label='restore verification process tree'
# p7/sigterm5 item 2: the EXIT trap and the stop traps are set BEFORE the work folder is made, and the cleanup removes only the
# folder this run made (work is empty until mktemp has returned its name). Before, a TERM between the mktemp and the traps took
# bash's default action and left an empty kanei-restore-XXXXXX in TMPDIR. The mktemp itself runs with the signals only recorded
# (defer_signals, scripts/lib/stop-tree.sh) until its name is in `work`: a signal that came while it ran is then handled (the
# stop, then the cleanup that removes that folder), never in the moment between the folder being made and its name being known.
work=
restore_status=0
# p7/sigterm3 Low-2: the cleanup ignores TERM, INT and HUP from its first step on (`trap ''`, which the rm inherits): the stop of a
# caller (the drill or backup-kanei.sh sends TERM to its whole tree every half second) or a second signal no longer kills the rm half
# way, which left kanei-restore-XXXXXX behind. The exit code is the one decided before the cleanup; the rm is local and ends.
# p7/sigterm4 Low-2: run once by cleanup_once (scripts/lib/stop-tree.sh) with the status, from the EXIT trap and from the stop traps;
# cleanup_once's first step is the `trap '' TERM INT HUP`.
cleanup() {
  restore_status=$1
  set +e
  [[ -z "$work" ]] || rm -rf -- "$work"
  # p7/sigterm5 item 6 (p7-sigterm4-accept out-of-scope 7): the agent of THIS keyring only (gpgconf --homedir RESTORE_GPG_HOMEDIR; never
  # another homedir), started by the decryptions, is stopped at the end too, whichever way the script ends (success, failure, a
  # signal: the cleanup runs for all three). Before, it was stopped at the start only and outlived a drill. Bounded (10 s, as in
  # backup-kanei.sh: still running then, it is named on stderr and left). Its result never changes the exit code.
  # p7/sigterm6 (p7-sigterm5-accept L-4): this runs for a refusal before any work too (exit 2: the URL, a protected name, the
  # restored storage folder, unreadable inputs, no gpg-agent), so with a shared keyring a refused run can stop another job's agent.
  if [[ -n "${RESTORE_GPG_HOMEDIR:-}" && -d "$RESTORE_GPG_HOMEDIR" ]]; then
    gpgconf --homedir "$RESTORE_GPG_HOMEDIR" --kill gpg-agent >/dev/null 2>&1 &
    agent_stop_pid=$!
    if ! wait_bounded "$agent_stop_pid" 10 && kill -0 "$agent_stop_pid" 2>/dev/null; then
      echo "keyring gpg-agent stop still running after 10s (pid ${agent_stop_pid}); it was left running" >&2
    fi
  fi
  exit "$restore_status"
}
trap 'cleanup_once $?' EXIT
install_stop_traps
defer_signals
if ! work=$(mktemp -d "${TMPDIR:-/tmp}/kanei-restore-XXXXXX"); then
  work=
  resume_signals
  # the code stays the one set -e gave before (mktemp's 1); mktemp has said why on stderr
  echo 'restore work folder could not be created under TMPDIR' >&2
  exit 1
fi
resume_signals
chmod 0700 "$work"
parse_database_url="$work/connection.tsv"
if ! node --input-type=module - "$parse_database_url" <<'NODE'
import { writeFile } from 'node:fs/promises';
const [connectionPath] = process.argv.slice(2);
let url;
try {
  url = new URL(process.env.RESTORE_DATABASE_URL);
  if (!url.hostname || !url.pathname.slice(1)) throw new Error('missing host or database');
} catch {
  console.error('RESTORE_DATABASE_URL is invalid; connection details were not printed');
  process.exit(2);
}
const values = [
  url.hostname,
  url.port || '5432',
  decodeURIComponent(url.pathname.slice(1)),
  decodeURIComponent(url.username || '')
].join('\t') + '\n';
await writeFile(connectionPath, values, { mode: 0o600, flag: 'w' });
NODE
then
  echo 'RESTORE_DATABASE_URL is invalid; connection details were not printed' >&2
  exit 2
fi
IFS=$'\t' read -r target_host target_port target_database target_user < "$parse_database_url"
[[ "$target_database" == "$RESTORE_TARGET_DB" ]] || { echo 'RESTORE_TARGET_DB does not match URL' >&2; exit 2; }
case "$RESTORE_TARGET_DB" in
  kanei_crm_mvp|kanei_crm_mvp_test|*prod*|*production*)
    echo "refusing protected restore target: $RESTORE_TARGET_DB" >&2;
    exit 2;;
esac
[[ -d "$RESTORED_STORAGE_DIR" ]] || { echo 'RESTORED_STORAGE_DIR must exist' >&2; exit 2; }
[[ -z "$(find "$RESTORED_STORAGE_DIR" -mindepth 1 -print -quit)" ]] || { echo 'RESTORED_STORAGE_DIR must be empty' >&2; exit 2; }
[[ -r "$BACKUP_DATABASE_GPG" && -r "$BACKUP_DOCUMENTS_GPG" ]] || { echo 'backup segments not readable' >&2; exit 2; }
[[ -d "$RESTORE_GPG_HOMEDIR" ]] || { echo 'RESTORE_GPG_HOMEDIR missing' >&2; exit 2; }
# fix6 Low-1 (as in backup-kanei.sh): the agent gpg starts would read the keyring's own gpg-agent.conf (log-file + debug-level guru
# write the secret key's values and the session keys to a file; pinentry-program makes a decryption wait), and an agent already
# running is used as it is. Stop the agent of THIS keyring only, wait until it no longer answers, and name
# --agent-program '<gpg-agent>|--no-options' on the three gpg, so the agent they start reads no gpg-agent.conf.
stop_keyring_agent() {
  local home=$1 tenth answer
  gpgconf --homedir "$home" --kill gpg-agent >/dev/null 2>&1 || return 1
  for (( tenth = 0; tenth < 50; tenth += 1 )); do
    answer=$(gpg-connect-agent --homedir "$home" --no-autostart 'GETINFO pid' /bye 2>/dev/null) || answer=
    [[ $'\n'"$answer" == *$'\n''D '* ]] || return 0
    sleep 0.1
  done
  return 1
}
keyring_agent_program=$(command -v gpg-agent 2>/dev/null) || keyring_agent_program=
if [[ "$keyring_agent_program" != /* || "$keyring_agent_program" == *'|'* ]]; then
  echo 'gpg-agent was not found as an absolute path without "|" (needed to start the keyring agent with --no-options)' >&2
  exit 2
fi
keyring_agent_option="${keyring_agent_program}|--no-options"
if ! stop_keyring_agent "$RESTORE_GPG_HOMEDIR"; then
  echo 'the gpg-agent of RESTORE_GPG_HOMEDIR could not be stopped before the restore proof' >&2
  exit 2
fi

schema_report=${RESTORE_SCHEMA_REPORT:-$work/schema-preflight.json}
started=$(date +%s)
# Export libpq fields; target name is passed as PGDATABASE, not a credential URL.
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-${BACKUP_PGCONNECT_TIMEOUT:-10}}"
export PGHOST="$target_host"
export PGPORT="$target_port"
export PGDATABASE="$target_database"
export PGUSER="$target_user"
# No password file is written: when neither PGPASSFILE nor PGPASSWORD is supplied, the
# URL password is exported to the child environment only.
if [[ -z "${PGPASSFILE:-}" && -z "${PGPASSWORD:-}" ]]; then
  url_password=$(node --input-type=module <<'NODE'
let url;
try {
  url = new URL(process.env.RESTORE_DATABASE_URL);
} catch {
  console.error('RESTORE_DATABASE_URL is invalid; connection details were not printed');
  process.exit(2);
}
process.stdout.write(decodeURIComponent(url.password || ''));
NODE
) || exit 2
  if [[ -n "$url_password" ]]; then
    PGPASSWORD=$url_password
    export PGPASSWORD
  fi
  unset url_password
fi
export RESTORE_TARGET_DB
export RESTORE_CONFIRM_TOKEN
export RESTORE_GPG_HOMEDIR

echo 'restore stage: preparation'
nonempty=$(psql -w --dbname="$PGDATABASE" --tuples-only --no-align -c \
  "select count(*) from information_schema.tables where table_schema='public'")
[[ "$nonempty" == 0 ]] || { echo "restore target is not empty (public tables: $nonempty)" >&2; exit 2; }
echo 'restore stage: empty target confirmed'

# pg_restore accepts a custom-format stream on stdin; tar consumes the other
# decrypted stream. No plaintext dump or document tar is written.
# fix7 L-1: each decryption names --pinentry-mode error: run from a terminal (GPG_TTY or a ttyname) with a passphrase key, the
# agent would otherwise draw its default pinentry there and wait; now it refuses at once and gpg says "decryption failed".
# Each pipeline is a background job in its own process group (set -m), a signal during its start only recorded (defer_signals),
# and its status (pipefail: the last member that failed, as before) ends the script as the foreground pipeline did under set -e.
echo 'restore stage: database'
defer_signals
set -m
gpg --no-options --homedir "$RESTORE_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --pinentry-mode error --batch --quiet --decrypt "$BACKUP_DATABASE_GPG" \
  | "${PG_RESTORE_CMD:-pg_restore}" -w --dbname="$PGDATABASE" --no-owner --exit-on-error &
database_job_pid=$!
set +m
remember_job_group "$database_job_pid"
resume_signals
wait "$database_job_pid" || exit "$?"
forget_job_group "$database_job_pid"
# p8/small Q9 (owner decision 2026-12-06, DECISIONS.md Q9 (a), F8): the dump carries the sessions table, so
# every login that was alive at backup time would live again in the restored database until it expires
# (a login ended later by a password change too). Every session of the restored database is ended here,
# before anything reads it; everyone signs in again. Revoked, not deleted: the row counts stay those of the
# manifest (restore-verification.mjs compares them) and the restored rows keep their history.
echo 'restore stage: sessions'
revoked_sessions=$(psql -w -v ON_ERROR_STOP=1 --dbname="$PGDATABASE" --tuples-only --no-align -c \
  "with ended as (update sessions set revoked_at = now() where revoked_at is null returning 1) select count(*) from ended")
[[ "$revoked_sessions" =~ ^[0-9]+$ ]] || { echo 'restore could not end the restored sessions' >&2; exit 2; }
printf 'restore stage: sessions ended (%s)\n' "$revoked_sessions"
echo 'restore stage: documents'
defer_signals
set -m
gpg --no-options --homedir "$RESTORE_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --pinentry-mode error --batch --quiet --decrypt "$BACKUP_DOCUMENTS_GPG" \
  | tar --extract --directory="$RESTORED_STORAGE_DIR" &
documents_job_pid=$!
set +m
remember_job_group "$documents_job_pid"
resume_signals
wait "$documents_job_pid" || exit "$?"
forget_job_group "$documents_job_pid"
echo 'restore stage: schema preflight'
expected_manifest="$work/expected-manifest.json"
gpg --no-options --homedir "$RESTORE_GPG_HOMEDIR" --agent-program "$keyring_agent_option" --pinentry-mode error --batch --quiet --output "$expected_manifest" \
  --decrypt "$BACKUP_MANIFEST_GPG"

report=${RESTORE_REPORT:-restore-verification-$(date -u +%Y%m%dT%H%M%SZ).json}
(
  cd "$script_dir/.."
  TMPDIR="$preflight_tmp" "$PWD/node_modules/.bin/tsx" scripts/run-schema-preflight.mjs --report "$schema_report" --database-url-env RESTORE_DATABASE_URL
  # RESTORE_DATABASE_URL is supplied by the caller in the process environment.
 ) || { echo 'application schema-preflight command failed' >&2; exit 2; }
export RESTORE_REPORT
node "$script_dir/restore-verification.mjs" \
  --database "$PGDATABASE" --restored "$RESTORED_STORAGE_DIR" \
  --source "$RESTORE_SOURCE_STORAGE_DIR" --started "$started" --report "$report" \
  --schema-report "$schema_report" --expected-manifest "$expected_manifest" \
  --sessions-revoked "$revoked_sessions"
rc=$?
(( rc == 0 )) || { echo 'restore integrity checks failed' >&2; exit "$rc"; }
printf 'restore verification report: %s\n' "$report"
