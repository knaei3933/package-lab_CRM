#!/usr/bin/env bash
# Tiered retention for a verified backup set. This script is intentionally
# dry-run by default and refuses to use a backup that has no fresh restore proof.
# Required environment:
#   BACKUP_ROOT, BACKUP_STATE_DIR
# Optional:
#   BACKUP_DAILY_KEEP   default 7
#   BACKUP_WEEKLY_KEEP  default 4
#   BACKUP_PRUNE_MAX_DELETE default 100
# Usage:
#   prune-kanei-backups.sh                       # print the plan
#   prune-kanei-backups.sh --execute --timestamp UTCSTAMP
set -euo pipefail
umask 077

mode=plan
requested_timestamp=
while (($#)); do
  case "$1" in
    --execute) mode=execute; shift ;;
    --timestamp)
      [[ $# -ge 2 ]] || { echo '--timestamp requires a value' >&2; exit 2; }
      requested_timestamp=$2; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ "$requested_timestamp" =~ ^[0-9]{14}$ ]] || { echo 'a valid --timestamp is required' >&2; exit 2; }
: "${BACKUP_ROOT:?BACKUP_ROOT is required}"
: "${BACKUP_SECONDARY_ROOT:?BACKUP_SECONDARY_ROOT is required}"
: "${BACKUP_STATE_DIR:?BACKUP_STATE_DIR is required}"
daily_keep=${BACKUP_DAILY_KEEP:-7}
weekly_keep=${BACKUP_WEEKLY_KEEP:-4}
max_delete=${BACKUP_PRUNE_MAX_DELETE:-100}
retention_days=${BACKUP_RETENTION_DAYS:-35}
[[ "$daily_keep" =~ ^[0-9]+$ && "$weekly_keep" =~ ^[0-9]+$ && "$max_delete" =~ ^[0-9]+$ ]] || {
  echo 'retention and deletion-limit values must be integers' >&2; exit 2;
}
[[ "$retention_days" =~ ^[0-9]+$ ]] || { echo 'BACKUP_RETENTION_DAYS must be an integer' >&2; exit 2; }
(( daily_keep > 0 || weekly_keep > 0 )) || { echo 'refusing a zero-retention policy' >&2; exit 2; }

state="$BACKUP_STATE_DIR/last-success.json"
report="$BACKUP_STATE_DIR/restore-${requested_timestamp}.json.verified"
[[ -r "$state" && -r "$report" ]] || { echo 'verified success state is missing' >&2; exit 2; }

# State, hash, and restore-proof checks create the delete gate. The current
# timestamp is also explicitly excluded below, so the newest set is never a target.
plan_file=$(mktemp "${TMPDIR:-/tmp}/kanei-prune-plan-XXXXXX.json")
chmod 0600 "$plan_file"
cleanup_status=0
trap 'cleanup_status=$?; rm -f -- "$plan_file"; exit "$cleanup_status"' EXIT

