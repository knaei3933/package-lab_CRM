#!/usr/bin/env bash
# Operator entry point for a monthly isolated restore drill. It does not create
# synthetic data; generate that first with create-synthetic-restore-data.mjs.
# Required:
#   RESTORE_DATABASE_URL, RESTORE_TARGET_DB, RESTORE_CONFIRM_TOKEN
#   BACKUP_DATABASE_GPG, BACKUP_DOCUMENTS_GPG, RESTORE_GPG_HOMEDIR
#   RESTORED_STORAGE_DIR, RESTORE_SOURCE_STORAGE_DIR, DRILL_REPORT
# The target database must be empty and named kanei_restore_drill_*.
set -euo pipefail
umask 077
require() { [[ -n "${!1:-}" ]] || { echo "missing environment variable: $1" >&2; exit 2; }; }
for name in RESTORE_DATABASE_URL RESTORE_TARGET_DB RESTORE_CONFIRM_TOKEN BACKUP_DATABASE_GPG \
  BACKUP_DOCUMENTS_GPG RESTORE_GPG_HOMEDIR RESTORED_STORAGE_DIR RESTORE_SOURCE_STORAGE_DIR DRILL_REPORT; do
  require "$name"
done
case "$RESTORE_TARGET_DB" in
  kanei_restore_drill_*) ;;
  *) echo 'restore drill target must use kanei_restore_drill_' >&2; exit 2 ;;
esac
script_dir=$(cd "$(dirname "$0")" && pwd)
if ! RESTORE_REPORT="$DRILL_REPORT" "$script_dir/restore-verification.sh" "$@"; then
  echo 'restore drill failed; report remains for diagnosis' >&2
  exit 1
fi
node --input-type=module - "$DRILL_REPORT" <<'JS'
import { readFile } from 'node:fs/promises';
const report = JSON.parse(await readFile(process.argv[2], 'utf8'));
if (report.passed !== true || report.schema_preflight?.ok !== true) process.exit(1);
console.log(JSON.stringify({
  passed: report.passed, target: report.target,
  table_count: report.database.tables,
  document_hashes_checked: report.documents.checked,
  schema_preflight: report.schema_preflight.ok,
  rpo_seconds: report.rpo_seconds, rto_seconds: report.rto_seconds
}));
JS
printf 'restore drill passed: %s\n' "$DRILL_REPORT"
