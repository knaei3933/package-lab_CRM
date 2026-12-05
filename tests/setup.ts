import 'dotenv/config';
import { parse } from 'pg-connection-string';

// Named so scratch databases remain explicit and are visually distinct from the
// shared kanei_crm_mvp_test database. The base name and up to 40 suffix bytes
// are accepted; no other database name, host or port is allowed.
const ISOLATED_TEST_DATABASE = /^kanei_crm_mvp_test(?:_[a-z0-9_]{1,40})?$/;
const OVERRIDING_QUERY_KEYS = new Set(['host', 'hostaddr', 'port', 'options', 'dbname']);
const ALLOWED_QUERY_KEYS = new Set(['application_name']);

export function isIsolatedTestDatabaseUrl(url: string): boolean {
  if (typeof url !== 'string' || url.length === 0 || url.includes('#') || url.includes('%')) return false;
  if ((url.match(/@/g) ?? []).length > 2) return false;

  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    return false;
  }
  if (parsedUrl.protocol !== 'postgres:' && parsedUrl.protocol !== 'postgresql:') return false;
  if (parsedUrl.hash !== '') return false;
  if (parsedUrl.username === '' && parsedUrl.password === '') return false;

  const queryEntries = [...parsedUrl.searchParams.keys()];
  for (const key of queryEntries) {
    if (OVERRIDING_QUERY_KEYS.has(key.toLowerCase())) return false;
    if (!ALLOWED_QUERY_KEYS.has(key)) return false;
  }
  for (const key of new Set(queryEntries)) {
    if (parsedUrl.searchParams.getAll(key).length > 1) return false;
  }

  let config: ReturnType<typeof parse>;
  try {
    config = parse(url);
  } catch {
    return false;
  }
  if (config.host !== '127.0.0.1') return false;
  if (config.port !== '5434') return false;
  return ISOLATED_TEST_DATABASE.test(config.database ?? '');
}

// Tests truncate tables. Only the isolated test database may be the target:
// the main kanei_crm_mvp database holds the real accounts and demo data, and a
// substring check on "/kanei_crm_mvp" would let it through.
const url = process.env.DATABASE_URL;
if (!url || !isIsolatedTestDatabaseUrl(url)) {
  throw new Error('Tests require the isolated kanei_crm_mvp_test database on 127.0.0.1:5434');
}
