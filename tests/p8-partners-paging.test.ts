/**
 * p8/partners-paging (REMAINING §2 G6・G7・G8, §1 #4), real database, no mock of the API or the DB:
 * - G6 GET /api/partner-accounts with q / sort / page / limit: one page narrowed, ordered and cut by the
 *   server (≤ 100 rows), the search never reads the postal code / address / telephone, and no other role
 *   reads anything (the owner rule: those are the representative's only);
 * - G7 POST /api/partner-accounts with contactEmail: the customer and its contact e-mail in one transaction
 *   (both audit rows in today's shapes, neither when one write fails), the create API's idempotency;
 * - G8 GET /api/projects/:id/audit-history?cursor=: keyset paging on (occurred_at, id) — no row repeated or
 *   skipped at a page boundary (ties, 1 µs apart, rows written between pages), cursor bound to its read.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, auditEvents, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { hashPassword } from '../apps/api/src/password.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) throw new Error('p8 partners-paging tests require kanei_crm_mvp_test');
const { db, pool } = createDatabase(databaseUrl);

const ROLES = ['admin', 'staff', 'viewer', 'auditor'] as const;
type Role = (typeof ROLES)[number];
const ids: Record<Role, string> = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7() };
const tokens: Record<Role, string> = { admin: '', staff: '', viewer: '', auditor: '' };
let app: ReturnType<typeof createApp>;
let counter = 0;
const key = () => `p8pg-${Date.now().toString(36)}-${++counter}`;

async function call(target: ReturnType<typeof createApp>, role: Role | null, method: string, url: string, body?: unknown, idemKey: string | null = key()) {
  const response = await target.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {}),
      ...(method !== 'GET' && idemKey ? { 'Idempotency-Key': idemKey } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}
const request = (role: Role | null, method: string, url: string, body?: unknown, idemKey?: string | null) => call(app, role, method, url, body, idemKey);
const list = (role: Role | null, query: string) => request(role, 'GET', `/api/partner-accounts${query}`);

async function resetDatabase() {
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade
  `);
  for (const role of ROLES) {
    await db.insert(users).values({ id: ids[role], username: `p8pg_${role}`, passwordHash: await hashPassword(`p8pg-${role}-pass`), displayName: `合成${role}P8`, role } as any);
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({ id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3600_000) });
    tokens[role] = token;
  }
}

// ---- G6 fixtures: the address / postal code / telephone each hold a word no name, code or e-mail holds.
const SECRET = { address: '秘密町ADDR9', postalCode: '987-6543', phone: '03-8765-4321' };
interface Seeded { id: string; name: string; role: 'end_customer' | 'seven' | 'maker'; externalCode: string | null; contactEmail: string | null; isActive: boolean; updatedAt: Date }
async function seedAccount(row: Partial<Seeded> & { name: string }): Promise<Seeded> {
  const seeded: Seeded = {
    id: uuidv7(), role: 'end_customer', externalCode: null, contactEmail: null, isActive: true, updatedAt: new Date('2026-12-01T00:00:00Z'), ...row
  };
  await db.insert(accounts).values({ ...seeded, address: SECRET.address, postalCode: SECRET.postalCode, phone: SECRET.phone, createdAt: seeded.updatedAt } as any);
  return seeded;
}

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p8pg-'));
  app = createApp({ db });
});
afterAll(async () => { await pool.end(); });

describe('G6 GET /api/partner-accounts — server-side search, order and pages', () => {
  let customers: Seeded[] = [];
  beforeEach(async () => {
    await resetDatabase();
    customers = [];
    // 25 customers: names 合成顧客01..25, codes C-25..C-01 (reverse), updatedAt rising with the number.
    for (let n = 1; n <= 25; n += 1) {
      const nn = String(n).padStart(2, '0');
      customers.push(await seedAccount({
        name: `合成顧客${nn}`, externalCode: `C-${String(26 - n).padStart(2, '0')}`,
        contactEmail: n === 7 ? 'approvals@needle-mail.example.jp' : null,
        isActive: n !== 3,
        updatedAt: new Date(Date.UTC(2026, 10, 1, 0, 0, n))
      }));
    }
  });

  it('only the representative reads the list: 401 without a session, 403 CEO_ONLY for staff / viewer / auditor with no address, postal code or telephone in the answer', async () => {
    expect((await list(null, '?q=合成&page=1')).status).toBe(401);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      for (const query of ['', '?q=合成', `?q=${encodeURIComponent(SECRET.address)}`, '?sort=updated&page=2&limit=5']) {
        const refused = await list(role, query);
        expect(refused.status, `${role} ${query}`).toBe(403);
        expect(refused.body.code).toBe('CEO_ONLY');
        for (const secret of Object.values(SECRET)) expect(refused.text).not.toContain(secret);
        expect(refused.text).not.toContain('合成顧客');
      }
    }
  });

  it('without q / sort / page / limit the answer is the whole list as before (no page facts)', async () => {
    const all = await list('admin', '?includeInactive=true');
    expect(all.status).toBe(200);
    expect(all.body.accounts).toHaveLength(25);
    expect(all.body.pagination).toBeUndefined();
    expect(all.body.sevenRegistered).toBeUndefined();
    const active = await list('admin', '');
    expect(active.body.accounts).toHaveLength(24);
  });

  it('pages of 20 by default, the count and the page facts; the pages together are the whole list once each', async () => {
    const first = await list('admin', '?includeInactive=true&page=1');
    expect(first.status).toBe(200);
    expect(first.body.accounts).toHaveLength(20);
    expect(first.body.pagination).toEqual({ page: 1, limit: 20, total: 25, pageCount: 2, hasMore: true });
    const second = await list('admin', '?includeInactive=true&page=2');
    expect(second.body.accounts).toHaveLength(5);
    expect(second.body.pagination).toEqual({ page: 2, limit: 20, total: 25, pageCount: 2, hasMore: false });
    const seen = [...first.body.accounts, ...second.body.accounts].map((row: any) => row.name);
    expect(seen).toEqual(customers.map((row) => row.name));
    const beyond = await list('admin', '?includeInactive=true&page=3');
    expect(beyond.body.accounts).toEqual([]);
    expect(beyond.body.pagination.total).toBe(25);
  });

  it('caps a page at 100 rows whatever is asked', async () => {
    for (let n = 26; n <= 130; n += 1) await seedAccount({ name: `合成顧客${n}` });
    const big = await list('admin', '?includeInactive=true&limit=100000');
    expect(big.status).toBe(200);
    expect(big.body.accounts).toHaveLength(100);
    expect(big.body.pagination).toMatchObject({ limit: 100, total: 130, pageCount: 2, hasMore: true });
  });

  it('sorts by name (role first), by code and by the newest change; ties never reorder between pages', async () => {
    const byCode = await list('admin', '?includeInactive=true&sort=code&limit=25');
    expect(byCode.body.accounts.map((row: any) => row.externalCode)).toEqual(customers.map((row) => row.externalCode).reverse());
    const byUpdated = await list('admin', '?includeInactive=true&sort=updated&limit=3');
    expect(byUpdated.body.accounts.map((row: any) => row.name)).toEqual(['合成顧客25', '合成顧客24', '合成顧客23']);
    const seven = await seedAccount({ name: '合成セブン化学', role: 'seven' });
    const byName = await list('admin', '?includeInactive=true&sort=name&limit=100');
    expect(byName.body.accounts.at(-1).id).toBe(seven.id);
    expect(byName.body.accounts.slice(0, 25).map((row: any) => row.name)).toEqual(customers.map((row) => row.name));
  });

  it('searches the name, the code and the contact e-mail only — never the address, postal code or telephone', async () => {
    const byName = await list('admin', `?includeInactive=true&q=${encodeURIComponent('顧客1')}`);
    expect(byName.body.accounts.map((row: any) => row.name)).toEqual(['合成顧客10', '合成顧客11', '合成顧客12', '合成顧客13', '合成顧客14', '合成顧客15', '合成顧客16', '合成顧客17', '合成顧客18', '合成顧客19']);
    const byCode = await list('admin', '?includeInactive=true&q=c-0');
    expect(byCode.body.pagination.total).toBe(9);
    const byEmail = await list('admin', '?includeInactive=true&q=NEEDLE-MAIL');
    expect(byEmail.body.accounts.map((row: any) => row.name)).toEqual(['合成顧客07']);
    for (const secret of [SECRET.address, '秘密町', SECRET.postalCode, '9876543', SECRET.phone, '8765']) {
      const probe = await list('admin', `?includeInactive=true&q=${encodeURIComponent(secret)}`);
      expect(probe.status, secret).toBe(200);
      expect(probe.body.accounts, secret).toEqual([]);
      expect(probe.body.pagination.total, secret).toBe(0);
    }
  });

  it('a search box is text: % and _ are not wildcards, and the active filter still applies', async () => {
    await seedAccount({ name: '合成_割合100%社' });
    expect((await list('admin', '?includeInactive=true&q=%25')).body.accounts.map((row: any) => row.name)).toEqual(['合成_割合100%社']);
    expect((await list('admin', '?includeInactive=true&q=_')).body.accounts.map((row: any) => row.name)).toEqual(['合成_割合100%社']);
    expect((await list('admin', `?q=${encodeURIComponent('顧客03')}`)).body.accounts).toEqual([]);
    expect((await list('admin', `?includeInactive=true&q=${encodeURIComponent('顧客03')}`)).body.accounts).toHaveLength(1);
  });

  it('refuses a malformed page request with 422 VALIDATION_FAILED and the field', async () => {
    for (const [query, field] of [
      ['?sort=address', 'sort'], ['?sort=phone', 'sort'], ['?page=0', 'page'], ['?page=-1', 'page'], ['?page=1.5', 'page'], ['?page=10001', 'page'],
      ['?limit=0', 'limit'], ['?limit=abc', 'limit'], [`?q=${'x'.repeat(101)}`, 'q'], ['?q=%00', 'q'], ['?q=a%E2%80%8Eb', 'q']
    ] as const) {
      const refused = await list('admin', query);
      expect(refused.status, query).toBe(422);
      expect(refused.body).toMatchObject({ code: 'VALIDATION_FAILED', field });
    }
    expect((await list('admin', `?q=${'x'.repeat(100)}`)).status).toBe(200);
  });

  it('reports whether the セブン化学 account exists, whatever page or search is shown, and keeps each row\'s project codes', async () => {
    expect((await list('admin', '?page=1')).body.sevenRegistered).toBe(false);
    const seven = await seedAccount({ name: '合成セブン化学', role: 'seven', isActive: false, updatedAt: new Date('2026-01-01T00:00:00Z') });
    const maker = await seedAccount({ name: '合成メーカー', role: 'maker', updatedAt: new Date('2026-01-01T00:00:00Z') });
    expect((await list('admin', '?page=1&limit=1')).body.sevenRegistered).toBe(true);
    expect((await list('admin', '?q=NOTHING-MATCHES')).body.sevenRegistered).toBe(true);
    await db.insert(projects).values({
      id: uuidv7(), code: 'P8PG-1', name: '合成案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ACTIVE',
      endCustomerAccountId: customers[24]!.id, sevenAccountId: seven.id, makerAccountId: maker.id, createdByUserId: ids.admin
    } as any);
    const page = await list('admin', '?includeInactive=true&sort=updated&limit=1');
    expect(page.body.accounts[0]).toMatchObject({ id: customers[24]!.id, projectCodes: ['P8PG-1'], openProjectCount: 1 });
    expect((await list('admin', '?includeInactive=true&q=NOTHING')).body.accounts).toEqual([]);
    expect((await list('admin', '?includeInactive=true&q=NOTHING')).body.pagination).toMatchObject({ total: 0, pageCount: 1, hasMore: false });
  });
});

// ---- G7
const createCustomer = (role: Role | null, body: unknown, idemKey?: string | null, target = app) => call(target, role, 'POST', '/api/partner-accounts', body, idemKey === undefined ? key() : idemKey);
const customerRows = async () => (await pool.query("select id, name, contact_email from accounts where role = 'end_customer' order by created_at, id")).rows;
const partnerAudits = async () => (await pool.query('select action, entity_type, entity_id, project_id, actor_user_id, before_state, after_state, request_metadata, occurred_at from audit_events order by occurred_at, id')).rows;

/**
 * The real database under a proxy whose transactions refuse one audit action: the write fails at that
 * insert, inside the route's own transaction (no mock of the route, the DB or recordAuditEvent).
 */
