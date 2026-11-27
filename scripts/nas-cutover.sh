#!/usr/bin/env bash
# Kanei NAS cutover helper. DRYRUN is the default and prints only. Every apply
# path that changes the database requires --apply, a typed destination database
# name, document preflight, and a passing pre-cutover backup health gate. It
# never starts Docker, changes systemd, or prints the database URL/password.
set -euo pipefail
umask 077

repo_root=$(cd "$(dirname "$0")/.." && pwd)
source "$repo_root/scripts/nas-cutover-common.sh"
clear_postgres_environment
# Production uses repository scripts; a caller may prepend a test stub.
PATH="$PATH:$repo_root/scripts"

usage() {
  cat >&2 <<'EOF'
usage: nas-cutover.sh [full|backup|preflight|migrate|documents] [--apply --confirm-db TARGET_DB [--ack-backup-warning]]

Required environment:
  DATABASE_URL          target database URL without a query string
  CUTOVER_TARGET_DB     database name typed independently and matched to the URL
  DOCUMENT_STORAGE_DIR  existing, empty, non-symlink private document directory
  BACKUP_ROOT           verified backup primary root
  BACKUP_SECONDARY_ROOT verified backup secondary root
  BACKUP_STATE_DIR      backup state directory containing last-success.json

Optional:
  CUTOVER_MIN_FREE_MB   default 1024
  BACKUP_MAX_AGE_HOURS  backup-health maximum age
  CUTOVER_REPORT_DIR    existing report directory; required by --apply

backup-health-check.sh may pass with a warning (for example
retention_cleanup_failed: the backup was published and verified but old files
were not pruned). The backup stage then stops. After a person has checked the
backup directories, rerun with --ack-backup-warning to continue.

Without --apply nothing is created, written, migrated, or connected.
Every migrate/full apply runs document and migration-shape preflight, then
backup health, before the database is changed.
EOF
}

die() { echo "nas-cutover: $*" >&2; exit 2; }
require_env() { [[ -n "${!1:-}" ]] || die "missing environment variable: $1"; }

mode=${1:-full}
case "$mode" in
  full|backup|preflight|migrate|documents) ;;
  -h|--help) usage; exit 0 ;;
  *) usage; exit 64 ;;
esac
shift || true

apply=false
confirm_db=''
ack_backup_warning=false
while (( "$#" > 0 )); do
  case "$1" in
    --apply) apply=true; shift ;;
    --ack-backup-warning) ack_backup_warning=true; shift ;;
    --confirm-db)
      (( "$#" >= 2 )) || die '--confirm-db requires the target database name'
      confirm_db=$2; shift 2 ;;
    *) usage; exit 64 ;;
  esac
done

for name in DATABASE_URL CUTOVER_TARGET_DB DOCUMENT_STORAGE_DIR BACKUP_ROOT \
  BACKUP_SECONDARY_ROOT BACKUP_STATE_DIR; do
  require_env "$name"
done