if ! BACKUP_ROOT="$BACKUP_ROOT" BACKUP_STATE_DIR="$BACKUP_STATE_DIR" \
  BACKUP_SECONDARY_ROOT="$BACKUP_SECONDARY_ROOT" \
  REQUESTED_TIMESTAMP="$requested_timestamp" DAILY_KEEP="$daily_keep" \
  WEEKLY_KEEP="$weekly_keep" MAX_DELETE="$max_delete" RETENTION_DAYS="$retention_days" \
  STATE_PATH="$state" REPORT_PATH="$report" \
  PLAN_PATH="$plan_file" node --input-type=module <<'JS'
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';
const env = process.env;
const state = JSON.parse(await readFile(env.STATE_PATH, 'utf8'));
const report = JSON.parse(await readFile(env.REPORT_PATH, 'utf8'));
if (state.status !== 'success' || state.verified !== true || state.secondary_copied !== true ||
    state.timestamp !== env.REQUESTED_TIMESTAMP || report.passed !== true) {
  console.error('current backup is not a fully verified success');
  process.exit(1);
}
const root = resolve(env.BACKUP_ROOT);
const secondaryRoot = resolve(env.BACKUP_SECONDARY_ROOT);
const kinds = [
  ['database', 'kanei-database-', '.dump.gpg'],
  ['documents', 'kanei-documents-', '.tar.gpg'],
  ['manifest', 'kanei-manifest-', '.json.gpg']
];
const currentPrimary = {};
const currentSecondary = {};
for (const [kind, prefix, suffix] of kinds) {
  const path = resolve(state.primary[kind]);
  const secondaryPath = resolve(state.secondary[kind]);
  const expected = `${prefix}${state.timestamp}${suffix}`;
  if (isAbsolute(path) === false || !path.startsWith(`${root}/`) || !path.endsWith(expected)) {
    console.error(`current ${kind} is outside BACKUP_ROOT or has an unexpected name`);
    process.exit(1);
  }
  const actual = createHash('sha256').update(await readFile(path)).digest('hex');
  if (actual !== state.hashes[kind]) {
    console.error(`current ${kind} hash mismatch; deletion is disabled`);
    process.exit(1);
  }
  const secondaryActual = createHash('sha256').update(await readFile(secondaryPath)).digest('hex');
  if (secondaryActual !== state.hashes[kind]) {
    console.error(`current secondary ${kind} hash mismatch; deletion is disabled`);
    process.exit(1);
  }
  currentPrimary[kind] = path;
  currentSecondary[kind] = secondaryPath;
}
const names = new Set();
const secondaryNames = new Set();
for (const entry of await readdir(root, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const match = entry.name.match(/^kanei-database-([0-9]{14})\.dump\.gpg$/);
  if (match) names.add(match[1]);
}
for (const entry of await readdir(secondaryRoot, { withFileTypes: true })) {
  if (!entry.isFile()) continue;
  const match = entry.name.match(/^kanei-database-([0-9]{14})\.dump\.gpg$/);
  if (match) secondaryNames.add(match[1]);
}
for (const timestamp of [...new Set([...names, ...secondaryNames])].filter(value => value !== state.timestamp).sort()) {
  const primaryPresent = names.has(timestamp);
  const secondaryPresent = secondaryNames.has(timestamp);
  if (primaryPresent !== secondaryPresent) {
    console.error(`warning: old backup set ${timestamp} exists only on ${primaryPresent ? 'primary' : 'secondary'}; retention will not delete incomplete sets`);
  }
}
const candidates = [];
for (const timestamp of [...names].filter(value => value !== state.timestamp).sort().reverse()) {
  const paths = [
    ...kinds.map(([, prefix, suffix]) => `${root}/${prefix}${timestamp}${suffix}`),
    ...kinds.map(([, prefix, suffix]) => `${secondaryRoot}/${prefix}${timestamp}${suffix}`)
  ];
  const hashes = [];
  try {
    for (const path of paths) hashes.push(createHash('sha256').update(await readFile(path)).digest('hex'));
  } catch {
    continue; // incomplete historical sets are intentionally never partially deleted here
  }
  const date = new Date(`${timestamp.slice(0, 4)}-${timestamp.slice(4, 6)}-${timestamp.slice(6, 8)}T${timestamp.slice(8, 10)}:${timestamp.slice(10, 12)}:${timestamp.slice(12, 14)}Z`);
  if (Number.isNaN(date.getTime())) continue;
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const dayNumber = (target.getTime() / 86400000) | 0;
  const isoThursday = new Date(target);
  isoThursday.setUTCDate(isoThursday.getUTCDate() + 3 - ((isoThursday.getUTCDay() + 6) % 7));
  const week1 = new Date(Date.UTC(isoThursday.getUTCFullYear(), 0, 4));
  const week = 1 + Math.round(((isoThursday.getTime() - week1.getTime()) / 86400000 - 3 + ((week1.getUTCDay() + 6) % 7)) / 7);
  const currentDate = new Date(`${env.REQUESTED_TIMESTAMP.slice(0, 4)}-${env.REQUESTED_TIMESTAMP.slice(4, 6)}-${env.REQUESTED_TIMESTAMP.slice(6, 8)}T${env.REQUESTED_TIMESTAMP.slice(8, 10)}:${env.REQUESTED_TIMESTAMP.slice(10, 12)}:${env.REQUESTED_TIMESTAMP.slice(12, 14)}Z`);
  const ageDays = (currentDate.getTime() - date.getTime()) / 86400000;
  candidates.push({ timestamp, date: date.toISOString().slice(0, 10), week: `${isoThursday.getUTCFullYear()}-W${String(week).padStart(2, '0')}`, paths, ageDays });
}
const retained = new Set();
const seenWeeks = new Set();
for (const item of candidates) {
  if (seenWeeks.size < Number(env.WEEKLY_KEEP) && !seenWeeks.has(item.week)) {
    seenWeeks.add(item.week); retained.add(item.timestamp);
  }
}
const seenDays = new Set();
for (const item of candidates) {
  if (seenDays.size < Number(env.DAILY_KEEP) && !seenDays.has(item.date)) {
    seenDays.add(item.date); retained.add(item.timestamp);
  }
}
const deletions = candidates.filter(item => !retained.has(item.timestamp) || item.ageDays > Number(env.RETENTION_DAYS)).flatMap(item => item.paths);
if (deletions.length > Number(env.MAX_DELETE)) {
  console.error(`planned deletion ${deletions.length} exceeds BACKUP_PRUNE_MAX_DELETE ${env.MAX_DELETE}; deletion is disabled`);
  process.exit(1);
}
await writeFile(env.PLAN_PATH, JSON.stringify({
  current: state.timestamp, retained: [...retained].sort().reverse(), deletions
}, null, 2) + '\n');
JS
then
  exit 1
fi

node --input-type=module - "$plan_file" <<'JS'
import { readFile } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.argv[2], 'utf8'));
console.log(`current verified: ${plan.current}`);
console.log(`retained old sets: ${plan.retained.length}`);
console.log(`deletion candidates: ${plan.deletions.length}`);
for (const path of plan.deletions) console.log(path);
JS

if [[ "$mode" == execute ]]; then
  node --input-type=module - "$plan_file" <<'JS'
import { readFile } from 'node:fs/promises';
import { unlink } from 'node:fs/promises';
const plan = JSON.parse(await readFile(process.argv[2], 'utf8'));
const current = plan.current;
for (const path of plan.deletions) {
  if (!path.includes(`-${current}.`)) await unlink(path);
}
JS
  echo 'retention execution complete'
else
  echo 'dry run: no files were deleted'
fi