function databaseFailingOn(action: string) {
  const wrap = <T extends object>(target: T, hook: (property: PropertyKey, value: any, owner: T) => any): T => new Proxy(target, {
    get(owner, property) {
      const value = Reflect.get(owner, property, owner);
      const hooked = hook(property, value, owner);
      if (hooked !== undefined) return hooked;
      return typeof value === 'function' ? value.bind(owner) : value;
    }
  });
  const wrapTx = (tx: any) => wrap(tx, (property, value, owner) => property !== 'insert' ? undefined : (table: unknown) => {
    const builder = value.call(owner, table);
    if (table !== auditEvents) return builder;
    return wrap(builder, (inner, innerValue, innerOwner) => inner !== 'values' ? undefined : (row: { action?: string }) => {
      if (row.action === action) throw new Error(`p8pg injected failure: ${action}`);
      return innerValue.call(innerOwner, row);
    });
  });
  return wrap(db as any, (property, value, owner) => property !== 'transaction' ? undefined
    : (callback: (tx: unknown) => unknown, ...rest: unknown[]) => value.call(owner, (tx: unknown) => callback(wrapTx(tx)), ...rest));
}

describe('G7 POST /api/partner-accounts with contactEmail — one operation, both or neither', () => {
  beforeEach(resetDatabase);

  it('creates the customer with its contact e-mail and writes both audit rows in today\'s shapes', async () => {
    const created = await createCustomer('admin', { name: ' 合成顧客G7 ', externalCode: 'G7-1', contactEmail: ' Approvals@G7.Example.JP ', postalCode: '1000005', address: '東京都', phone: '03-1111-2222' });
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ name: '合成顧客G7', contactEmail: 'approvals@g7.example.jp', externalCode: 'G7-1', isActive: true });
    expect(await customerRows()).toEqual([{ id: created.body.id, name: '合成顧客G7', contact_email: 'approvals@g7.example.jp' }]);
    const audits = await partnerAudits();
    expect(audits.map((row) => row.action)).toEqual(['PARTNER_ACCOUNT_CREATED', 'PARTNER_CONTACT_EMAIL_UPDATED']);
    // The creation row is exactly today's (no e-mail key); the e-mail row is exactly what PATCH …/contact-email writes.
    expect(audits[0]).toMatchObject({
      entity_type: 'account', entity_id: created.body.id, project_id: null, actor_user_id: ids.admin, before_state: null,
      after_state: { id: created.body.id, name: '合成顧客G7', role: 'end_customer', externalCode: 'G7-1', postalCode: '100-0005', address: '東京都', phone: '03-1111-2222' },
      request_metadata: { operation: 'partner_account:manage' }
    });
    expect(Object.keys(audits[0].after_state).sort()).toEqual(['address', 'externalCode', 'id', 'name', 'phone', 'postalCode', 'role']);
    expect(audits[1]).toMatchObject({
      entity_type: 'account', entity_id: created.body.id, project_id: null, actor_user_id: ids.admin,
      before_state: { id: created.body.id, role: 'end_customer', contactEmail: null },
      after_state: { id: created.body.id, role: 'end_customer', contactEmail: 'approvals@g7.example.jp' },
      request_metadata: { operation: 'partner_contact:manage' }
    });
    expect(audits[1].occurred_at.getTime()).toBe(audits[0].occurred_at.getTime());
    // The same e-mail shows in the project audit read the representative and the auditor already use.
    const patched = await request('admin', 'PATCH', `/api/partner-accounts/${created.body.id}/contact-email`, { contactEmail: 'approvals@g7.example.jp' });
    expect(patched.body.changed).toBe(false);
  });

  it('every (occurred_at, id) read lists the creation before the e-mail (same time; 12 creations, so a random id order cannot pass)', async () => {
    for (let n = 1; n <= 12; n += 1) {
      expect((await createCustomer('admin', { name: `合成顧客順${n}`, contactEmail: `order${n}@example.jp` })).status).toBe(201);
    }
    const rows = (await pool.query('select entity_id, action from audit_events order by occurred_at, id')).rows;
    const byAccount = new Map<string, string[]>();
    for (const row of rows) byAccount.set(row.entity_id, [...(byAccount.get(row.entity_id) ?? []), row.action]);
    expect(byAccount.size).toBe(12);
    for (const actions of byAccount.values()) expect(actions).toEqual(['PARTNER_ACCOUNT_CREATED', 'PARTNER_CONTACT_EMAIL_UPDATED']);
    // The representative's 最近の取引先の変更 (newest first) shows the e-mail above its creation.
    const history = await request('admin', 'GET', '/api/partner-accounts/history?limit=2');
    expect(history.body.events.map((event: any) => event.action)).toEqual(['PARTNER_CONTACT_EMAIL_UPDATED', 'PARTNER_ACCOUNT_CREATED']);
  });

  it('without contactEmail (absent, null or blank) the creation is today\'s: one audit row, no address', async () => {
    for (const [n, extra] of [[1, {}], [2, { contactEmail: null }], [3, { contactEmail: '   ' }]] as const) {
      const created = await createCustomer('admin', { name: `合成顧客なし${n}`, ...extra });
      expect(created.status, created.text).toBe(201);
      expect(created.body.contactEmail).toBeNull();
    }
    expect((await customerRows()).map((row) => row.contact_email)).toEqual([null, null, null]);
    expect((await partnerAudits()).map((row) => row.action)).toEqual(['PARTNER_ACCOUNT_CREATED', 'PARTNER_ACCOUNT_CREATED', 'PARTNER_ACCOUNT_CREATED']);
  });

  it('a malformed e-mail refuses the whole request (422, field contactEmail): no customer, no audit row', async () => {
    for (const contactEmail of ['not-an-email', 42, 'a b@example.jp', `${'x'.repeat(250)}@example.jp`]) {
      const refused = await createCustomer('admin', { name: '合成顧客悪い', contactEmail });
      expect(refused.status, String(contactEmail)).toBe(422);
      expect(refused.body).toMatchObject({ code: 'PARTNER_CONTACT_EMAIL_INVALID', field: 'contactEmail' });
    }
    expect(await customerRows()).toEqual([]);
    expect(await partnerAudits()).toEqual([]);
  });

  it('a duplicate name refuses both: the existing customer keeps no new address and no e-mail row is written', async () => {
    expect((await createCustomer('admin', { name: '合成顧客重複' })).status).toBe(201);
    const refused = await createCustomer('admin', { name: '合成顧客重複', contactEmail: 'dup@example.jp' });
    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('PARTNER_ACCOUNT_DUPLICATE');
    expect((await customerRows()).map((row) => row.contact_email)).toEqual([null]);
    expect((await partnerAudits()).map((row) => row.action)).toEqual(['PARTNER_ACCOUNT_CREATED']);
  });

  it.each(['PARTNER_CONTACT_EMAIL_UPDATED', 'PARTNER_ACCOUNT_CREATED'])('when the %s row cannot be written, neither the customer nor its e-mail exists', async (action) => {
    const failing = createApp({ db: databaseFailingOn(action) });
    const refused = await createCustomer('admin', { name: '合成顧客失敗', contactEmail: 'fail@example.jp' }, undefined, failing);
    expect(refused.status).toBe(500);
    expect(refused.text).not.toContain('fail@example.jp');
    expect(await customerRows()).toEqual([]);
    expect(await partnerAudits()).toEqual([]);
    // The same request through the real database then succeeds whole.
    const created = await createCustomer('admin', { name: '合成顧客失敗', contactEmail: 'fail@example.jp' });
    expect(created.status, created.text).toBe(201);
    expect((await partnerAudits()).map((row) => row.action)).toEqual(['PARTNER_ACCOUNT_CREATED', 'PARTNER_CONTACT_EMAIL_UPDATED']);
  });

  it('keeps the create API\'s idempotency: the same key and body replay one customer, another body under the key is refused', async () => {
    const sameKey = key();
    const body = { name: '合成顧客冪等', contactEmail: 'idem@example.jp' };
    const first = await createCustomer('admin', body, sameKey);
    const replay = await createCustomer('admin', body, sameKey);
    expect(first.status).toBe(201);
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const other = await createCustomer('admin', { ...body, contactEmail: 'other@example.jp' }, sameKey);
    expect(other.status).toBe(422);
    expect(other.body.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await customerRows()).toHaveLength(1);
    expect((await partnerAudits()).map((row) => row.action)).toEqual(['PARTNER_ACCOUNT_CREATED', 'PARTNER_CONTACT_EMAIL_UPDATED']);
  });

  it('staff / viewer / auditor are refused (403) and nothing is written', async () => {
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await createCustomer(role, { name: `合成顧客${role}`, contactEmail: 'x@example.jp' });
      expect(refused.status, role).toBe(403);
    }
    expect(await customerRows()).toEqual([]);
    expect(await partnerAudits()).toEqual([]);
  });

  it('the two existing paths stay: create alone, then PATCH …/contact-email', async () => {
    const created = await createCustomer('admin', { name: '合成顧客二段' });
    const patched = await request('admin', 'PATCH', `/api/partner-accounts/${created.body.id}/contact-email`, { contactEmail: 'two@example.jp' });
    expect(patched.status).toBe(200);
    expect(patched.body).toMatchObject({ contactEmail: 'two@example.jp', changed: true });
  });
});

