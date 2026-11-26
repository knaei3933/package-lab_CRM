#!/usr/bin/env bash
# Failure detector for scheduled backups. Returns non-zero when the newest fully
# verified success is too old, incomplete, missing a secondary copy, or altered.
# Optional:
#   BACKUP_MAX_AGE_HOURS       default 26
#   BACKUP_HEALTH_ALERT_CMD    command reading "<subject>\n<body>" on stdin
set -euo pipefail
umask 077
: "${BACKUP_ROOT:?BACKUP_ROOT is required}"
: "${BACKUP_STATE_DIR:?BACKUP_STATE_DIR is required}"
max_age_hours=${BACKUP_MAX_AGE_HOURS:-26}
[[ "$max_age_hours" =~ ^[0-9]+([.][0-9]+)?$ ]] || { echo 'BACKUP_MAX_AGE_HOURS must be numeric' >&2; exit 2; }
state="$BACKUP_STATE_DIR/last-success.json"
health_tmp=$(mktemp "${TMPDIR:-/tmp}/kanei-health-XXXXXX.json")
chmod 0600 "$health_tmp"
cleanup_status=0
trap 'cleanup_status=$?; mv -f "$health_tmp" "$BACKUP_STATE_DIR/last-health.json" 2>/dev/null || rm -f -- "$health_tmp"; exit "$cleanup_status"' EXIT

if ! BACKUP_ROOT="$BACKUP_ROOT" BACKUP_STATE_DIR="$BACKUP_STATE_DIR" \
  STATE_PATH="$state" MAX_AGE_HOURS="$max_age_hours" HEALTH_PATH="$health_tmp" \
  node --input-type=module <<'JS'
import { createHash } from 'node:crypto';
import { access, readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
const env = process.env;
let state;
try { state = JSON.parse(await readFile(env.STATE_PATH, 'utf8')); } catch {
  await writeFile(env.HEALTH_PATH, JSON.stringify({passed:false, reason:'success state missing or unreadable', checked_at:new Date().toISOString()}, null, 2)+'\n');
  process.exit(1);
}
const root = resolve(env.BACKUP_ROOT);
const problems = [];
const warnings = [];
const now = Date.now();
const ageHours = state.completed_at ? (now - Date.parse(state.completed_at)) / 3600000 : Number.POSITIVE_INFINITY;
if (state.status !== 'success' || state.verified !== true || state.secondary_copied !== true) problems.push('success state is incomplete');
if (!Number.isFinite(ageHours) || ageHours > Number(env.MAX_AGE_HOURS)) problems.push(`success age is ${Number.isFinite(ageHours) ? ageHours.toFixed(2) : 'unknown'} hours`);
const report = state.restore_report ? `${state.restore_report}.verified` : '';
let lastAttempt = {};
try { lastAttempt = JSON.parse(await readFile(resolve(env.BACKUP_STATE_DIR) + '/last-attempt.json', 'utf8')); } catch {}
if (lastAttempt.status === 'failed' &&
    (!state.completed_at || !lastAttempt.failed_at || Date.parse(lastAttempt.failed_at) > Date.parse(state.completed_at))) {
  problems.push('latest backup attempt failed');
}
if (lastAttempt.status === 'retention_cleanup_failed' || lastAttempt.status === 'publication_cleanup_failed') {
  warnings.push(`latest backup cleanup failed (${lastAttempt.status}); the published backup remains`);
}
if (!report) problems.push('restore report is missing');
else {
  try {
    const value = JSON.parse(await readFile(report, 'utf8'));
    if (value.passed !== true) problems.push('restore report does not pass');
  } catch { problems.push('restore report is unreadable'); }
}
const rootPrefix = `${root}/`;
for (const kind of ['database', 'documents', 'manifest']) {
  const primary = state.primary?.[kind];
  const secondary = state.secondary?.[kind];
  const expected = state.hashes?.[kind];
  for (const [destination, path] of [['primary', primary], ['secondary', secondary]]) {
    if (typeof path !== 'string') { problems.push(`${destination} ${kind} path is missing`); continue; }
    if (destination === 'primary' && !resolve(path).startsWith(rootPrefix)) problems.push(`primary ${kind} is outside BACKUP_ROOT`);
    try {
      const actual = createHash('sha256').update(await readFile(path)).digest('hex');
      if (actual !== expected) problems.push(`${destination} ${kind} hash mismatch`);
    } catch { problems.push(`${destination} ${kind} is unreadable or missing`); }
  }
}
await writeFile(env.HEALTH_PATH, JSON.stringify({
  passed: problems.length === 0,
  checked_at: new Date().toISOString(),
  success_completed_at: state.completed_at ?? null,
  age_hours: Number.isFinite(ageHours) ? Number(ageHours.toFixed(3)) : null,
  problems,
  warnings
}, null, 2) + '\n');
for (const warning of warnings) console.error(`warning: ${warning}`);
if (problems.length) {
  for (const problem of problems) console.error(problem);
  process.exit(1);
}
JS
then
  status='failed'
  subject='KANEI backup health FAILED'
  result=1
else
  status='passed'
  subject='KANEI backup health passed'
  result=0
fi

if [[ "$status" == failed && -n "${BACKUP_HEALTH_ALERT_CMD:-}" ]]; then
  printf '%s\n%s\n' "$subject" "inspect $health_tmp and the backup state/log; no secret values are included" \
    | bash -c -- "$BACKUP_HEALTH_ALERT_CMD" || true
fi
printf 'backup health: %s\n' "$status"
exit "$result"
