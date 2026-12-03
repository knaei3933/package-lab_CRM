import 'dotenv/config';

// Named so scratch databases remain explicit and are visually distinct from the
// shared kanei_crm_mvp_test database. The base name and up to 40 suffix bytes
// are accepted; no other database name, host or port is allowed.
export function isIsolatedTestDatabaseUrl(url: string): boolean {
  return /@127\.0\.0\.1:5434\/kanei_crm_mvp_test(?:_[a-z0-9_]{1,40})?(?:\?|$)/.test(url);
}

// Tests truncate tables. Only the isolated test database may be the target:
// the main kanei_crm_mvp database holds the real accounts and demo data, and a
// substring check on "/kanei_crm_mvp" would let it through.
const url = process.env.DATABASE_URL;
if (!url || !isIsolatedTestDatabaseUrl(url)) {
  throw new Error('Tests require the isolated kanei_crm_mvp_test database on 127.0.0.1:5434');
}
