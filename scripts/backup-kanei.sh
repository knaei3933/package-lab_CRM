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
#   BACKUP_ALERT_CMD               command reading "<subject>\n<body>" on stdin
#   BACKUP_DF_CMD                  df-compatible command; test injection only
#   BACKUP_PRUNE_ENABLED           default: true
# Credentials stay in libpq environment/pgpass and are never printed or passed as argv.
set -euo pipefail
umask 077

require_env() {
  local name=$1
  [[ -n "${!name:-}" ]] || { echo "required environment variable is missing: ${name}" >&2; exit 2; }
}
for name in DATABASE_URL DOCUMENT_STORAGE_DIR BACKUP_ROOT BACKUP_SECONDARY_ROOT \
  BACKUP_GPG_PUBLIC_KEY BACKUP_GPG_HOMEDIR BACKUP_VERIFY_DATABASE_URL; do
  require_env "$name"
done

mkdir -p "$BACKUP_ROOT"
chmod 0700 "$BACKUP_ROOT"
state_dir=${BACKUP_STATE_DIR:-$BACKUP_ROOT/state}
mkdir -p "$state_dir"
chmod 0700 "$state_dir"
restore_home=$(pwd)

started=$(date -u +%Y-%m-%dT%H:%M:%SZ)
timestamp=$(date -u +%Y%m%d%H%M%S)
work=$(mktemp -d "${TMPDIR:-/tmp}/kanei-backup-work-${timestamp}.XXXXXX")
chmod 0700 "$work"
restored_docs="$work/restored-documents"
mkdir -p "$restored_docs"
pgpass="$work/pgpass"
verify_pgpass="$work/verify-pgpass"
state_tmp="$work/state.json"
success_tmp="$work/success.json"
failure_tmp="$work/failure.json"
failure_reason='backup failed'
published=false
alert_sent=false
cleanup_status=0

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
  local reason=${1:-backup failed}
  node --input-type=module - "$failure_tmp" "$timestamp" "$started" "$reason" <<'JS'
import { writeFile } from 'node:fs/promises';
const [path, timestamp, started, reason] = process.argv.slice(2);
await writeFile(path, JSON.stringify({
  status: 'failed', timestamp, started_at: started, failed_at: new Date().toISOString(), reason
}, null, 2) + '\n');
JS
  atomic_state "$state_dir/last-attempt.json" "$failure_tmp"
}

send_alert() {
  local subject=$1 body=$2
  [[ -n "${BACKUP_ALERT_CMD:-}" ]] || return 0
  if printf '%s\n%s\n' "$subject" "$body" | bash -c -- "$BACKUP_ALERT_CMD"; then
    alert_sent=true
  else
    echo 'backup alert command failed; state and operator log still record the result' >&2
  fi
}

cleanup() {
  cleanup_status=$?
  set +e
  if (( cleanup_status != 0 )); then
    write_failure_state "$failure_reason"
  fi
  if (( cleanup_status != 0 )); then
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
  fi
  rm -rf -- "$work"
  if (( cleanup_status != 0 )) && [[ "$alert_sent" == false ]]; then
    send_alert "KANEI backup FAILED ${timestamp}" \
      "result: failure; no new success marker was written; reason: ${failure_reason}; inspect operator logs"
  fi
  cd "$restore_home"
  exit "$cleanup_status"
}
trap cleanup EXIT

mkdir -p "$BACKUP_SECONDARY_ROOT"
chmod 0700 "$BACKUP_SECONDARY_ROOT"

# Prevent overlapping daily runs and stale concurrent drills.
exec 9>"$state_dir/backup.lock"
if ! flock -n 9; then
  failure_reason='another backup is already running'
  { echo "$failure_reason" >&2; exit 2; }
fi

[[ -d "$DOCUMENT_STORAGE_DIR" ]] || { failure_reason='DOCUMENT_STORAGE_DIR is not a directory'; { echo "$failure_reason" >&2; exit 2; }; }
[[ -r "$BACKUP_GPG_PUBLIC_KEY" ]] || { failure_reason='BACKUP_GPG_PUBLIC_KEY is not readable'; { echo "$failure_reason" >&2; exit 2; }; }
[[ -d "$BACKUP_GPG_HOMEDIR" ]] || { failure_reason='BACKUP_GPG_HOMEDIR is not a directory'; { echo "$failure_reason" >&2; exit 2; }; }
gpg --homedir "$BACKUP_GPG_HOMEDIR" --batch --quiet --list-secret-keys >/dev/null 2>&1 || {
  failure_reason='verification keyring has no secret key'
  { echo "$failure_reason" >&2; exit 2; }
}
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

