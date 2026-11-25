#!/usr/bin/env bash
# Rollback helper. DRYRUN is the default. Database work is proof-only: it runs
# the existing isolated restore drill, which creates and then always drops its
# kanei_restore_drill_* database. This helper does not promote, restore into,
# rename, or edit the production database. DRYRUN checks all confirmations and
# preconditions before printing; apply checks all of them before any change.
set -euo pipefail
umask 077

repo_root=$(cd "$(dirname "$0")/.." && pwd)
source "$repo_root/scripts/nas-cutover-common.sh"
clear_postgres_environment
# Production uses repository scripts; a caller may prepend a test stub.
PATH="$PATH:$repo_root/scripts"

usage() {
  cat >&2 <<'EOF'
usage: nas-cutover-rollback.sh [full|documents|restore-db] [--apply [--confirm-db RESTORE_DB] [--confirm-path DOC_PATH]]

Common required environment:
  DATABASE_URL                 current production database URL without query
  CUTOVER_TARGET_DB            current production database name
  DOCUMENT_STORAGE_DIR         current private document directory
  CUTOVER_DOCUMENT_BACKUP_DIR  sibling directory containing pre-cutover docs

restore-db/full pass through scripts/run-restore-drill.sh. New-form required env:
  RESTORE_DATABASE_URL         kanei_restore_drill_* target URL without query
  RESTORE_CONFIRM_TOKEN
  BACKUP_DATABASE_GPG          readable encrypted database artifact
  BACKUP_DOCUMENTS_GPG         readable encrypted document artifact
  BACKUP_MANIFEST_GPG          readable encrypted manifest (mandatory)
  RESTORE_GPG_HOMEDIR          existing restore keyring
  RESTORE_SOURCE_STORAGE_DIR   source document root for hash checks
  DRILL_REPORT                 failure-report path; success report is not written

Optional new-form env:
  RESTORE_DB_ADMIN_DATABASE    default postgres
  BACKUP_PGCONNECT_TIMEOUT     default 10
  TMPDIR                       drill work root
EOF
}

die() { echo "nas-cutover-rollback: $*" >&2; exit 2; }
require_env() { [[ -n "${!1:-}" ]] || die "missing environment variable: $1"; }
require_readable_file() {
  local label=$1 path=$2
  [[ -f "$path" && -r "$path" && ! -L "$path" ]] || die "$label must be a readable regular file: $path"
}
require_real_directory() {
  local label=$1 path=$2
  [[ -d "$path" && ! -L "$path" ]] || die "$label must be a real directory: $path"
}

mode=${1:-full}
case "$mode" in
  full|documents|restore-db) ;;
  -h|--help) usage; exit 0 ;;
  *) usage; exit 64 ;;
esac
shift || true
apply=false
confirm_db=''
confirm_path=''
while (( "$#" > 0 )); do
  case "$1" in
    --apply) apply=true; shift ;;
    --confirm-db)
      (( "$#" >= 2 )) || die '--confirm-db requires a database name'; confirm_db=$2; shift 2 ;;
    --confirm-path)
      (( "$#" >= 2 )) || die '--confirm-path requires the current document path'; confirm_path=$2; shift 2 ;;
    *) usage; exit 64 ;;
  esac
done

for name in DATABASE_URL CUTOVER_TARGET_DB DOCUMENT_STORAGE_DIR CUTOVER_DOCUMENT_BACKUP_DIR; do
  require_env "$name"
