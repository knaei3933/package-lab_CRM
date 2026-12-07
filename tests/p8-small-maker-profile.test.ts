/**
 * p8/small Q6 (owner decision 2026-12-06, DECISIONS.md Q6 (a), G3): a maker account carries the same
 * postal code / address / telephone as a customer — the same parsers and 422 (partner-profile.ts), the
 * same reach (the representative only), each change written with its append-only audit row in the same
 * transaction. No migration: the three columns of `accounts` already exist (0034).
 * Real database (tests/setup.ts guard); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p8-small maker profile tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), otherMaker: uuidv7(), deletedMaker: uuidv7(), projectA: uuidv7()
};
const tokens = { admin: '', staff: '', viewer: '', auditor: '' };
type Role = keyof typeof tokens;
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

/** Values nobody else would write; a match anywhere in an answer is a leak. */
const CANARY = { postalCode: '987-6543', address: '合成メーカー住所カナリア町9-8-7', phone: '098-7654-3210' };
const CANARY_RE = /987-6543|合成メーカー住所カナリア|098-7654-3210/;

async function send(role: Role | null, method: string, url: string, body?: unknown) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {}),
      ...(method === 'GET' ? {} : { 'Idempotency-Key': `mp-${tag()}-key` })
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const get = (role: Role | null, url: string) => send(role, 'GET', url);
const post = (role: Role | null, url: string, body: unknown) => send(role, 'POST', url, body);
const patch = (role: Role | null, url: string, body: unknown) => send(role, 'PATCH', url, body);
const profileUrl = (id: string) => `/api/maker-accounts/${id}/profile`;

