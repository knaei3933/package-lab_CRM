#!/usr/bin/env bash
# Rollback helper. DRYRUN is the default. Database restore always goes through
# the existing isolated restore drill into kanei_restore_drill_*. Promotion of
# that scratch database is deliberately left to the runbook because it is an
# irreversible production-DB operation requiring separate approval.
set -euo pipefail
umask 077

repo_root=$(cd "$(dirname "$0")/.." && pwd)
usage() {
  cat >&2 <<'EOF'
usage: nas-cutover-rollback.sh [full|documents|restore-db] [--apply [--confirm-db RESTORE_DB] [--confirm-path DOC_PATH]]

Common required environment:
  DATABASE_URL                 current production database URL without query
  CUTOVER_TARGET_DB            current production database name
  DOCUMENT_STORAGE_DIR         current private document directory
  CUTOVER_DOCUMENT_BACKUP_DIR  sibling directory containing the pre-cutover docs
  CUTOVER_ROLLBACK_REPORT_DIR  existing report directory for --apply

restore-db/full additionally pass through scripts/run-restore-drill.sh and
require every existing RESTORE_* / BACKUP_*_GPG variable it documents.
EOF
}

die() { echo "nas-cutover-rollback: $*" >&2; exit 2; }
require_env() { [[ -n "${!1:-}" ]] || die "missing environment variable: $1"; }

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

# Same fail-closed destination parsing as cutover; credentials stay in Node.
safe_url_fields=$(DATABASE_URL="$DATABASE_URL" CUTOVER_TARGET_DB="$CUTOVER_TARGET_DB" node --input-type=module <<'JS'
try {
  const url = new URL(process.env.DATABASE_URL ?? '');
  if (!url.hostname || url.pathname.length <= 1 || url.search) throw new Error('invalid');
  const database = decodeURIComponent(url.pathname.slice(1));
  if (database !== process.env.CUTOVER_TARGET_DB) throw new Error('mismatch');
  console.log(`target_database=${database}`);
} catch {
  console.error('rollback database destination is invalid; connection details were not printed');
  process.exit(2);
}
JS
) || exit 2
target_database=${safe_url_fields#target_database=}
case "$target_database" in
  kanei_crm_mvp|kanei_crm_mvp_test|postgres|template0|template1)
    die "refusing protected destination database: $target_database" ;;
esac

for path in "$DOCUMENT_STORAGE_DIR" "$CUTOVER_DOCUMENT_BACKUP_DIR"; do
  [[ -d "$path" && ! -L "$path" ]] || die "document path is not a real directory: $path"
done
current_parent=$(dirname "$(realpath "$DOCUMENT_STORAGE_DIR")")
backup_parent=$(dirname "$(realpath "$CUTOVER_DOCUMENT_BACKUP_DIR")")
[[ "$current_parent" == "$backup_parent" ]] || die 'document rollback paths must share one parent for a safe rename sequence'
[[ "$DOCUMENT_STORAGE_DIR" != "$CUTOVER_DOCUMENT_BACKUP_DIR" ]] || die 'current and backup document paths must differ'
if [[ -z "$(find "$CUTOVER_DOCUMENT_BACKUP_DIR" -mindepth 1 -print -quit)" ]]; then
  die 'backup document directory is empty'
fi
if [[ "$apply" == true ]]; then
  require_env CUTOVER_ROLLBACK_REPORT_DIR
  [[ -d "$CUTOVER_ROLLBACK_REPORT_DIR" && -w "$CUTOVER_ROLLBACK_REPORT_DIR" ]] || die 'rollback report directory must exist and be writable'
fi

if [[ "$mode" == restore-db || "$mode" == full ]]; then
  for name in RESTORE_DATABASE_URL RESTORE_TARGET_DB RESTORE_CONFIRM_TOKEN BACKUP_DATABASE_GPG \
    BACKUP_DOCUMENTS_GPG RESTORE_GPG_HOMEDIR RESTORED_STORAGE_DIR RESTORE_SOURCE_STORAGE_DIR DRILL_REPORT; do
    require_env "$name"
  done
  [[ "$RESTORE_TARGET_DB" == kanei_restore_drill_* ]] || die 'restore target must start with kanei_restore_drill_'
fi

documents_apply() {
  local stamp kept
  [[ "$confirm_path" == "$DOCUMENT_STORAGE_DIR" ]] || die 'confirmation document path does not match DOCUMENT_STORAGE_DIR'
  stamp=$(date -u +%Y%m%dT%H%M%SZ)
  kept="${DOCUMENT_STORAGE_DIR%/}.rollback-$stamp"
  [[ ! -e "$kept" ]] || die "rollback keep path already exists: $kept"
  echo "rollback documents: moving current to $kept and backup to $DOCUMENT_STORAGE_DIR"
  if ! mv -- "$DOCUMENT_STORAGE_DIR" "$kept"; then
    die 'could not preserve the current document directory; no swap was made'
  fi
  if ! mv -- "$CUTOVER_DOCUMENT_BACKUP_DIR" "$DOCUMENT_STORAGE_DIR"; then
    mv -- "$kept" "$DOCUMENT_STORAGE_DIR"
    die 'backup swap failed; the current document directory was restored'
  fi
  printf 'documents_rollback_at=%s\nkept_path=%s\n' "$stamp" "$kept" \
    > "$CUTOVER_ROLLBACK_REPORT_DIR/documents-rollback-$stamp.txt"
}

restore_db_apply() {
  [[ "$confirm_db" == "$RESTORE_TARGET_DB" ]] || die 'confirmation restore database name does not match RESTORE_TARGET_DB'
  echo 'rollback database: invoking existing isolated restore drill'
  "$repo_root/scripts/run-restore-drill.sh"
  echo 'scratch restore complete; production database promotion remains a separate approval-controlled runbook step'
}

plan() {
  echo "mode=$mode apply=false current_database=$target_database"
  if [[ "$mode" == restore-db || "$mode" == full ]]; then
    echo "plan: restore selected encrypted backup to RESTORE_TARGET_DB using existing scripts/run-restore-drill.sh"
  fi
  if [[ "$mode" == documents || "$mode" == full ]]; then
    echo "plan: replace current documents with sibling backup directory using rename, preserving current first"
  fi
  if [[ "$mode" == full ]]; then
    echo 'plan: after restore verification, stop app, promote approved scratch DB, and restore prior traffic target only with explicit approval'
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