done
validated_target=$(validate_database_destination DATABASE_URL CUTOVER_TARGET_DB 'current production database' false) || exit 2
target_database=${validated_target#target_database=}

require_real_directory 'DOCUMENT_STORAGE_DIR' "$DOCUMENT_STORAGE_DIR"
require_real_directory 'CUTOVER_DOCUMENT_BACKUP_DIR' "$CUTOVER_DOCUMENT_BACKUP_DIR"
current_parent=$(dirname "$(realpath "$DOCUMENT_STORAGE_DIR")")
backup_parent=$(dirname "$(realpath "$CUTOVER_DOCUMENT_BACKUP_DIR")")
[[ "$current_parent" == "$backup_parent" ]] || die 'document rollback paths must share one parent for a safe rename sequence'
[[ "$DOCUMENT_STORAGE_DIR" != "$CUTOVER_DOCUMENT_BACKUP_DIR" ]] || die 'current and backup document paths must differ'
if [[ -z "$(find "$CUTOVER_DOCUMENT_BACKUP_DIR" -mindepth 1 -print -quit)" ]]; then
  die 'backup document directory is empty'
fi

restore_database=''
if [[ "$mode" == restore-db || "$mode" == full ]]; then
  for name in RESTORE_DATABASE_URL RESTORE_CONFIRM_TOKEN BACKUP_DATABASE_GPG \
    BACKUP_DOCUMENTS_GPG BACKUP_MANIFEST_GPG RESTORE_GPG_HOMEDIR \
    RESTORE_SOURCE_STORAGE_DIR DRILL_REPORT; do
    require_env "$name"
  done
validated_restore=$(validate_database_destination RESTORE_DATABASE_URL RESTORE_DATABASE_NAME 'restore drill database' true) || exit 2
  restore_database=${validated_restore#target_database=}
  require_readable_file 'BACKUP_DATABASE_GPG' "$BACKUP_DATABASE_GPG"
  require_readable_file 'BACKUP_DOCUMENTS_GPG' "$BACKUP_DOCUMENTS_GPG"
  require_readable_file 'BACKUP_MANIFEST_GPG' "$BACKUP_MANIFEST_GPG"
  require_real_directory 'RESTORE_GPG_HOMEDIR' "$RESTORE_GPG_HOMEDIR"
  require_real_directory 'RESTORE_SOURCE_STORAGE_DIR' "$RESTORE_SOURCE_STORAGE_DIR"
  if [[ -n "${BACKUP_PGCONNECT_TIMEOUT:-}" ]] && ! [[ "$BACKUP_PGCONNECT_TIMEOUT" =~ ^[0-9]+$ ]]; then
    die 'BACKUP_PGCONNECT_TIMEOUT must be a non-negative integer'
  fi
  if [[ -n "${TMPDIR:-}" ]]; then
    require_real_directory 'TMPDIR' "$TMPDIR"
  fi
fi

if [[ "$apply" == true ]]; then
  require_env CUTOVER_ROLLBACK_REPORT_DIR
  require_real_directory 'CUTOVER_ROLLBACK_REPORT_DIR' "$CUTOVER_ROLLBACK_REPORT_DIR"
  [[ -w "$CUTOVER_ROLLBACK_REPORT_DIR" ]] || die 'rollback report directory is not writable'
  if [[ "$mode" == restore-db || "$mode" == full ]]; then
    [[ "$confirm_db" == "$restore_database" ]] || die 'confirmation restore database name does not match RESTORE_DATABASE_URL'
  fi
  if [[ "$mode" == documents || "$mode" == full ]]; then
    [[ "$confirm_path" == "$DOCUMENT_STORAGE_DIR" ]] || die 'confirmation document path does not match DOCUMENT_STORAGE_DIR'
  fi
fi

documents_apply() {
  local stamp kept recovery_rc
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  kept="${DOCUMENT_STORAGE_DIR%/}.rollback-$stamp"
  [[ ! -e "$kept" ]] || die "rollback keep path already exists: $kept"
  echo "rollback documents: moving current to $kept and backup to $DOCUMENT_STORAGE_DIR"
  if ! mv -- "$DOCUMENT_STORAGE_DIR" "$kept"; then
    die 'could not preserve the current document directory; no swap was made'
  fi
  if ! mv -- "$CUTOVER_DOCUMENT_BACKUP_DIR" "$DOCUMENT_STORAGE_DIR"; then
    recovery_rc=0
    set +e
    mv -- "$kept" "$DOCUMENT_STORAGE_DIR"
    recovery_rc=$?
    set -e
    if (( recovery_rc != 0 )); then
      echo "DOUBLE-FAILURE: DOCUMENT_STORAGE_DIR is absent; current documents remain at $kept" >&2
      echo 'MANUAL RECOVERY: inspect both sibling paths, verify contents, then mv the *.rollback timestamp directory back to DOCUMENT_STORAGE_DIR; do not delete either directory' >&2
      exit 18
    fi
    die 'backup swap failed; the current document directory was restored'
  fi
  printf 'documents_rollback_at=%s\nkept_path=%s\n' "$stamp" "$kept" \
    > "$CUTOVER_ROLLBACK_REPORT_DIR/documents-rollback-$stamp.txt"
}

restore_db_apply() {
  echo 'rollback database: invoking existing isolated restore drill (proof only)'
  run-restore-drill.sh
  echo 'restore drill completed; it dropped its scratch database. Production rollback/promotion remains undefined and requires owner decision'
}

plan() {
  echo "mode=$mode apply=false current_database=$target_database"
  if [[ "$mode" == restore-db || "$mode" == full ]]; then
    echo "plan: run an isolated backup-restore proof into $restore_database using scripts/run-restore-drill.sh"
    echo 'plan: the drill creates and then always drops that scratch database; no production database is changed'
  fi
  if [[ "$mode" == documents || "$mode" == full ]]; then
    echo 'plan: replace current documents with sibling backup directory using rename, preserving current first'
  fi
  if [[ "$mode" == full ]]; then
    echo 'plan: documents rollback can leave documents old while the production database remains new; that intermediate state requires an explicit owner decision'
    echo 'plan: production database rollback/promotion is not implemented by this helper'
  fi
  echo 'DRYRUN passed; no state was changed'
}

if [[ "$apply" == false ]]; then
  plan
  exit 0
fi

case "$mode" in
  documents) documents_apply ;;
  restore-db) restore_db_apply ;;
  full)
    restore_db_apply
    documents_apply
    ;;
esac
echo "rollback helper mode completed: $mode"