# Parse the primary database connection without exposing the URL or password.
parse_database_url="$work/connection.tsv"
parse_url() {
  local url_name=$1 output=$2
  local pgpass_path=${3:-$pgpass}
  if ! DATABASE_URL_NAME="$url_name" node --input-type=module - "$pgpass_path" "$output" <<'JS'
import { writeFile } from 'node:fs/promises';
const [pgpassPath, connectionPath] = process.argv.slice(2);
let url;
try {
  url = new URL(process.env[process.env.DATABASE_URL_NAME ?? '']);
  if (!url.hostname || !url.pathname.slice(1)) throw new Error('missing host or database');
} catch {
  console.error('DATABASE_URL is invalid; connection details were not printed');
  process.exit(2);
}
const escapePgpass = (value) => value.replaceAll('\\', '\\\\').replaceAll(':', '\\:');
const pgpass = [
  escapePgpass(url.hostname), url.port || '5432',
  escapePgpass(decodeURIComponent(url.pathname.slice(1))),
  escapePgpass(decodeURIComponent(url.username || '')),
  escapePgpass(decodeURIComponent(url.password || ''))
].join(':') + '\n';
const connection = [
  url.hostname, url.port || '5432', decodeURIComponent(url.pathname.slice(1)),
  decodeURIComponent(url.username || '')
].join('\t') + '\n';
await writeFile(pgpassPath, pgpass, { mode: 0o600, flag: 'w' });
await writeFile(`${pgpassPath}.password`, decodeURIComponent(url.password || ''), { mode: 0o600, flag: 'w' });
await writeFile(connectionPath, connection, { mode: 0o600, flag: 'w' });
JS
  then
    failure_reason='database URL is invalid'
    { echo "$failure_reason" >&2; exit 2; }
  fi
}
parse_url DATABASE_URL "$parse_database_url"
IFS=$'\t' read -r connection_host connection_port connection_database connection_user < "$parse_database_url"
export PGPASSFILE="$pgpass" PGHOST="$connection_host" PGPORT="$connection_port" PGDATABASE="$connection_database" PGUSER="$connection_user"
export PGHOST="$connection_host"
export PGPORT="$connection_port"
export PGDATABASE="$connection_database"
export PGUSER="$connection_user"
chmod 0600 "$PGPASSFILE"
pgpass_password=$(cat "${pgpass}.password")
export PGPASSWORD="$pgpass_password"

# Recreate only an explicitly configured isolated verification database.
verify_connection="$work/verify-connection.tsv"
parse_url BACKUP_VERIFY_DATABASE_URL "$verify_connection" "$verify_pgpass"
IFS=$'\t' read -r verify_host verify_port verify_database verify_user < "$verify_connection"
export VERIFY_PGHOST="$verify_host" VERIFY_PGPORT="$verify_port" VERIFY_PGUSER="$verify_user" VERIFY_PGDATABASE="$verify_database" VERIFY_PGPASSFILE="$verify_pgpass"
chmod 0600 "$verify_pgpass"
verify_password=$(cat "${verify_pgpass}.password")
if protected_name "$verify_database" || [[ "$verify_database" != kanei_backup_verify_* ]]; then
  failure_reason='restore verification target must be a kanei_backup_verify_ scratch database'
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! PGPASSFILE="$pgpass" PGPASSWORD="$pgpass_password" PGHOST="$connection_host" PGPORT="$connection_port" \
  PGDATABASE="$connection_database" PGUSER="$connection_user" VERIFY_PGDATABASE="$verify_database" \
  dropdb --force --if-exists "$verify_database"; then
  failure_reason='could not reset isolated restore verification database'
  { echo "$failure_reason" >&2; exit 2; }
fi
if ! PGPASSFILE="$pgpass" PGPASSWORD="$pgpass_password" PGHOST="$connection_host" PGPORT="$connection_port" \
  PGDATABASE="$connection_database" PGUSER="$connection_user" VERIFY_PGDATABASE="$verify_database" \
  createdb --template=template0 --encoding=UTF8 "$verify_database"; then
  failure_reason='could not create isolated restore verification database'
  { echo "$failure_reason" >&2; exit 2; }
fi
echo 'backup stage: verify database prepared'

# Create and encrypt artifacts in private temporary storage. No plaintext dump,
# tar, or connection file reaches either backup destination.
echo 'backup stage: client compatibility'
pg_dump_cmd=${PG_DUMP_CMD:-pg_dump}
if ! client_version_output=$("$pg_dump_cmd" --version); then
  failure_reason='pg_dump client version inspection failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