// ---- G8
describe('G8 GET /api/projects/:id/audit-history?cursor= — pages without gaps or repeats', () => {
  let projectId = '';
  let otherProjectId = '';
  let customerId = '';
  const history = (role: Role, query: string, project = projectId) => request(role, 'GET', `/api/projects/${project}/audit-history${query}`);

  /** Inserts audit rows at the given microsecond times (text, UTC) with ids in the given order. */
  async function insertRows(project: string | null, times: string[], action = 'P8PG_TEST_EVENT', entityId?: string) {
    const out: string[] = [];
    for (const time of times) {
      const id = uuidv7();
      await pool.query(
        `insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at)
         values ($1, $2, $3, $4, 'project', $5, $6, $7::timestamptz)`,
        [id, project, ids.staff, action, entityId ?? project ?? 'none', JSON.stringify({ n: out.length }), time]
      );
      out.push(id);
    }
    return out;
  }
  const expected = async (project: string, desc = false) => (await pool.query(
    `select id::text from audit_events where project_id = $1 order by occurred_at ${desc ? 'desc' : 'asc'}, id ${desc ? 'desc' : 'asc'}`, [project]
  )).rows.map((row) => row.id as string);

  async function walk(role: Role, query: string, project = projectId, start: string | null = null) {
    const seen: string[] = [];
    let cursor: string | null = start;
    for (let guard = 0; guard < 200; guard += 1) {
      const answer = await history(role, `${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, project);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.body.count).toBe(answer.body.events.length);
      seen.push(...answer.body.events.map((event: any) => event.id));
      cursor = answer.body.pagination.nextCursor;
      expect(answer.body.pagination.hasMore).toBe(cursor !== null);
      if (!cursor) break;
    }
    return seen;
  }

  beforeEach(async () => {
    await resetDatabase();
    const customer = await seedAccount({ name: '合成顧客G8' });
    const seven = await seedAccount({ name: '合成セブンG8', role: 'seven' });
    const maker = await seedAccount({ name: '合成メーカーG8', role: 'maker' });
    customerId = customer.id;
    projectId = uuidv7();
    otherProjectId = uuidv7();
    for (const [id, code] of [[projectId, 'P8PG-A'], [otherProjectId, 'P8PG-B']] as const) {
      await db.insert(projects).values({
        id, code, name: '合成案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ACTIVE',
        endCustomerAccountId: customer.id, sevenAccountId: seven.id, makerAccountId: maker.id, createdByUserId: ids.admin
      } as any);
    }
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      await db.insert(projectAssignments).values({ id: uuidv7(), userId: ids[role], projectId });
    }
    // 23 rows: runs of identical times (ties broken by id), rows 1 µs apart, one ms apart — the JS Date blind spot.
    await insertRows(projectId, [
      ...Array(6).fill('2026-11-01 00:00:00.000001+00'),
      '2026-11-01 00:00:00.000002+00', '2026-11-01 00:00:00.000003+00', '2026-11-01 00:00:00.000004+00',
      ...Array(5).fill('2026-11-01 00:00:00.001+00'),
      '2026-11-01 00:00:00.001001+00', '2026-11-01 00:00:00.0015+00',
      ...Array(7).fill('2026-11-02 09:00:00+00')
    ]);
    await insertRows(otherProjectId, Array(5).fill('2026-11-01 00:00:00.000001+00'));
  });

  it.each([
    ['oldest first', '?limit=5', false],
    ['newest first', '?order=desc&limit=5', true],
    ['oldest first, pages of 1', '?limit=1', false],
    ['newest first, pages of 4', '?order=desc&limit=4', true],
    ['newest first, one page exactly full', '?order=desc&limit=23', true]
  ] as const)('%s: the pages together are every row once, in (occurred_at, id) order', async (_name, query, desc) => {
    for (const role of ROLES) {
      expect(await walk(role, query), role).toEqual(await expected(projectId, desc));
    }
  });

  it('a page boundary inside a run of equal times neither repeats nor skips (all 6 tied rows across pages of 4)', async () => {
    const page1 = await history('admin', '?limit=4');
    const page2 = await history('admin', `?limit=4&cursor=${page1.body.pagination.nextCursor}`);
    const all = await expected(projectId);
    expect(page1.body.events.map((event: any) => event.id)).toEqual(all.slice(0, 4));
    expect(page2.body.events.map((event: any) => event.id)).toEqual(all.slice(4, 8));
  });

  it('rows written between pages: oldest first they come after the last page, newest first they never enter later pages', async () => {
    const asc1 = await history('admin', '?limit=10');
    const newer = await insertRows(projectId, ['2026-11-03 00:00:00+00', '2026-11-03 00:00:00+00']);
    const ascRest = await walk('admin', '?limit=10', projectId, asc1.body.pagination.nextCursor);
    const ascAll = [...asc1.body.events.map((event: any) => event.id), ...ascRest];
    expect(ascAll).toEqual(await expected(projectId));
    expect(ascAll.slice(-2).sort()).toEqual([...newer].sort());

    const desc1 = await history('admin', '?order=desc&limit=10');
    await insertRows(projectId, ['2026-11-04 00:00:00+00']);
    const descRest = await walk('admin', '?order=desc&limit=10', projectId, desc1.body.pagination.nextCursor);
    const descAll = [...desc1.body.events.map((event: any) => event.id), ...descRest];
    expect(new Set(descAll).size).toBe(descAll.length);
    expect(descAll).toEqual((await expected(projectId, true)).slice(1));
  });

  it('pages respect each role\'s scope: another project\'s rows never appear, the customer e-mail change only for admin / auditor', async () => {
    await insertRows(null, ['2026-11-01 12:00:00+00'], 'PARTNER_CONTACT_EMAIL_UPDATED', customerId);
    await insertRows(null, ['2026-11-01 12:00:01+00'], 'PARTNER_PROFILE_UPDATED', customerId);
    const otherIds = new Set(await expected(otherProjectId));
    const counts: Record<string, number> = {};
    for (const role of ROLES) {
      const seen = await walk(role, '?limit=3');
      expect(seen.some((id) => otherIds.has(id)), role).toBe(false);
      expect(new Set(seen).size).toBe(seen.length);
      counts[role] = seen.length;
    }
    expect(counts).toEqual({ admin: 25, auditor: 24, staff: 23, viewer: 23 });
  });

  it('with filters the cursor walks the filtered rows only', async () => {
    await insertRows(projectId, ['2026-11-01 00:00:00.000001+00', '2026-11-05 00:00:00+00'], 'P8PG_OTHER_EVENT');
    const filtered = await walk('admin', '?action=P8PG_OTHER_EVENT&limit=1');
    expect(filtered).toHaveLength(2);
    const excluded = await walk('admin', '?excludeAction=P8PG_OTHER_EVENT&order=desc&limit=7');
    expect(excluded).toHaveLength(23);
  });

  it('refuses a cursor that is not the one it issued for this read (400 INVALID_CURSOR) and reads nothing with it', async () => {
    const page = await history('admin', '?limit=5');
    const cursor = page.body.pagination.nextCursor as string;
    const decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    const forge = (patch: Record<string, unknown>) => Buffer.from(JSON.stringify({ ...decoded, ...patch }), 'utf8').toString('base64url');
    const refusedQueries = [
      `?limit=5&cursor=${cursor}&order=desc`, // another order
      `?limit=5&cursor=${cursor}&action=P8PG_TEST_EVENT`, // another filter
      '?limit=5&cursor=', '?limit=5&cursor=!!bad!!', `?limit=5&cursor=${'A'.repeat(401)}`,
      `?limit=5&cursor=${forge({ v: 2 })}`, `?limit=5&cursor=${forge({ t: '2026-13-01 00:00:00+00' })}`,
      `?limit=5&cursor=${forge({ t: "2026-11-01'; drop table audit_events; --" })}`, `?limit=5&cursor=${forge({ i: 'not-a-uuid' })}`,
      `?limit=5&cursor=${forge({ x: 1 })}`, `?limit=5&cursor=${Buffer.from('[1]').toString('base64url')}`
    ];
    for (const query of refusedQueries) {
      const refused = await history('admin', query);
      expect(refused.status, query).toBe(400);
      expect(refused.body.code, query).toBe('INVALID_CURSOR');
    }
    // Another project's read refuses it too (the cursor is bound to the project).
    const otherProject = await history('admin', `?limit=5&cursor=${cursor}`, otherProjectId);
    expect(otherProject.status).toBe(400);
    // A same-shape cursor of this read at another position moves the position only.
    const moved = await history('viewer', `?limit=50&cursor=${forge({ t: '2000-01-01 00:00:00+00', i: '00000000-0000-0000-0000-000000000000' })}`);
    expect(moved.status).toBe(200);
    expect(moved.body.events.map((event: any) => event.id)).toEqual(await expected(projectId));
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(28);
  });

  it('an unassigned role is refused before the cursor is read', async () => {
    const page = await history('admin', '?limit=5', otherProjectId);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await history(role, `?limit=5&cursor=${page.body.pagination.nextCursor}`, otherProjectId);
      expect(refused.status, role).toBe(403);
    }
  });

  it('keeps the 500-row cap per page and today\'s answer without a cursor; the rest is on the next page', async () => {
    await pool.query(
      `insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, occurred_at)
       select gen_random_uuid(), $1::uuid, $2::uuid, 'P8PG_BULK', 'project', $1::text, timestamptz '2026-11-10 00:00:00+00' + (g % 7) * interval '1 microsecond'
       from generate_series(1, 490) as g`,
      [projectId, ids.staff]
    );
    const first = await history('admin', '?limit=100000');
    expect(first.status).toBe(200);
    expect(first.body.count).toBe(500);
    expect(first.body.pagination.hasMore).toBe(true);
    const rest = await history('admin', `?limit=100000&cursor=${first.body.pagination.nextCursor}`);
    expect(rest.body.count).toBe(13);
    expect(rest.body.pagination).toEqual({ hasMore: false, nextCursor: null });
    expect([...first.body.events, ...rest.body.events].map((event: any) => event.id)).toEqual(await expected(projectId));
    const defaults = await history('admin', '');
    expect(defaults.body.count).toBe(200);
    expect(defaults.body.events.map((event: any) => event.id)).toEqual((await expected(projectId)).slice(0, 200));
  });
});
