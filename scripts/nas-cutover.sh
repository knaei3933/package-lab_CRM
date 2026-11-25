#!/usr/bin/env bash
# Kanei NAS cutover helper. DRYRUN is the default and prints only. The apply
# path requires --apply, a typed destination database name, and the pre-cutover
# backup health gate. It never starts Docker, changes systemd, or prints the
# database URL/password.
set -euo pipefail
umask 077

repo_root=$(cd "$(dirname "$0")/.." && pwd)

usage() {
  cat >&2 <<'EOF'
usage: nas-cutover.sh [full|backup|preflight|migrate|documents] [--apply --confirm-db TARGET_DB]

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

Without --apply nothing is created, written, migrated, or connected.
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
while (( "$#" > 0 )); do
  case "$1" in
    --apply) apply=true; shift ;;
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

# URL parsing stays inside Node; only non-credential fields are printed.
url_fields=$(DATABASE_URL="$DATABASE_URL" CUTOVER_TARGET_DB="$CUTOVER_TARGET_DB" node --input-type=module <<'JS'
const value = process.env.DATABASE_URL ?? '';
try {
  const url = new URL(value);
  if (!url.hostname || url.pathname.length <= 1) throw new Error('shape');
  if (url.search) throw new Error('query');
  const database = decodeURIComponent(url.pathname.slice(1));
  if (!database) throw new Error('database');
  const expected = process.env.CUTOVER_TARGET_DB ?? '';
  if (database !== expected) {
    console.error('CUTOVER_TARGET_DB does not match DATABASE_URL; connection details were not printed');
    process.exit(2);
  }
  console.log(`target_database=${database}`);
  console.log(`target_port=${url.port || '5432'}`);
} catch (error) {
  if (error.message === 'query') {
    console.error('DATABASE_URL must not contain a query string; connection details were not printed');
  } else {
    console.error('DATABASE_URL is invalid; connection details were not printed');
  }
  process.exit(2);
}
JS
) || exit 2
# shellcheck disable=SC2312
target_database=$(printf '%s\n' "$url_fields" | sed -n 's/^target_database=//p')

case "$target_database" in
  kanei_crm_mvp|kanei_crm_mvp_test|postgres|template0|template1)
    die "refusing protected destination database: $target_database" ;;
esac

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

migration_count=$(DATABASE_URL='' node --input-type=module <<'JS'
import { readFileSync } from 'node:fs';
const journal = JSON.parse(readFileSync(process.cwd() + '/packages/db/drizzle/meta/_journal.json', 'utf8'));
console.log(journal.entries.length);
JS
)
[[ "$migration_count" == 35 ]] || die "this build expects 35 migrations, found $migration_count"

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
  if [[ "$mode" == full || "$mode" == backup ]]; then
    echo 'plan: run scripts/backup-health-check.sh and require the pre-cutover backup to pass'
  fi
  if [[ "$mode" == full || "$mode" == migrate ]]; then
    echo 'plan: run drizzle-kit migrate against the confirmed target database'
    echo 'plan: run scripts/run-schema-preflight.mjs and require 35/35 migrations'
  fi
  if [[ "$mode" == full || "$mode" == documents ]]; then
    echo 'plan: validate the empty private document root without creating it'
    echo 'plan: no Docker, systemd, cron, network listener, or traffic change is made by this script'
  fi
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
  echo 'stage: backup health'
  BACKUP_ROOT="$BACKUP_ROOT" BACKUP_SECONDARY_ROOT="$BACKUP_SECONDARY_ROOT" \
    BACKUP_STATE_DIR="$BACKUP_STATE_DIR" \
    "$repo_root/scripts/backup-health-check.sh"
}

run_migration() {
  echo "stage: database migration target_database=$target_database"
  (cd "$repo_root" && npx drizzle-kit migrate)
  local report="$CUTOVER_REPORT_DIR/schema-preflight-$(date -u +%Y%m%dT%H%M%SZ).json"
  PGDATABASE="$target_database" DATABASE_URL="$DATABASE_URL" \
    "$repo_root/node_modules/.bin/tsx" "$repo_root/scripts/run-schema-preflight.mjs" \
    --report "$report" --database-url-env DATABASE_URL
  echo "stage: migration preflight report=$report"
}

case "$mode" in
  full)
    backup_health
    run_migration
    echo 'stage: document root validation'
    validate_documents
    ;;
  backup) backup_health ;;
  preflight) echo 'preflight passed; no connection or write was made' ;;
  migrate)
    run_migration
    ;;
  documents)
    echo 'stage: document root validation'
    validate_documents
    ;;
esac

echo "cutover helper mode completed: $mode target_database=$target_database"