client_major=$(printf '%s\n' "$client_version_output" | awk '{split($3, version, "."); print version[1]}')
server_major=$(psql --tuples-only --no-align -c 'show server_version_num' | awk '{printf "%d\n", int($1/10000)}')
if [[ ! "$client_major" =~ ^[0-9]+$ || ! "$server_major" =~ ^[0-9]+$ || "$client_major" -lt "$server_major" ]]; then
  failure_reason='pg_dump client is older than PostgreSQL server'
  { echo "$failure_reason" >&2; exit 2; }
fi
db_gpg="$work/database.dump.gpg"
docs_gpg="$work/documents.tar.gpg"
manifest="$work/MANIFEST.json"
echo 'backup stage: database dump and encryption'
if ! "$pg_dump_cmd" --format=custom "$PGDATABASE" \
  | gpg --batch --yes --trust-model always --recipient-file "$BACKUP_GPG_PUBLIC_KEY" \
    --output "$db_gpg" --encrypt; then
  failure_reason='pg_dump or database encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
[[ -s "$db_gpg" ]] || { failure_reason='encrypted database segment is empty'; { echo "$failure_reason" >&2; exit 2; }; }
echo 'backup stage: document archive and encryption'
if ! tar --create --directory="$DOCUMENT_STORAGE_DIR" --numeric-owner . \
  | gpg --batch --yes --trust-model always --recipient-file "$BACKUP_GPG_PUBLIC_KEY" \
    --output "$docs_gpg" --encrypt; then
  failure_reason='document archive or encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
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
  "retention_days": ${retention_days},
  "encrypted": true,
  "plaintext_intermediates": false
}
JSON
chmod 0600 "$manifest"
if ! gpg --homedir "$BACKUP_GPG_HOMEDIR" --batch --yes --trust-model always \
  --recipient-file "$BACKUP_GPG_PUBLIC_KEY" --output "$work/manifest.json.gpg" --encrypt "$manifest"; then
  failure_reason='manifest encryption failed'
  { echo "$failure_reason" >&2; exit 2; }
fi

# The restore proof uses the fresh bytes before publication. A failed copy or
# failed restore therefore never reaches either success destination.
script_dir=$(cd "$(dirname "$0")" && pwd)
restore_script=${BACKUP_RESTORE_SCRIPT:-$script_dir/restore-verification.sh}
[[ -x "$restore_script" ]] || { failure_reason='restore verification script is missing'; { echo "$failure_reason" >&2; exit 2; }; }
restore_report="$state_dir/restore-${timestamp}.json"
schema_report="$work/schema-preflight.json"
echo 'backup stage: isolated restore verification'
if ! RESTORE_DATABASE_URL="$BACKUP_VERIFY_DATABASE_URL" \
  RESTORE_TARGET_DB="$verify_database" \
  RESTORE_CONFIRM_TOKEN='kanei-restore-confirm-20261119' \
  BACKUP_DATABASE_GPG="$db_gpg" BACKUP_DOCUMENTS_GPG="$docs_gpg" \
  RESTORE_GPG_HOMEDIR="$BACKUP_GPG_HOMEDIR" \
  RESTORED_STORAGE_DIR="$restored_docs" RESTORE_SOURCE_STORAGE_DIR="$DOCUMENT_STORAGE_DIR" \
  RESTORE_REPORT="$restore_report" RESTORE_SCHEMA_REPORT="$schema_report" \
  PGPASSFILE="$verify_pgpass" PGPASSWORD="$verify_password" PGHOST="$verify_host" PGPORT="$verify_port" \
  PGDATABASE="$verify_database" PGUSER="$verify_user" \
  "$restore_script"; then
  failure_reason='isolated restore verification failed'
  { echo "$failure_reason" >&2; exit 2; }
fi
# fail-closed if schema-preflight verification did not produce a passing report
node --input-type=module - "$schema_report" <<'JS'
import { readFile } from 'node:fs/promises';
const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (report.ok !== true) process.exit(1);
JS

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
  "$restore_report" "$db_sha" "$docs_sha" "$primary_manifest_sha" <<'JS'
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
chmod 0600 "$restore_report" "$restore_report.verified"

if [[ "${BACKUP_PRUNE_ENABLED:-true}" == true ]]; then
  if ! BACKUP_ROOT="$BACKUP_ROOT" BACKUP_STATE_DIR="$state_dir" \
    BACKUP_RETENTION_DAYS="$retention_days" \
    "$script_dir/prune-kanei-backups.sh" --execute --timestamp "$timestamp"; then
    failure_reason='verified retention cleanup failed'
    { echo "$failure_reason" >&2; exit 2; }
  fi
fi

if [[ "$alert_sent" == false ]]; then
  send_alert "KANEI backup completed ${timestamp}" \
    "result: success; restore/schema verification passed; primary and secondary hashes matched"
fi
printf 'backup complete and restore-verified: %s, %s, %s\n' "$output_db" "$output_docs" "$output_manifest"
