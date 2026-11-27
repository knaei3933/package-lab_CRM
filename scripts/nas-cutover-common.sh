# Shared validation for NAS cutover helpers. Functions emit only non-credential
# fields and exit 2 without echoing the URL.
clear_postgres_environment() {
  # A wildcard prevents future libpq settings from becoming inherited defaults.
  # Later callers must build explicit PGDATABASE/env assignments from the
  # validated DATABASE_URL; p7/ops scripts also construct their own env maps.
  while IFS= read -r -d '' entry; do
    local variable=${entry%%=*}
    # PG_RESTORE_CMD / PG_DUMP_CMD are the operator's own tool choices and PGPASSFILE is a credential file the operator
    # names on purpose: they are not ambient libpq defaults and stay (D7). Every other PG* variable is cleared.
    case "$variable" in
      PG_RESTORE_CMD|PG_DUMP_CMD|PGPASSFILE) continue ;;
    esac
    if [[ "$variable" == PG* ]]; then
      unset "$variable"
    fi
  done < <(env -0)
}

validate_database_destination() {
  local url_name=${1:-DATABASE_URL}
  local expected_name=${2:-CUTOVER_TARGET_DB}
  local purpose=${3:-destination}
  local allow_restore_prefix=${4:-false}
  DATABASE_URL_NAME="$url_name" EXPECTED_DATABASE_NAME="$expected_name" \
  VALIDATION_PURPOSE="$purpose" ALLOW_RESTORE_PREFIX="$allow_restore_prefix" \
  node --input-type=module <<'JS'
let value;
try {
  value = process.env[process.env.DATABASE_URL_NAME ?? ''] ?? '';
  if (!/^postgres(?:ql)?:$/.test(new URL(value).protocol)) throw new Error('scheme');
  const url = new URL(value);
  if (!url.hostname || url.pathname.length <= 1) throw new Error('shape');
  if (url.search || value.includes('?')) throw new Error('query');
  let database;
  try {
    database = decodeURIComponent(url.pathname.slice(1));
  } catch {
    throw new Error('percent-decode');
  }
  if (!database) throw new Error('database');
  if (/[\u0000-\u0020\u007f]/.test(database)) throw new Error('database-control-or-space');
  if (['kanei_crm_mvp', 'kanei_crm_mvp_test', 'postgres', 'template0', 'template1'].includes(database.toLowerCase())) {
    throw new Error('protected');
  }
  if (process.env.ALLOW_RESTORE_PREFIX === 'true') {
    if (!database.startsWith('kanei_restore_drill_')) throw new Error('restore-prefix');
    if (database.includes('prod') || database.includes('production')) throw new Error('protected-restore');
  }
  const expected = process.env[process.env.EXPECTED_DATABASE_NAME ?? ''] ?? '';
  if (expected) {
    if (/[\u0000-\u0020\u007f]/.test(expected)) throw new Error('expected-control-or-space');
    if (database !== expected) throw new Error('mismatch');
  }
  console.log(`target_database=${database}`);
} catch (error) {
  const reason = error instanceof Error ? error.message : 'invalid';
  const reasonText = {
    scheme: 'must use postgres:// or postgresql://',
    query: 'must not contain a query string',
    shape: 'must contain a host and database name',
    database: 'must contain a database name',
    'database-control-or-space': 'database name must not contain whitespace or control characters',
    'expected-control-or-space': 'confirmation database name must not contain whitespace or control characters',
    protected: 'refuses protected destination database',
    'protected-expected': 'refuses protected confirmation database name',
    'restore-prefix': 'restore database must start with kanei_restore_drill_',
    'protected-restore': 'restore database name must not contain prod/production',
    mismatch: 'confirmation database name does not match DATABASE_URL',
    'percent-decode': 'database name percent-encoding is invalid'
  }[reason] ?? 'is invalid';
  console.error(`${process.env.VALIDATION_PURPOSE ?? 'database URL'} ${reasonText}; connection details were not printed`);
  process.exit(2);
}
JS
}
