import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/queue review M-3: the representative queue's rejected-approval rows (blocked kind approval_evidence_rejected) were read with
 * `.limit(limit)` and never went through `capped`, so a queue cut at its limit did not say `truncated`. Real PostgreSQL, real API.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-queue-rejected tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

const ids = { admin: uuidv7(), staff: uuidv7(), customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7() };
const tokens = { admin: '', staff: '' };
let app: ReturnType<typeof createApp>;
const LIMIT = 100;

async function insertUser(id: string, username: string, role: 'admin' | 'staff') {
  await db.execute(sql`insert into users (id, username, password_hash, display_name, role) values (${id}, ${username}, 'not-a-login-hash', ${`合成P7QREJ-${role}`}, ${role})`);
  const { token, tokenHash } = issueToken();
  await db.execute(sql`insert into sessions (id, user_id, token_hash, expires_at) values (${uuidv7()}, ${id}, ${sessionTokenHashForRole(tokenHash, role)}, now() + interval '1 hour')`);
  return token;
}

let rejectedCount = 0;
/** One order whose latest approval of its current revision was rejected at the manual check (a blocked `approval_evidence_rejected` row). */
async function addRejected() {
  rejectedCount += 1;
  const n = rejectedCount;
  const order = uuidv7(), spo = uuidv7(), doc1 = uuidv7(), doc2 = uuidv7(), ver1 = uuidv7(), ver2 = uuidv7(), revision = uuidv7(), event = uuidv7();
  const code = `FSO-REJ-${String(n).padStart(3, '0')}`;
  const at = new Date(Date.parse('2026-11-01T00:00:00.000Z') + n * 1000).toISOString();
  const sha = (n.toString(16) + 'a'.repeat(64)).slice(0, 64);
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, payment_terms, status, created_by_user_id, created_at, updated_at) values (${order}, ${ids.project}, ${code}, 'prepaid', 'DRAFT'::film_supply_order_status, ${ids.staff}, ${at}, ${at})`);
  await db.execute(sql`insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id) values (${spo}, ${ids.project}, ${`REJ-SPO-${n}`}, ${ids.admin})`);
  await db.execute(sql`insert into documents (id, project_id, document_type, issuer_entity, original_filename, created_by_user_id, film_supply_order_id, design_key, seven_purchase_order_id)
    values (${doc1}, ${ids.project}, 'proof'::document_type, 'kanei'::issuer_entity, ${`proof-${n}.pdf`}, ${ids.admin}, ${order}, 'A', ${spo}),
           (${doc2}, ${ids.project}, 'approval_evidence'::document_type, 'customer_generated'::issuer_entity, ${`approval-${n}.eml`}, ${ids.admin}, ${order}, 'A', ${spo})`);
  await db.execute(sql`insert into document_versions (id, document_id, version_number, sha256, byte_size, storage_path, original_filename, declared_mime_type, size_check_passed, type_check_passed, created_by_user_id)
    values (${ver1}, ${doc1}, 1, ${sha}, 10, ${`x/proof-${n}`}, ${`proof-${n}.pdf`}, 'application/pdf', true, true, ${ids.admin}),
           (${ver2}, ${doc2}, 1, ${sha.split('').reverse().join('')}, 10, ${`x/appr-${n}`}, ${`approval-${n}.eml`}, 'message/rfc822', true, true, ${ids.admin})`);
  await db.execute(sql`insert into artwork_revisions (id, film_supply_order_id, design_key, revision_no, file_document_version_id, created_by_user_id) values (${revision}, ${order}, 'A', 1, ${ver1}, ${ids.admin})`);
  await db.execute(sql`insert into artwork_approval_events (id, artwork_revision_id, organization, decision, recorded_by_user_id, evidence_document_version_id, evidence_source, approved_file_sha256, event_time, evidence_identifier, evidence_identifier_status)
    values (${event}, ${revision}, 'customer'::approval_organization, 'APPROVE'::approval_decision, ${ids.admin}, ${ver2}, 'email'::approval_evidence_source, ${sha}, ${at}, ${`rej-${n}@example.invalid`}, 'pending_manual_verification')`);
  await db.execute(sql`insert into evidence_manual_verifications (id, approval_event_id, artwork_revision_id, evidence_document_version_id, approved_file_sha256, result, verifier_name, verified_at, recorded_at, reason_note, recorded_by_user_id)
    values (gen_random_uuid(), ${event}, ${revision}, ${ver2}, ${sha}, 'rejected', '合成代表', ${at}, ${at}, '合成の却下理由', ${ids.admin})`);
}

const wipe = () => db.execute(sql`
  truncate table audit_events, evidence_manual_verifications, artwork_approval_events, artwork_revisions, document_versions, documents,
    seven_purchase_orders, film_supply_order_lines, film_supply_orders, idempotency_keys, sessions, project_assignments, projects, accounts, users cascade
`);

async function queue(token: string) {
  const response = await app.request('/api/representative-queue', { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
  return { status: response.status, body: await response.json() as { items: unknown[]; blocked: Array<{ kind: string; order: { code: string } }>; truncated: boolean; limit: number; counts: { blocked: number } } };
}

beforeAll(async () => {
  await wipe();
  tokens.admin = await insertUser(ids.admin, 'p7qrej_admin', 'admin');
  tokens.staff = await insertUser(ids.staff, 'p7qrej_staff', 'staff');
  await db.execute(sql`insert into accounts (id, name, role, external_code) values (${ids.customer}, '合成顧客REJ', 'end_customer', 'REJ-C'), (${ids.seven}, '合成セブンREJ', 'seven', 'REJ-S'), (${ids.maker}, '合成メーカーREJ', 'maker', 'REJ-M')`);
  await db.execute(sql`insert into projects (id, code, name, business_unit, route, lead_source, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values (${ids.project}, 'P7QREJ.MAIN', '合成案件P7QREJ', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})`);
  app = createApp({ db });
}, 60_000);

afterAll(async () => {
  await wipe();
  await pool.end();
}, 60_000);

describe('p7/queue M-3: a cut at the rejected-approval rows says truncated like every other kind', () => {
  it('exactly the limit of rejected rows: all of them, and not truncated', async () => {
    for (let n = 0; n < LIMIT; n += 1) await addRejected();
    const { status, body } = await queue(tokens.admin);
    expect(status).toBe(200);
    expect(body.limit).toBe(LIMIT);
    expect(body.blocked.filter((row) => row.kind === 'approval_evidence_rejected')).toHaveLength(LIMIT);
    expect(body.truncated).toBe(false);
  }, 180_000);

  it('one more than the limit: the limit of them, the earliest first, and truncated:true', async () => {
    await addRejected();
    const { body } = await queue(tokens.admin);
    const rejected = body.blocked.filter((row) => row.kind === 'approval_evidence_rejected');
    expect(rejected).toHaveLength(LIMIT);
    expect(rejected.map((row) => row.order.code)).not.toContain('FSO-REJ-101'); // the latest one is the one left out
    expect(rejected.map((row) => row.order.code)).toContain('FSO-REJ-001');
    expect(body.truncated).toBe(true);
    expect(body.counts.blocked).toBe(LIMIT);
  }, 60_000);

  it('the queue stays the representative\'s alone: staff is refused, as before', async () => {
    expect((await queue(tokens.staff)).status).toBe(403);
  });
});
