#!/usr/bin/env node
// Runs the application's schema preflight against the libpq target named by
// PGDATABASE. No connection URL or password is accepted as a command argument.
import { writeFile } from 'node:fs/promises';
import { createDatabase } from '../packages/db/src/index.js';
import { checkSchemaPreflight, requiredMigrations } from '../apps/api/src/schema-preflight.js';

function option(name) {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}
const reportPath = option('report');
const databaseUrlName = option('database-url-env');
if (!reportPath || !databaseUrlName || !process.env[databaseUrlName]) {
  console.error('--report and --database-url-env are required');
  process.exit(2);
}
const database = process.env.PGDATABASE;
if (!database || ['kanei_crm_mvp', 'kanei_crm_mvp_test'].includes(database) || /(^|_)(prod|production)(_|$)/i.test(database)) {
  console.error('refusing protected schema-preflight target');
  process.exit(2);
}
const { db, pool } = createDatabase(process.env[databaseUrlName]);
try {
  const result = await checkSchemaPreflight(db, requiredMigrations());
  await writeFile(reportPath, JSON.stringify({ target: database, ...result }, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(result));
  if (!result.ok) {
    console.error('application schema-preflight failed');
    process.exit(1);
  }
} finally {
  await pool.end();
}
