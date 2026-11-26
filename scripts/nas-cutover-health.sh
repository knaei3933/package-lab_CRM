#!/usr/bin/env bash
# Check API, internal Web, and optional public health endpoints. The database
# field is mandatory for the API answer; an HTTP 200 alone is not success.
# The API answers 503 (status=error, db=down) when its database is unreachable;
# the compose api healthcheck applies the same rule (200 + status ok + db ok).
set -euo pipefail
umask 077

source "$(cd "$(dirname "$0")" && pwd)/nas-cutover-common.sh"
clear_postgres_environment

for name in CUTOVER_API_HEALTH_URL CUTOVER_WEB_HEALTH_URL; do
  [[ -n "${!name:-}" ]] || { echo "missing environment variable: $name" >&2; exit 2; }
done

node --input-type=module <<'JS'
import { writeFile } from 'node:fs/promises';
const timeoutMs = Number(process.env.CUTOVER_HEALTH_TIMEOUT_MS ?? '5000');
if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
  console.error('CUTOVER_HEALTH_TIMEOUT_MS must be a positive number');
  process.exit(2);
}
const checks = [
  { label: 'api', url: process.env.CUTOVER_API_HEALTH_URL, requireDatabase: true },
  { label: 'web', url: process.env.CUTOVER_WEB_HEALTH_URL, requireDatabase: false },
  { label: 'public', url: process.env.CUTOVER_PUBLIC_HEALTH_URL, requireDatabase: false }
].filter(check => check.url);
const results = [];
let failed = false;
for (const check of checks) {
  const result = { label: check.label, ok: false };
  try {
    const response = await fetch(check.url, {
      signal: AbortSignal.timeout(timeoutMs),
      redirect: 'manual'
    });
    result.http_status = response.status;
    if (response.status >= 300 && response.status < 400) {
      result.error = 'redirect responses are rejected';
      result.ok = false;
      results.push(result);
      failed = true;
      console.log(`health failed label=${result.label} http=${result.http_status} status=none db=n/a`);
      continue;
    }
    const value = await response.json();
    result.response_status = value.status;
    result.database_state = value.db ?? null;
    result.ok = response.status === 200 && value.status === 'ok';
    if (check.requireDatabase) result.ok &&= value.db === 'ok';
  } catch {
    result.error = 'request or health JSON failed';
  }
  results.push(result);
  failed ||= !result.ok;
  console.log(`health ${result.ok ? 'ok' : 'failed'} label=${result.label} http=${result.http_status ?? 'none'} status=${result.response_status ?? 'none'} db=${result.database_state ?? 'n/a'}`);
}
if (process.env.CUTOVER_HEALTH_REPORT) {
  const report = process.env.CUTOVER_HEALTH_REPORT;
  await writeFile(report, JSON.stringify({ passed: !failed, checked_at: new Date().toISOString(), results }, null, 2) + '\n', { mode: 0o600 });
}
process.exit(failed ? 1 : 0);
JS