async function auditRows(entityId: string, action?: string) {
  const { rows } = await pool.query('select action, before_state, after_state, request_metadata, project_id, actor_user_id from audit_events where entity_id = $1 order by occurred_at, id', [entityId]);
  return (rows as Array<{ action: string; before_state: any; after_state: any; request_metadata: any; project_id: string | null; actor_user_id: string }>)
    .filter((row) => action === undefined || row.action === action);
}
const dbProfile = async (id: string) => (await pool.query('select postal_code, address, phone, updated_at from accounts where id = $1', [id])).rows[0];
const countRows = async (table: 'accounts' | 'audit_events') => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number;

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p8-small-maker-'));
  app = createApp({ db });
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade
  `);
  await db.insert(users).values((['admin', 'staff', 'viewer', 'auditor'] as const).map((name) => ({
    id: ids[name], username: `${name}_mp`, passwordHash: 'not-a-login-hash', displayName: `合成${name}MP`, role: name
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成MP顧客', role: 'end_customer', externalCode: 'MP-CUST' },
    { id: ids.seven, name: '合成MPセブン', role: 'seven', externalCode: 'MP-SEVEN' },
    { id: ids.maker, name: '合成MPメーカー（案件あり）', role: 'maker', externalCode: 'MP-MAKER' },
    { id: ids.otherMaker, name: '合成MPメーカー（別）', role: 'maker', externalCode: 'MP-MAKER-2' },
    { id: ids.deletedMaker, name: '合成MPメーカー（削除）', role: 'maker', externalCode: 'MP-MAKER-3', deletedAt: new Date() }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.projectA, code: 'MP-A', name: '合成MP-A', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'DRAFT',
    endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin, createdAt: now, updatedAt: now
  });
  await db.insert(projectAssignments).values([
    { id: uuidv7(), userId: ids.staff, projectId: ids.projectA },
    { id: uuidv7(), userId: ids.viewer, projectId: ids.projectA },
    { id: uuidv7(), userId: ids.auditor, projectId: ids.projectA }
  ]);
  for (const role of Object.keys(tokens) as Role[]) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({
      id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role === 'auditor' ? 'auditor' : 'staff'),
      expiresAt: new Date(Date.now() + 3600_000)
    });
    tokens[role] = token;
  }
});

afterAll(async () => { await pool.end(); });

describe('POST /api/maker-accounts with the profile (create)', () => {
  it('normalises the postal code (〒, full width, no hyphen) and the telephone, stores them, answers them and writes them into MAKER_ACCOUNT_CREATED', async () => {
    const name = `合成MP新メーカー${tag()}`;
    const created = await post('admin', '/api/maker-accounts', { name, postalCode: '〒１０００００５', address: '東京都千代田区\n丸の内1-2-3', phone: '０３－１２３４－５６７８' });
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ name, postalCode: '100-0005', address: '東京都千代田区 丸の内1-2-3', phone: '03-1234-5678', isActive: true });
    expect(await dbProfile(created.body.id)).toMatchObject({ postal_code: '100-0005', address: '東京都千代田区 丸の内1-2-3', phone: '03-1234-5678' });
    const [audit] = await auditRows(created.body.id, 'MAKER_ACCOUNT_CREATED');
    expect(audit).toMatchObject({ project_id: null, actor_user_id: ids.admin });
    expect(audit!.after_state).toMatchObject({ id: created.body.id, role: 'maker', postalCode: '100-0005', address: '東京都千代田区 丸の内1-2-3', phone: '03-1234-5678' });
    const list = await get('admin', '/api/maker-accounts');
    expect(list.body.makers.find((maker: any) => maker.id === created.body.id)).toMatchObject({ postalCode: '100-0005', address: '東京都千代田区 丸の内1-2-3', phone: '03-1234-5678' });
  });

  it('without the three fields it is the old creation: nulls in the row, the answer and the audit row', async () => {
    const created = await post('admin', '/api/maker-accounts', { name: `合成MP素メーカー${tag()}` });
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ postalCode: null, address: null, phone: null });
    expect((await auditRows(created.body.id, 'MAKER_ACCOUNT_CREATED'))[0]!.after_state).toMatchObject({ postalCode: null, address: null, phone: null });
  });

  it.each([
    ['postalCode', { postalCode: '12-34567' }],
    ['postalCode', { postalCode: 1000005 }],
    ['address', { address: 'あ'.repeat(301) }],
    ['address', { address: '住所\u0007ベル' }],
    ['address', { address: '住所‎LRM' }],
    ['phone', { phone: '03-abcd-5678' }],
    ['phone', { phone: '12345' }]
  ])('refuses a bad %s with 422 PARTNER_PROFILE_INVALID and creates nothing (%j)', async (field, extra) => {
    const [accountsBefore, auditBefore] = [await countRows('accounts'), await countRows('audit_events')];
    const refused = await post('admin', '/api/maker-accounts', { name: `合成MP不正${tag()}`, ...extra });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body).toMatchObject({ code: 'PARTNER_PROFILE_INVALID', field });
    // The typed value is never echoed back.
    for (const value of Object.values(extra)) expect(refused.text).not.toContain(String(value).slice(0, 12));
    expect([await countRows('accounts'), await countRows('audit_events')]).toEqual([accountsBefore, auditBefore]);
  });

  it('a NUL anywhere in the body is refused before parsing (the old body guard), nothing created', async () => {
    const accountsBefore = await countRows('accounts');
    const refused = await post('admin', '/api/maker-accounts', { name: `合成MPヌル${tag()}`, address: 'a\u0000b' });
    expect(refused.status).toBe(422);
    expect(await countRows('accounts')).toBe(accountsBefore);
  });

  it('only the representative creates: staff, viewer and auditor 403 CEO_ONLY, no session 401, nothing created', async () => {
    const accountsBefore = await countRows('accounts');
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await post(role, '/api/maker-accounts', { name: `合成MP権限${tag()}`, ...CANARY });
      expect(refused.status, role).toBe(403);
      expect(refused.body.code).toBe('CEO_ONLY');
    }
    expect((await post(null, '/api/maker-accounts', { name: `合成MP無${tag()}`, ...CANARY })).status).toBe(401);
    expect(await countRows('accounts')).toBe(accountsBefore);
  });
});

describe('PATCH /api/maker-accounts/:accountId/profile (edit)', () => {
  it('changes only the named fields, answers changedFields, and writes one MAKER_ACCOUNT_PROFILE_UPDATED row with before → after of those fields only', async () => {
    const first = await patch('admin', profileUrl(ids.otherMaker), { postalCode: '1500001', address: '東京都渋谷区神宮前1-1-1' });
    expect(first.status, first.text).toBe(200);
    expect(first.body).toMatchObject({ id: ids.otherMaker, role: 'maker', postalCode: '150-0001', address: '東京都渋谷区神宮前1-1-1', phone: null, changed: true, changedFields: ['postalCode', 'address'] });
    expect(first.headers.get('cache-control')).toBe('private, no-store');
    const second = await patch('admin', profileUrl(ids.otherMaker), { phone: '03-5555-6666', address: '東京都渋谷区神宮前1-1-1' });
    expect(second.body).toMatchObject({ changed: true, changedFields: ['phone'], postalCode: '150-0001', address: '東京都渋谷区神宮前1-1-1', phone: '03-5555-6666' });
    const rows = await auditRows(ids.otherMaker, 'MAKER_ACCOUNT_PROFILE_UPDATED');
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      project_id: null, actor_user_id: ids.admin,
      before_state: { id: ids.otherMaker, role: 'maker', postalCode: null, address: null },
      after_state: { id: ids.otherMaker, role: 'maker', postalCode: '150-0001', address: '東京都渋谷区神宮前1-1-1' },
      request_metadata: { operation: 'maker_master:manage', fields: ['postalCode', 'address'] }
    });
    expect(Object.keys(rows[0]!.after_state).sort()).toEqual(['address', 'id', 'postalCode', 'role']);
    expect(rows[1]).toMatchObject({ before_state: { phone: null }, after_state: { phone: '03-5555-6666' } });
    expect(Object.keys(rows[1]!.after_state).sort()).toEqual(['id', 'phone', 'role']);
  });

  it('the same values write nothing (changed false, no audit row, updated_at kept); null and blank clear', async () => {
    const before = await dbProfile(ids.otherMaker);
    const auditBefore = (await auditRows(ids.otherMaker)).length;
    const same = await patch('admin', profileUrl(ids.otherMaker), { postalCode: '〒150-0001', phone: '03-5555-6666' });
    expect(same.body).toMatchObject({ changed: false, changedFields: [] });
    expect((await auditRows(ids.otherMaker)).length).toBe(auditBefore);
    expect((await dbProfile(ids.otherMaker)).updated_at).toEqual(before.updated_at);
    const cleared = await patch('admin', profileUrl(ids.otherMaker), { postalCode: null, phone: '  ' });
    expect(cleared.body).toMatchObject({ changed: true, changedFields: ['postalCode', 'phone'], postalCode: null, phone: null, address: '東京都渋谷区神宮前1-1-1' });
    expect(await dbProfile(ids.otherMaker)).toMatchObject({ postal_code: null, phone: null, address: '東京都渋谷区神宮前1-1-1' });
  });

  it('keeps SQL and markup as plain text (parameters, no interpretation)', async () => {
    const address = "'; drop table accounts; -- <script>alert(1)</script>";
    const answer = await patch('admin', profileUrl(ids.otherMaker), { address });
    expect(answer.status, answer.text).toBe(200);
    expect((await dbProfile(ids.otherMaker)).address).toBe(address);
    expect(await countRows('accounts')).toBeGreaterThan(0);
  });

  it.each([
    [{}, undefined],
    [{ name: '名前は変えない' }, undefined],
    [{ postalCode: 'abc' }, 'postalCode'],
    [{ phone: '+81 (0)3 1234 5678 999 999' }, 'phone'],
    [{ address: 'x'.repeat(301) }, 'address']
  ])('refuses %j with 422 PARTNER_PROFILE_INVALID (field %s), nothing changed', async (body, field) => {
    const before = await dbProfile(ids.otherMaker);
    const auditBefore = await countRows('audit_events');
    const refused = await patch('admin', profileUrl(ids.otherMaker), body);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe('PARTNER_PROFILE_INVALID');
    expect(refused.body.field).toBe(field);
    expect(await dbProfile(ids.otherMaker)).toEqual(before);
    expect(await countRows('audit_events')).toBe(auditBefore);
  });

  it('refuses a body that is not an object: an array, a string and broken JSON', async () => {
    for (const body of ['[{"postalCode":"100-0005"}]', '"100-0005"', '{"postalCode":']) {
      const refused = await patch('admin', profileUrl(ids.otherMaker), body);
      expect(refused.status, body).toBe(422);
      expect(refused.body.code).toBe('PARTNER_PROFILE_INVALID');
    }
  });

  it('404 MAKER_ACCOUNT_NOT_FOUND for a customer, a セブン化学, a deleted maker and an unknown id; 400 for a non-UUID', async () => {
    for (const id of [ids.customer, ids.seven, ids.deletedMaker, uuidv7()]) {
      const answer = await patch('admin', profileUrl(id), { phone: '03-1111-2222' });
      expect(answer.status, id).toBe(404);
      expect(answer.body.code).toBe('MAKER_ACCOUNT_NOT_FOUND');
    }
    expect((await dbProfile(ids.customer)).phone).toBeNull();
    expect((await patch('admin', profileUrl('not-a-uuid'), { phone: '03-1111-2222' })).status).toBe(400);
  });

  it('a stopped maker can still be corrected (like a stopped customer)', async () => {
    const created = await post('admin', '/api/maker-accounts', { name: `合成MP停止${tag()}` });
    expect((await patch('admin', `/api/maker-accounts/${created.body.id}/activation`, { isActive: false })).status).toBe(200);
    const answer = await patch('admin', profileUrl(created.body.id), { phone: '06-1234-5678' });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body.phone).toBe('06-1234-5678');
  });

  it('only the representative edits: staff, viewer and auditor 403 CEO_ONLY, no session 401, nothing changed', async () => {
    const before = await dbProfile(ids.maker);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await patch(role, profileUrl(ids.maker), CANARY);
      expect(refused.status, role).toBe(403);
      expect(refused.body.code).toBe('CEO_ONLY');
      expect(refused.headers.get('cache-control')).toBe('private, no-store');
    }
    expect((await patch(null, profileUrl(ids.maker), CANARY)).status).toBe(401);
    expect(await dbProfile(ids.maker)).toEqual(before);
    expect(await auditRows(ids.maker, 'MAKER_ACCOUNT_PROFILE_UPDATED')).toHaveLength(0);
  });
});

describe('reach: the maker\'s address is the representative\'s, as the customer\'s is', () => {
  const GETS = (project: string) => [
    '/api/me', '/api/projects', `/api/projects/${project}`, `/api/projects/${project}/assignments`, `/api/projects/${project}/audit-history`,
    `/api/projects/${project}/audit-history?limit=500&order=desc`, `/api/projects/${project}/evidence-metadata`, `/api/projects/${project}/film-supply-orders`,
    `/api/projects/${project}/maker-recipient-addresses`, '/api/representative-queue', '/api/assignable-users', '/api/maker-accounts',
    '/api/partner-accounts', '/api/partner-accounts/history', '/api/status-labels', '/api/health'
  ];

  it('the project\'s maker holds canary values (edited through the API); staff, viewer and auditor read none of them on any GET; the representative does', async () => {
    const edit = await patch('admin', profileUrl(ids.maker), CANARY);
    expect(edit.status, edit.text).toBe(200);
    const urls = GETS(ids.projectA);
    const seenByAdmin = new Set<string>();
    for (const url of urls) {
      if (CANARY_RE.test((await get('admin', url)).text)) seenByAdmin.add(url);
    }
    // Control: the sweep can see the canary (the master list and the project's own audit history).
    expect([...seenByAdmin].sort()).toEqual(expect.arrayContaining(['/api/maker-accounts', `/api/projects/${ids.projectA}/audit-history`]));
    // The project's recipient list (admin and assigned staff) never carries the profile, not even for the representative.
    expect(seenByAdmin.has(`/api/projects/${ids.projectA}/maker-recipient-addresses`)).toBe(false);
    const leaks: string[] = [];
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      for (const url of urls) {
        const answer = await get(role, url);
        const found = CANARY_RE.exec(answer.text);
        if (found) leaks.push(`${role} ${answer.status} ${url} ${found[0]}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it('the project recipient list answers the maker without postalCode / address / phone keys (staff and admin)', async () => {
    for (const role of ['admin', 'staff'] as const) {
      const answer = await get(role, `/api/projects/${ids.projectA}/maker-recipient-addresses`);
      expect(answer.status, role).toBe(200);
      expect(Object.keys(answer.body.maker).sort()).toEqual(['externalCode', 'id', 'isActive', 'name', 'recipientAddresses']);
    }
  });

  it('project audit history: the representative sees MAKER_ACCOUNT_PROFILE_UPDATED of this project\'s maker only; staff, viewer and auditor never', async () => {
    await patch('admin', profileUrl(ids.otherMaker), { phone: '011-222-3333' });
    const events = async (role: Role) => (await get(role, `/api/projects/${ids.projectA}/audit-history?limit=500`)).body.events ?? [];
    const admin = (await events('admin')).filter((event: any) => event.action === 'MAKER_ACCOUNT_PROFILE_UPDATED');
    expect(admin.length).toBeGreaterThan(0);
    expect(admin.every((event: any) => event.entityId === ids.maker)).toBe(true);
    expect(admin[0].afterState).toMatchObject({ postalCode: CANARY.postalCode });
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      expect((await events(role)).filter((event: any) => event.action.startsWith('MAKER_ACCOUNT_')), role).toEqual([]);
    }
  });

  it('the audit CSV (the representative\'s) carries this project\'s maker profile row, not another maker\'s', async () => {
    const answer = await get('admin', `/api/projects/${ids.projectA}/exports/audit-events.csv`);
    expect(answer.status, answer.text.slice(0, 200)).toBe(200);
    const rows = answer.text.split('\n').filter((line) => line.includes('MAKER_ACCOUNT_PROFILE_UPDATED'));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((line) => line.includes(ids.maker) && !line.includes(ids.otherMaker))).toBe(true);
    expect((await get('auditor', `/api/projects/${ids.projectA}/exports/audit-events.csv`)).status).toBe(403);
  });
});