validated_target=$(validate_database_destination DATABASE_URL CUTOVER_TARGET_DB 'destination database' false) || exit 2
target_database=${validated_target#target_database=}

minimum_free_mb=${CUTOVER_MIN_FREE_MB:-1024}
[[ "$minimum_free_mb" =~ ^[0-9]+$ ]] || die 'CUTOVER_MIN_FREE_MB must be a non-negative integer'

check_path() {
  local label=$1 path=$2
  [[ -e "$path" ]] || die "$label does not exist: $path"
  [[ -d "$path" ]] || die "$label is not a directory: $path"
  [[ ! -L "$path" ]] || die "$label must not be a symlink: $path"
}

check_path 'DOCUMENT_STORAGE_DIR' "$DOCUMENT_STORAGE_DIR"
check_path 'BACKUP_ROOT' "$BACKUP_ROOT"
check_path 'BACKUP_SECONDARY_ROOT' "$BACKUP_SECONDARY_ROOT"
check_path 'BACKUP_STATE_DIR' "$BACKUP_STATE_DIR"
[[ -f "$BACKUP_STATE_DIR/last-success.json" ]] || die 'verified pre-cutover backup success marker is missing'

check_free_space() {
  local label=$1 path=$2 available_kb
  available_kb=$(df -P "$path" | awk 'NR == 2 { print $4 }')
  [[ "$available_kb" =~ ^[0-9]+$ ]] || die "free-space inspection failed for $label"
  (( available_kb / 1024 >= minimum_free_mb )) || die "insufficient free space at $label: required ${minimum_free_mb} MB"
}
check_free_space 'DOCUMENT_STORAGE_DIR' "$DOCUMENT_STORAGE_DIR"
check_free_space 'BACKUP_ROOT' "$BACKUP_ROOT"
check_free_space 'BACKUP_SECONDARY_ROOT' "$BACKUP_SECONDARY_ROOT"

if [[ "$apply" == true && -n "${CUTOVER_MIGRATIONS_DIR:-}" ]]; then
  die 'CUTOVER_MIGRATIONS_DIR is test-only and may not override an apply path'
fi
migrations_dir=${CUTOVER_MIGRATIONS_DIR:-$repo_root/packages/db/drizzle}
migration_count=$(MIGRATIONS_DIR="$migrations_dir" node --input-type=module <<'JS'
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
const dir = process.env.MIGRATIONS_DIR ?? '';
let journal;
try {
  journal = JSON.parse(readFileSync(join(dir, 'meta/_journal.json'), 'utf8'));
} catch {
  console.error('migration journal is unreadable JSON');
  process.exit(2);
}
if (!journal || !Array.isArray(journal.entries)) {
  console.error('migration journal has no entries array');
  process.exit(2);
}
if (journal.entries.some(entry => !entry || typeof entry !== 'object' || typeof entry.tag !== 'string')) {
  console.error('migration journal entry is invalid');
  process.exit(2);
}
let tags;
try {
  tags = journal.entries.map(entry => {
    if (!/^[0-9]{4}_[a-z0-9_]+$/.test(entry.tag)) throw new Error(`invalid journal tag: ${entry.tag}`);
    if (!existsSync(join(dir, `${entry.tag}.sql`))) throw new Error(`journal SQL missing: ${entry.tag}`);
    return entry.tag;
  });
  if (new Set(tags).size !== tags.length) throw new Error('duplicate journal tag');
  const files = readdirSync(dir).filter(name => /^[0-9]{4}_[a-z0-9_]+\.sql$/.test(name));
  const extra = files.filter(name => !tags.includes(name.replace(/\.sql$/, '')));
  if (files.length !== tags.length || extra.length > 0) {
    throw new Error(`journal/SQL count mismatch: journal=${tags.length} sql=${files.length} extra=${extra.length}`);
  }
} catch (error) {
  // One short line and rc 2, like the other journal refusals: never a stack trace.
  console.error(`migration journal is invalid: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(2);
}
console.log(tags.length);
JS
)

# One source of truth for both DRYRUN and apply stage order.
readonly -a full_stage_order=(documents backup migration)
readonly -a backup_stage_order=(backup)
readonly -a preflight_stage_order=(preflight)
readonly -a migrate_stage_order=(documents backup migration)
readonly -a documents_stage_order=(documents)
mode_stages=()
set_mode_stages() {
  case "$mode" in
    full) mode_stages=("${full_stage_order[@]}") ;;
    backup) mode_stages=("${backup_stage_order[@]}") ;;
    preflight) mode_stages=("${preflight_stage_order[@]}") ;;
    migrate) mode_stages=("${migrate_stage_order[@]}") ;;
    documents) mode_stages=("${documents_stage_order[@]}") ;;
  esac
}
set_mode_stages

stage_plan() {
  local stage=$1
  echo "plan: stage=$stage"
  case "$stage" in
    documents) echo 'plan: action=document root validation' ;;
    backup) echo 'plan: action=backup health' ;;
    migration)
      echo 'plan: action=database migration'
      echo "plan: action=schema preflight journal_count=$migration_count"
      ;;
    preflight) echo 'plan: action=local destination validation only' ;;
  esac
}

validate_documents() {
  local stats
  stats=$(DOCUMENT_STORAGE_DIR="$DOCUMENT_STORAGE_DIR" node --input-type=module <<'JS'
import { lstat } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import { access, constants, realpath } from 'node:fs/promises';
import { resolve } from 'node:path';
const root = process.env.DOCUMENT_STORAGE_DIR ?? '';
const stats = await lstat(root);
if (stats.isSymbolicLink()) throw new Error('symlink');
if (!stats.isDirectory()) throw new Error('not-directory');
const real = await realpath(root);
if (real !== resolve(root)) throw new Error('symlink-component');
await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
if ((await readdir(root)).length !== 0) throw new Error('not-empty');
console.log('documents: empty private directory validated');
JS
) || die 'DOCUMENT_STORAGE_DIR must be an existing, non-symlink, empty private directory'
  echo "$stats"
}

plan() {
  echo "mode=$mode apply=false target_database=$target_database migrations=$migration_count"
  local stage
  for stage in "${mode_stages[@]}"; do stage_plan "$stage"; done
  echo 'plan: remaining compose/start/TLS/traffic steps are operator-controlled in the runbook'
}

if [[ "$apply" == false ]]; then
  plan
  validate_documents >/dev/null
  echo 'DRYRUN passed; no state was changed'
  exit 0
fi

[[ "$confirm_db" == "$target_database" ]] || die 'confirmation database name does not match CUTOVER_TARGET_DB'
require_env CUTOVER_REPORT_DIR
check_path 'CUTOVER_REPORT_DIR' "$CUTOVER_REPORT_DIR"
[[ -w "$CUTOVER_REPORT_DIR" ]] || die 'CUTOVER_REPORT_DIR is not writable'

backup_health() {
  local err rc=0
  err=$(mktemp) || die 'cannot create a temporary file for backup health output'
  BACKUP_ROOT="$BACKUP_ROOT" BACKUP_SECONDARY_ROOT="$BACKUP_SECONDARY_ROOT" \
    BACKUP_STATE_DIR="$BACKUP_STATE_DIR" \
    backup-health-check.sh 2> "$err" || rc=$?
  cat "$err" >&2
  local warned=false
  grep -q '^warning:' "$err" && warned=true
  rm -f "$err"
  (( rc == 0 )) || exit "$rc"
  if [[ "$warned" == true ]]; then
    if [[ "$ack_backup_warning" == true ]]; then
      echo 'backup health warning acknowledged by --ack-backup-warning (a person checked the backup)' >&2
    else
      die 'backup health passed with a warning; stopping. Check the backup directories by hand, then rerun with --ack-backup-warning'
    fi
  fi
}

run_migration() {
  (cd "$repo_root" && npx drizzle-kit migrate)
  local report="$CUTOVER_REPORT_DIR/schema-preflight-$(date -u +%Y%m%dT%H%M%SZ).json"
  PGDATABASE="$target_database" DATABASE_URL="$DATABASE_URL" \
    "$repo_root/node_modules/.bin/tsx" "$repo_root/scripts/run-schema-preflight.mjs" \
    --report "$report" --database-url-env DATABASE_URL
  MIGRATION_COUNT="$migration_count" REPORT_PATH="$report" node --input-type=module <<'JS'
import { readFile } from 'node:fs/promises';
const report = JSON.parse(await readFile(process.env.REPORT_PATH ?? '', 'utf8'));
const required = Number(process.env.MIGRATION_COUNT);
if (report.ok !== true || report.applied !== required || report.required !== required) {
  console.error(`migration ledger does not match journal: applied=${report.applied} required=${report.required} journal=${required}`);
  process.exit(1);
}
JS
  echo "stage: migration preflight report=$report"
}

run_stage() {
  local stage=$1
  echo "stage: stage=$stage"
  case "$stage" in
    documents) validate_documents ;;
    backup) backup_health ;;
    migration) run_migration ;;
    preflight) echo 'preflight passed; no connection or write was made' ;;
  esac
}

for stage in "${mode_stages[@]}"; do run_stage "$stage"; done

echo "cutover helper mode completed: $mode target_database=$target_database"
