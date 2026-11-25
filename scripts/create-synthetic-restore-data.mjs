#!/usr/bin/env node
// Generates synthetic data at a configurable size for an isolated database.
// The target must use the kanei_restore_drill_ prefix and must already have the
// CRM migrations. Existing accounts and databases are never touched.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, open, writeFile, writeFile as write } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import pg from 'pg';

function option(name) {
  const args = process.argv.slice(2);
  const index = args.indexOf(`--${name}`);
  return index >= 0 && index + 1 < args.length ? args[index + 1] : undefined;
}
const database = process.env.PGDATABASE;
const storageRoot = option('storage-root');
const reportPath = option('report');
const projects = Number(option('projects') ?? 100);
const documentsPerProject = Number(option('documents-per-project') ?? 5);
const bytes = Number(option('bytes') ?? 65536);
if (!database || !storageRoot || !reportPath || ![projects, documentsPerProject, bytes].every(Number.isFinite) ||
    projects < 1 || documentsPerProject < 1 || bytes < 1 || bytes > 104857600) {
  console.error('--storage-root --report --projects --documents-per-project --bytes are required and must be valid');
  process.exit(2);
}
if (['kanei_crm_mvp', 'kanei_crm_mvp_test'].includes(database) || /(^|_)(prod|production)(_|$)/i.test(database) ||
    !(database.startsWith('kanei_restore_drill_') || database.startsWith('kanei_backup_runtime_'))) {
  console.error('refusing non-drill target');
  process.exit(2);
}
const root = resolve(storageRoot);
if (!isAbsolute(root) || root === '/') throw new Error('storage root must be an absolute non-root path');
const client = new pg.Client();
await client.connect();
try {
  const tables = Number((await client.query("select count(*)::int as value from information_schema.tables where table_schema='public'")).rows[0].value);
  if (tables === 0) throw new Error('run migrations before generating synthetic data');
  const rows = await client.query("select table_name from information_schema.tables where table_schema='public' and table_name='drizzle.__drizzle_migrations'");
  const user = { id: randomUUID(), username: `drill_${Date.now()}`, password: randomBytes(32).toString('base64url') };
  // The generated login credential exists only for this drill and is not printed.
  const passwordHash = `scrypt:${randomBytes(16).toString('base64')}:${randomBytes(64).toString('base64')}`;
  await client.query('begin');
  await client.query(
    `insert into users (id, username, password_hash, display_name, role) values ($1,$2,$3,$4,'admin')`,
    [user.id, user.username, passwordHash, 'restore drill generator']
  );
  const accounts = {};
  for (const role of ['end_customer', 'seven', 'maker']) {
    const id = randomUUID();
    accounts[role] = id;
    await client.query(
      `insert into accounts (id, name, role, external_code) values ($1,$2,$3,$4)`,
      [id, `restore drill ${role}`, role, `DRILL_${role.toUpperCase()}_${Date.now()}`]
    );
  }
  const projectValues = [];
  const projectIds = [];
  for (let index = 0; index < projects; index += 1) {
    const id = randomUUID();
    projectIds.push(id);
    const now = new Date();
    projectValues.push(
      id, `DRILL-F1-${String(index + 1).padStart(6, '0')}`, `synthetic restore drill ${index + 1}`,
      'F1', 'F1', 'KANEI', 'ACTIVE', accounts.end_customer, accounts.seven, accounts.maker, user.id, now, now
    );
  }
  const projectPlaceholders = [];
  for (let offset = 0; offset < projectIds.length; offset += 1) {
    const numbers = Array.from({ length: 13 }, (_, number) => `$${offset * 13 + number + 1}`);
    projectPlaceholders.push(`(${numbers.join(',')})`);
  }
  await client.query(`insert into projects (id, code, name, business_unit, route, lead_source, status, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id, created_at, updated_at) values ${projectPlaceholders.join(',')}`, projectValues);

  await mkdir(root, { recursive: true, mode: 0o700 });
  let documentRows = 0;
  let documentBytes = 0;
  const chunk = Buffer.alloc(Math.min(bytes, 65536));
  for (let projectIndex = 0; projectIndex < projectIds.length; projectIndex += 1) {
    const paths = [];
    for (let documentIndex = 0; documentIndex < documentsPerProject; documentIndex += 1) {
      const documentId = randomUUID();
      const versionId = randomUUID();
      const hash = createHash('sha256');
      for (let written = 0; written < bytes; written += chunk.length) {
        chunk[0] = (projectIndex + documentIndex) & 0xff;
        hash.update(chunk);
      }
      const digest = hash.digest('hex');
      const relativePath = join('documents', digest.slice(0, 2), digest.slice(2, 4), `${randomBytes(16).toString('hex')}.bin`);
      const path = join(root, relativePath);
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      const handle = await open(path, 'wx', 0o600);
      for (let written = 0; written < bytes; written += chunk.length) {
        chunk[0] = (projectIndex + documentIndex) & 0xff;
        await handle.write(chunk);
      }
      await handle.close();
      paths.push(path);
      documentRows += 1; documentBytes += bytes;
      const filename = `synthetic-${documentIndex + 1}.pdf`;
      const now = new Date();
      await client.query(
        `insert into documents (id, project_id, document_type, issuer_entity, original_filename, created_by_user_id, created_at, updated_at) values ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [documentId, projectIds[projectIndex], 'seven_po', 'seven', filename, user.id, now, now]
      );
      await client.query(
        `insert into document_versions (id, document_id, version_number, sha256, byte_size, storage_path, original_filename, declared_mime_type, detected_mime_type, size_check_passed, type_check_passed, created_by_user_id, created_at) values ($1,$2,$3,$4,$5,$6,$7,$8,$9::text,$10,$11,$12,$13)`,
        [versionId, documentId, 1, digest, bytes, path, filename, 'application/pdf', null, true, true, user.id, now]
      );
    }
    await client.query(
      `insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state) values ($1::uuid,$2::uuid,$3::uuid,'DRILL_DATA_CREATED','project',$4::text,$5::jsonb)`,
      [randomUUID(), projectIds[projectIndex], user.id, projectIds[projectIndex], JSON.stringify({ synthetic: true })]
    );
  }
  await client.query('commit');
  const summary = {
    target: database, projects, documents: documentRows, synthetic_bytes: documentBytes,
    storage_root: root, report_generated_at: new Date().toISOString()
  };
  await writeFile(reportPath, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(JSON.stringify(summary));
} finally {
  await client.end();
}
