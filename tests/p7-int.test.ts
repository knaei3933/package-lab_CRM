/**
 * P7 (representative's instruction 2026-11-25): create a customer, keep its postal code / address /
 * telephone (migration 0034), audit both, and show them to the representative only.
 * Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, auditEvents, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { canPerform } from '@kanei/core';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { requiredMigrations } from '../apps/api/src/schema-preflight.js';
import { parseAddress, parsePhone, parsePostalCode } from '../apps/api/src/partner-profile.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-int tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), projectA: uuidv7()
};
const DISPLAY = { admin: '合成代表者P7', staff: '合成担当者P7', viewer: '合成閲覧者P7', auditor: '合成監査P7' } as const;
const tokens = { admin: '', staff: '', viewer: '', auditor: '' };
type Role = keyof typeof tokens;
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

// A marker per field: an address, a postal code and a telephone number nobody else may read.
const CANARY = { postalCode: '987-6543', address: 'CANARY-ADDR 大阪府大阪市北区梅田9-8-7 P7タワー', phone: '06-9999-8888' };
const CANARY_RE = /CANARY-ADDR|梅田9-8-7|987-6543|06-9999-8888|P7タワー/;

async function send(role: Role | null, method: string, url: string, body?: unknown, key = `p7-${tag()}-key`) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {}),
      ...(method === 'GET' ? {} : { 'Idempotency-Key': key })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const get = (role: Role | null, url: string) => send(role, 'GET', url);
const post = (role: Role | null, url: string, body: unknown, key?: string) => send(role, 'POST', url, body, key);
const patch = (role: Role | null, url: string, body: unknown, key?: string) => send(role, 'PATCH', url, body, key);

async function auditRows(entityId: string) {
  const { rows } = await pool.query('select action, before_state, after_state, request_metadata, project_id, actor_user_id from audit_events where entity_id = $1 order by occurred_at, id', [entityId]);
  return rows as Array<{ action: string; before_state: any; after_state: any; request_metadata: any; project_id: string | null; actor_user_id: string }>;
}
const dbAccount = async (id: string) => (await pool.query('select name, role, external_code, contact_email, postal_code, address, phone, is_active, updated_at from accounts where id = $1', [id])).rows[0];
const createCustomer = async (extra: Record<string, unknown> = {}) => {
  const answer = await post('admin', '/api/partner-accounts', { name: `合成P7顧客${tag()}`, ...extra });
  expect(answer.status, answer.text).toBe(201);
  return answer.body as Record<string, any>;
};

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p7-int-'));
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
    id: ids[name], username: `${name}_p7`, passwordHash: 'not-a-login-hash', displayName: DISPLAY[name], role: name
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成P7顧客（案件あり）', role: 'end_customer', externalCode: 'P7-CUST' },
    { id: ids.seven, name: '合成P7セブン', role: 'seven', externalCode: 'P7-SEVEN' },
    { id: ids.maker, name: '合成P7メーカー', role: 'maker', externalCode: 'P7-MAKER' }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.projectA, code: 'P7-A', name: '合成P7-A', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'DRAFT',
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

describe('input shapes (pure)', () => {
  it('postal code: 7 digits with or without the hyphen, full-width and 〒 accepted, stored NNN-NNNN', () => {
    expect(parsePostalCode('100-0005')).toEqual({ ok: true, value: '100-0005' });
    expect(parsePostalCode('1000005')).toEqual({ ok: true, value: '100-0005' });
    expect(parsePostalCode('〒１００－０００５')).toEqual({ ok: true, value: '100-0005' });
    expect(parsePostalCode('  ')).toEqual({ ok: true, value: null });
    expect(parsePostalCode(null)).toEqual({ ok: true, value: null });
    for (const bad of ['123', '1234-567', '100-00055', 'abc-defg', 12345, {}]) expect(parsePostalCode(bad).ok, String(bad)).toBe(false);
  });
  it('phone: digits, hyphen, spaces, brackets and a leading +; 6–15 digits', () => {
    expect(parsePhone('03-1234-5678')).toEqual({ ok: true, value: '03-1234-5678' });
    expect(parsePhone('０３（１２３４）５６７８')).toEqual({ ok: true, value: '03(1234)5678' });
    expect(parsePhone('+81 3 1234 5678')).toEqual({ ok: true, value: '+81 3 1234 5678' });
    for (const bad of ['12345', 'abc-1234', '03-1234-5678 ext 9', '0'.repeat(21), '03-12<script>', 123456]) expect(parsePhone(bad).ok, String(bad)).toBe(false);
  });
  it('address: 1–300 code points; newline and tab are collapsed to spaces, other control characters are refused', () => {
    expect(parseAddress('東京都  千代田区\n丸の内1-2-3')).toEqual({ ok: true, value: '東京都 千代田区 丸の内1-2-3' });
    expect(parseAddress('東京都\t千代田区')).toEqual({ ok: true, value: '東京都 千代田区' });
    expect(parseAddress('a'.repeat(300)).ok).toBe(true);
    for (const bad of ['a'.repeat(301), 'x\u0000y', 'x‮y', 5]) expect(parseAddress(bad).ok, String(bad)).toBe(false);
    expect(parseAddress('住所は 300 文字までで入力してください。改行・タブは空白に直し、他の制御文字は使えません').ok).toBe(true);
  });
});

describe('POST /api/partner-accounts (create a customer)', () => {
  it('creates a customer with its profile, stores normalised values and writes one PARTNER_ACCOUNT_CREATED audit row (no project, actor = admin)', async () => {
    const name = `合成P7新顧客${tag()}`;
    const answer = await post('admin', '/api/partner-accounts', { name: `  ${name}  `, externalCode: ` P7-${tag()} `, postalCode: '〒１０００００５', address: '東京都千代田区丸の内1-2-3', phone: '０３－１２３４－５６７８' });
    expect(answer.status, answer.text).toBe(201);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body).toMatchObject({ name, role: 'end_customer', postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678', contactEmail: null, isActive: true, projectCodes: [] });
    const row = await dbAccount(answer.body.id);
    expect(row).toMatchObject({ name, role: 'end_customer', postal_code: '100-0005', phone: '03-1234-5678', contact_email: null, is_active: true });
    const audit = await auditRows(answer.body.id);
    expect(audit.map((entry) => entry.action)).toEqual(['PARTNER_ACCOUNT_CREATED']);
    expect(audit[0]).toMatchObject({ project_id: null, actor_user_id: ids.admin, before_state: null });
    expect(audit[0]!.after_state).toMatchObject({ id: answer.body.id, name, role: 'end_customer', postalCode: '100-0005', phone: '03-1234-5678' });
    expect(audit[0]!.request_metadata).toEqual({ operation: 'partner_account:manage' });
  });

  it('a customer with only a name is fine (every profile field is optional) and null / blank mean "none"', async () => {
    const created = await createCustomer({ postalCode: '', address: null, phone: '   ' });
    expect(created).toMatchObject({ postalCode: null, address: null, phone: null, externalCode: null });
  });

  it('refuses a bad name, code or profile with 422 and writes nothing', async () => {
    const before = (await pool.query('select count(*)::int as n from accounts')).rows[0].n;
    const auditBefore = (await pool.query('select count(*)::int as n from audit_events')).rows[0].n;
    const cases: Array<[Record<string, unknown>, string, string]> = [
      [{}, 'PARTNER_ACCOUNT_INVALID', 'name'],
      [{ name: '   ' }, 'PARTNER_ACCOUNT_INVALID', 'name'],
      [{ name: 'あ'.repeat(201) }, 'PARTNER_ACCOUNT_INVALID', 'name'],
      [{ name: 42 }, 'PARTNER_ACCOUNT_INVALID', 'name'],
      [{ name: 'x\u0000y' }, 'PARTNER_ACCOUNT_INVALID', 'name'],
      [{ name: '合成P7', externalCode: 'c'.repeat(65) }, 'PARTNER_ACCOUNT_INVALID', 'externalCode'],
      [{ name: '合成P7', postalCode: '123' }, 'PARTNER_PROFILE_INVALID', 'postalCode'],
      [{ name: '合成P7', phone: 'abc' }, 'PARTNER_PROFILE_INVALID', 'phone'],
      [{ name: '合成P7', address: 'a'.repeat(301) }, 'PARTNER_PROFILE_INVALID', 'address'],
      [{ name: '合成P7', address: { street: 'x' } }, 'PARTNER_PROFILE_INVALID', 'address']
    ];
    for (const [body, code, field] of cases) {
      const answer = await post('admin', '/api/partner-accounts', body);
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(answer.body, JSON.stringify(body)).toMatchObject({ code, field });
    }
    const notObject = await post('admin', '/api/partner-accounts', ['x']);
    expect(notObject.status).toBe(422);
    expect((await pool.query('select count(*)::int as n from accounts')).rows[0].n).toBe(before);
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(auditBefore);
  });

  it('the validation message never echoes what was typed', async () => {
    const answer = await post('admin', '/api/partner-accounts', { name: '合成P7', address: `${CANARY.address}${'あ'.repeat(300)}`, phone: CANARY.phone + 'x' });
    expect(answer.status).toBe(422);
    expect(answer.text).not.toMatch(CANARY_RE);
  });

  it('refuses a duplicate name or code with 409 PARTNER_ACCOUNT_DUPLICATE (no second row, no second audit row)', async () => {
    const first = await createCustomer({ externalCode: `DUP-${tag()}` });
    const sameName = await post('admin', '/api/partner-accounts', { name: first.name });
    expect(sameName.status).toBe(409);
    expect(sameName.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
    const sameCode = await post('admin', '/api/partner-accounts', { name: `合成P7別名${tag()}`, externalCode: first.externalCode });
    expect(sameCode.status).toBe(409);
    expect(sameCode.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'externalCode' });
    expect((await pool.query('select count(*)::int as n from accounts where name = $1', [first.name])).rows[0].n).toBe(1);
    expect((await auditRows(first.id)).length).toBe(1);
  });

  it('a retry with the same Idempotency-Key and body creates one customer; the same key with another body is refused', async () => {
    const key = `p7-idem-${tag()}-key`;
    const body = { name: `合成P7冪等${tag()}`, phone: '03-1111-2222' };
    const one = await post('admin', '/api/partner-accounts', body, key);
    const two = await post('admin', '/api/partner-accounts', body, key);
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(two.body.id).toBe(one.body.id);
    expect((await pool.query('select count(*)::int as n from accounts where name = $1', [body.name])).rows[0].n).toBe(1);
    expect((await auditRows(one.body.id)).length).toBe(1);
    const other = await post('admin', '/api/partner-accounts', { ...body, name: `${body.name}別` }, key);
    expect(other.status).toBeGreaterThanOrEqual(400);
    expect((await pool.query('select count(*)::int as n from accounts where name = $1', [`${body.name}別`])).rows[0].n).toBe(0);
  });
});

describe('PATCH /api/partner-accounts/:id/profile', () => {
  it('changes only the named fields, audits before → after of the changed ones, and keeps the rest', async () => {
    const created = await createCustomer({ postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678' });
    const answer = await patch('admin', `/api/partner-accounts/${created.id}/profile`, { phone: '０６－１２３４－５６７８' });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ id: created.id, changed: true, changedFields: ['phone'], phone: '06-1234-5678', postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3' });
    expect(await dbAccount(created.id)).toMatchObject({ postal_code: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '06-1234-5678' });
    const audit = (await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_PROFILE_UPDATED');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.before_state).toEqual({ id: created.id, role: 'end_customer', phone: '03-1234-5678' });
    expect(audit[0]!.after_state).toEqual({ id: created.id, role: 'end_customer', phone: '06-1234-5678' });
    expect(audit[0]).toMatchObject({ project_id: null, actor_user_id: ids.admin });
    expect(audit[0]!.request_metadata).toEqual({ operation: 'partner_account:manage', fields: ['phone'] });
  });

  it('null or blank clears a field; the same value again is a no-op without an audit row', async () => {
    const created = await createCustomer({ postalCode: '100-0005', address: '東京都千代田区', phone: '03-1234-5678' });
    const cleared = await patch('admin', `/api/partner-accounts/${created.id}/profile`, { address: null, postalCode: '' });
    expect(cleared.body).toMatchObject({ changed: true, address: null, postalCode: null, phone: '03-1234-5678' });
    expect(cleared.body.changedFields.sort()).toEqual(['address', 'postalCode']);
    const before = (await auditRows(created.id)).length;
    const again = await patch('admin', `/api/partner-accounts/${created.id}/profile`, { address: null, phone: '03-1234-5678' });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ changed: false, changedFields: [] });
    expect((await auditRows(created.id)).length).toBe(before);
  });

  it('refuses an empty body, a body with no profile key, a bad value (422), a bad path (400) and an unknown or maker account (404)', async () => {
    const created = await createCustomer({ phone: '03-1234-5678' });
    for (const body of [{}, { name: 'rename' }, { contactEmail: 'a@b.example' }]) expect((await patch('admin', `/api/partner-accounts/${created.id}/profile`, body)).status, JSON.stringify(body)).toBe(422);
    const bad = await patch('admin', `/api/partner-accounts/${created.id}/profile`, { postalCode: '12' });
    expect(bad.status).toBe(422);
    expect(bad.body).toMatchObject({ code: 'PARTNER_PROFILE_INVALID', field: 'postalCode' });
    expect((await patch('admin', '/api/partner-accounts/not-a-uuid/profile', { phone: '03-1234-5678' })).status).toBe(400);
    expect((await patch('admin', `/api/partner-accounts/${uuidv7()}/profile`, { phone: '03-1234-5678' })).status).toBe(404);
    expect((await patch('admin', `/api/partner-accounts/${ids.maker}/profile`, { phone: '03-1234-5678' })).status).toBe(404);
    expect((await dbAccount(created.id)).phone).toBe('03-1234-5678');
  });

  it('a soft-deleted customer is not found; the セブン化学 account can be edited (it is a partner account)', async () => {
    const gone = await createCustomer();
    await pool.query('update accounts set deleted_at = now() where id = $1', [gone.id]);
    expect((await patch('admin', `/api/partner-accounts/${gone.id}/profile`, { phone: '03-1234-5678' })).status).toBe(404);
    const seven = await patch('admin', `/api/partner-accounts/${ids.seven}/profile`, { phone: '03-5555-6666' });
    expect(seven.status, seven.text).toBe(200);
    expect(seven.body.role).toBe('seven');
  });

  it('two simultaneous edits of one account both land and are both audited (row lock)', async () => {
    const created = await createCustomer();
    const [a, b] = await Promise.all([
      patch('admin', `/api/partner-accounts/${created.id}/profile`, { phone: '03-0000-0001' }),
      patch('admin', `/api/partner-accounts/${created.id}/profile`, { address: '東京都港区' })
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await dbAccount(created.id)).toMatchObject({ phone: '03-0000-0001', address: '東京都港区' });
    expect((await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_PROFILE_UPDATED')).toHaveLength(2);
  });
});

describe('concurrent edits of one field keep a gapless before → after chain in the audit log', () => {
  it('six simultaneous phone changes: every audit row\'s before is the previous row\'s after, and the account ends on the last one', async () => {
    const created = await createCustomer({ phone: '03-0000-0000' });
    const numbers = ['03-1000-0001', '03-1000-0002', '03-1000-0003', '03-1000-0004', '03-1000-0005', '03-1000-0006'];
    const answers = await Promise.all(numbers.map((phone) => patch('admin', `/api/partner-accounts/${created.id}/profile`, { phone })));
    expect(answers.map((answer) => answer.status)).toEqual(numbers.map(() => 200));
    const { rows } = await pool.query("select before_state->>'phone' as before, after_state->>'phone' as after from audit_events where entity_id = $1 and action = 'PARTNER_PROFILE_UPDATED' order by occurred_at, id", [created.id]);
    expect(rows).toHaveLength(6);
    expect(rows[0].before).toBe('03-0000-0000');
    for (let index = 1; index < rows.length; index += 1) expect(rows[index].before, `row ${index}`).toBe(rows[index - 1].after);
    expect((await dbAccount(created.id)).phone).toBe(rows.at(-1).after);
  });
});

describe('permissions: only the representative creates, edits or reads the customer master', () => {
  it('canPerform: partner_account:manage is admin only', () => {
    for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
      const allowed = canPerform({ id: 'x', role, isActive: true, assignedProjectIds: [] }, 'partner_account:manage', 'F1').allowed;
      expect(allowed, role).toBe(role === 'admin');
    }
  });

  it('anonymous → 401; staff, viewer, auditor → 403 CEO_ONLY, on create, edit, list and history; nothing is written and nothing leaks', async () => {
    const created = await createCustomer(CANARY);
    const accountsBefore = (await pool.query('select count(*)::int as n from accounts')).rows[0].n;
    const auditBefore = (await pool.query('select count(*)::int as n from audit_events')).rows[0].n;
    const attempts: Array<[string, string, unknown]> = [
      ['POST', '/api/partner-accounts', { name: `合成P7不許可${tag()}`, address: CANARY.address }],
      ['PATCH', `/api/partner-accounts/${created.id}/profile`, { address: '書き換え' }],
      ['GET', '/api/partner-accounts', undefined],
      ['GET', '/api/partner-accounts/history', undefined]
    ];
    for (const [method, url, body] of attempts) {
      const anon = await send(null, method, url, body);
      expect(anon.status, `anon ${method} ${url}`).toBe(401);
      for (const role of ['staff', 'viewer', 'auditor'] as const) {
        const answer = await send(role, method, url, body);
        expect(answer.status, `${role} ${method} ${url}`).toBe(403);
        expect(answer.body.code).toBe('CEO_ONLY');
        expect(answer.headers.get('cache-control')).toBe('private, no-store');
        expect(answer.text).not.toMatch(CANARY_RE);
      }
    }
    expect((await pool.query('select count(*)::int as n from accounts')).rows[0].n).toBe(accountsBefore);
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(auditBefore);
    expect((await dbAccount(created.id)).address).toBe(CANARY.address);
  });
});

describe('rename and external code', () => {
  it('renames a customer and changes/clears its code; the old values stay only in before_state and issued records are not rewritten', async () => {
    const created = await createCustomer({ externalCode: `OLD-${tag()}` });
    const oldName = created.name;
    const oldCode = created.externalCode;
    const newName = `合成P7改名${tag()}`;
    const newCode = `NEW-${tag()}`;
    const answer = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: `  ${newName}  `, externalCode: ` ${newCode} ` });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ id: created.id, name: newName, externalCode: newCode, role: 'end_customer', isActive: true, changed: true, changedFields: ['name', 'externalCode'] });
    expect(await dbAccount(created.id)).toMatchObject({ name: newName, external_code: newCode });
    const audit = (await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_IDENTITY_UPDATED');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ before_state: { name: oldName, externalCode: oldCode }, after_state: { name: newName, externalCode: newCode }, project_id: null, actor_user_id: ids.admin });

    const cleared = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: newName, externalCode: null });
    expect(cleared.status).toBe(200);
    expect(cleared.body).toMatchObject({ externalCode: null, changedFields: ['externalCode'] });
    expect(await dbAccount(created.id)).toMatchObject({ external_code: null });
    expect(await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.name, oldName))).toHaveLength(0);
  });

  it('refuses invalid values with 422 and duplicate name/code with 409; a no-change save writes no audit row', async () => {
    const created = await createCustomer({ externalCode: `SAME-${tag()}` });
    const before = (await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_IDENTITY_UPDATED').length;
    const same = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: created.name, externalCode: created.externalCode });
    expect(same.body).toMatchObject({ changed: false, changedFields: [] });
    expect((await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_IDENTITY_UPDATED')).toHaveLength(before);

    const sameName = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: '合成P7顧客（案件あり）', externalCode: null });
    expect(sameName.status).toBe(409);
    expect(sameName.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
    const sameCode = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: `別名${tag()}`, externalCode: 'P7-CUST' });
    expect(sameCode.status).toBe(409);
    expect(sameCode.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'externalCode' });
    for (const name of ['x\u200By', 'x\u202Ey', 'x\u0000y']) {
      const refused = await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name, externalCode: null });
      expect(refused.status, JSON.stringify({ name })).toBe(422);
      expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_INVALID', field: 'name' });
    }
    for (const body of [{}, { name: '', externalCode: null }, { name: 'あ'.repeat(201), externalCode: null }, { name: 'x', externalCode: 0 }, { name: 'x', externalCode: 'c'.repeat(65) }]) {
      const refused = await patch('admin', `/api/partner-accounts/${created.id}/identity`, body);
      expect(refused.status, JSON.stringify(body)).toBe(422);
      expect(refused.body.code).toBe('PARTNER_ACCOUNT_INVALID');
    }
    expect((await auditRows(created.id)).filter((entry) => entry.action === 'PARTNER_IDENTITY_UPDATED')).toHaveLength(before);
  });

  it('serializes concurrent renames with a row lock and preserves the applied order in audit before → after', async () => {
    const created = await createCustomer();
    const wanted = Array.from({ length: 6 }, (_, index) => ({ name: `合成P7連続改名${index}-${tag()}`, externalCode: `CHAIN-${index}-${tag()}` }));
    const answers = await Promise.all(wanted.map((identity) => patch('admin', `/api/partner-accounts/${created.id}/identity`, identity)));
    expect(answers.map((answer) => answer.status)).toEqual(Array(6).fill(200));
    const final = await dbAccount(created.id);
    expect(wanted.some((identity) => identity.name === final.name)).toBe(true);
    const { rows } = await pool.query("select before_state->>'name' as before, after_state->>'name' as after from audit_events where entity_id = $1 and action = 'PARTNER_IDENTITY_UPDATED' order by occurred_at, id", [created.id]);
    expect(rows).toHaveLength(6);
    expect(rows[0].before).toBe(created.name);
    for (let index = 1; index < rows.length; index += 1) expect(rows[index].before, `row ${index}`).toBe(rows[index - 1].after);
    expect(wanted.some((identity) => identity.name === rows.at(-1).after)).toBe(true);
  });

  it('two simultaneous customers renamed to one duplicate target produce exactly one success and one 409', async () => {
    const first = await createCustomer();
    const second = await createCustomer();
    const targetName = `合成P7競合同名${tag()}`;
    const answers = await Promise.all([
      patch('admin', `/api/partner-accounts/${first.id}/identity`, { name: targetName, externalCode: null }, `identity-race-a-${tag()}`),
      patch('admin', `/api/partner-accounts/${second.id}/identity`, { name: targetName, externalCode: null }, `identity-race-b-${tag()}`)
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    expect((await db.select({ id: accounts.id }).from(accounts).where(eq(accounts.name, targetName))).length).toBe(1);
  });
});

describe('stop and restart a customer', () => {
  it('the same stop or restart state returns changed=false and adds no activation audit row', async () => {
    const customer = await createCustomer();
    const first = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false });
    expect(first.status, first.text).toBe(200);
    expect(first.body).toMatchObject({ isActive: false, changed: true });
    const afterStop = (await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED');
    expect(afterStop).toHaveLength(1);

    const sameStop = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false });
    expect(sameStop.status, sameStop.text).toBe(200);
    expect(sameStop.body).toMatchObject({ isActive: false, changed: false });
    expect((await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED')).toHaveLength(1);

    const restart = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: true });
    expect(restart.status, restart.text).toBe(200);
    expect(restart.body).toMatchObject({ isActive: true, changed: true });
    const afterRestart = (await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED');
    expect(afterRestart).toHaveLength(2);
    expect(afterRestart[1]).toMatchObject({ before_state: { isActive: false }, after_state: { isActive: true } });

    const sameRestart = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: true });
    expect(sameRestart.status, sameRestart.text).toBe(200);
    expect(sameRestart.body).toMatchObject({ isActive: true, changed: false });
    expect((await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED')).toHaveLength(2);
  });

  it('a soft-deleted unfinished project is not open work, so the customer can stop', async () => {
    const customer = await createCustomer();
    const projectId = uuidv7();
    await db.insert(projects).values({
      id: projectId, code: `P7-DELETED-${tag()}`, name: '合成P7削済進行中', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ACTIVE',
      endCustomerAccountId: customer.id, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin,
      createdAt: new Date(), updatedAt: new Date(), deletedAt: new Date()
    } as any);
    const answer = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ isActive: false, changed: true });
    expect((await dbAccount(customer.id)).is_active).toBe(false);
    expect((await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED')).toHaveLength(1);
  });

  it('the selectable list reports only non-archived projects as open project count', async () => {
    const customer = await createCustomer();
    await db.insert(projects).values({
      id: uuidv7(), code: `P7-COUNT-${tag()}`, name: '合成P7完了件数', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ARCHIVED',
      endCustomerAccountId: customer.id, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin,
      createdAt: new Date(), updatedAt: new Date()
    } as any);
    const row = (await get('admin', '/api/partner-accounts')).body.accounts.find((entry: any) => entry.id === customer.id);
    expect(row).toMatchObject({ isActive: true, openProjectCount: 0 });
    expect(row.projectCodes).toHaveLength(1);
  });

  it('refuses stopping a customer that has DRAFT / ACTIVE work, allows it after ARCHIVED, hides it from the selectable default list, and restarts it', async () => {
    const stopped = await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: false });
    expect(stopped.status).toBe(409);
    expect(stopped.body).toMatchObject({ code: 'PARTNER_HAS_OPEN_PROJECTS' });
    expect((await dbAccount(ids.customer)).is_active).toBe(true);
    await pool.query("update projects set status = 'ACTIVE' where id = $1", [ids.projectA]);
    expect((await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: false })).body.code).toBe('PARTNER_HAS_OPEN_PROJECTS');
    await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.projectA]);
    expect((await auditRows(ids.customer)).some((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED')).toBe(false);

    const customer = await createCustomer();
    const now = new Date();
    await db.insert(projects).values({
      id: uuidv7(), code: `P7-ARCH-${tag()}`, name: '合成P7完了案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ARCHIVED',
      endCustomerAccountId: customer.id, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin, createdAt: now, updatedAt: now
    } as any);
    await pool.query('update projects set status = $2 where id = $1', [customer.id, 'ARCHIVED']);
    const stop = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false });
    expect(stop.status, stop.text).toBe(200);
    expect(stop.body).toMatchObject({ isActive: false, changed: true });
    expect((await dbAccount(customer.id)).is_active).toBe(false);
    const selectable = await get('admin', '/api/partner-accounts');
    expect(selectable.body.accounts.some((row: any) => row.id === customer.id)).toBe(false);
    const withInactive = await get('admin', '/api/partner-accounts?includeInactive=true');
    expect(withInactive.body.accounts.find((row: any) => row.id === customer.id)).toMatchObject({ isActive: false, name: customer.name });
    const audit = (await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ before_state: { isActive: true }, after_state: { isActive: false } });

    const restart = await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: true });
    expect(restart.status).toBe(200);
    expect((await dbAccount(customer.id)).is_active).toBe(true);
    expect((await get('admin', '/api/partner-accounts')).body.accounts.some((row: any) => row.id === customer.id)).toBe(true);
    expect((await auditRows(customer.id)).filter((entry) => entry.action === 'PARTNER_ACTIVATION_UPDATED')).toHaveLength(2);
  });

  it('an inactive customer cannot become a new project; seven and maker targets are not customer lifecycle routes', async () => {
    const customer = await createCustomer();
    await patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false });
    const refused = await post('admin', '/api/projects', {
      code: `P7-INACTIVE-${tag()}`, name: '停止顧客の新規', route: 'F1',
      endCustomerAccountId: customer.id, sevenAccountId: ids.seven, makerAccountId: ids.maker
    });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'PROJECT_ACCOUNT_INVALID' });
    for (const id of [ids.seven, ids.maker, uuidv7()]) {
      expect((await patch('admin', `/api/partner-accounts/${id}/activation`, { isActive: false })).status).toBe(404);
      expect((await patch('admin', `/api/partner-accounts/${id}/identity`, { name: 'x', externalCode: null })).status).toBe(404);
    }
  });

  it('stopping and project creation are serialized: exactly one wins, and the database agrees with the answer', async () => {
    const customer = await createCustomer();
    const code = `P7-RACE-${tag()}`;
    const [created, stopped] = await Promise.all([
      post('admin', '/api/projects', {
        code, name: '停止と競合', route: 'F1',
        endCustomerAccountId: customer.id, sevenAccountId: ids.seven, makerAccountId: ids.maker
      }, `project-race-${tag()}`),
      patch('admin', `/api/partner-accounts/${customer.id}/activation`, { isActive: false }, `stop-race-${tag()}`)
    ]);
    expect([created.status, stopped.status]).not.toEqual([201, 200]);
    const project = await db.select({ id: projects.id }).from(projects).where(eq(projects.code, code));
    if (created.status === 201) {
      expect(stopped.status).toBe(409);
      expect(project).toHaveLength(1);
      expect((await dbAccount(customer.id)).is_active).toBe(true);
    } else {
      expect(created.status).toBe(422);
      expect(stopped.status).toBe(200);
      expect(project).toHaveLength(0);
      expect((await dbAccount(customer.id)).is_active).toBe(false);
    }
  });

  it('anonymous and non-representative roles cannot read identity / activation routes; new rows stay out of non-admin project history', async () => {
    const created = await createCustomer();
    const attempts: Array<[Role | null, string, string, unknown]> = [
      [null, 'PATCH', `/api/partner-accounts/${created.id}/identity`, { name: 'x', externalCode: null }],
      [null, 'PATCH', `/api/partner-accounts/${created.id}/activation`, { isActive: false }],
      ...(['staff', 'viewer', 'auditor'] as const).flatMap((role): Array<[Role, string, string, unknown]> => [
        [role, 'PATCH', `/api/partner-accounts/${created.id}/identity`, { name: 'x', externalCode: null }],
        [role, 'PATCH', `/api/partner-accounts/${created.id}/activation`, { isActive: false }]
      ])
    ];
    const accountsBefore = (await pool.query('select count(*)::int as n from accounts')).rows[0].n;
    const auditBefore = (await pool.query('select count(*)::int as n from audit_events')).rows[0].n;
    for (const [role, method, url, body] of attempts) {
      const answer = await send(role, method, url, body);
      expect(answer.status, `${role} ${method} ${url}`).toBe(role === null ? 401 : 403);
      if (role !== null) expect(answer.body.code).toBe('CEO_ONLY');
    }
    expect((await pool.query('select count(*)::int as n from accounts')).rows[0].n).toBe(accountsBefore);
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(auditBefore);
  });

  it('the representative sees identity / activation in project history; staff, viewer and auditor see neither', async () => {
    await patch('admin', `/api/partner-accounts/${ids.customer}/identity`, { name: '合成P7顧客（案件あり・改名）', externalCode: 'P7-CUST-2' });
    const originalStatus = (await pool.query('select status::text as status from projects where id = $1', [ids.projectA])).rows[0].status;
    await pool.query("update projects set status = 'ARCHIVED' where id = $1", [ids.projectA]);
    await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: false });
    await pool.query('update projects set status = $2 where id = $1', [ids.projectA, originalStatus]);
    await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: true });
    const url = `/api/projects/${ids.projectA}/audit-history?limit=500`;
    const actions = async (role: Role) => (await get(role, url)).body.events?.map((event: any) => event.action) ?? [];
    const admin = await actions('admin');
    expect(admin).toContain('PARTNER_IDENTITY_UPDATED');
    expect(admin).toContain('PARTNER_ACTIVATION_UPDATED');
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const seen = await actions(role);
      expect(seen.filter((action: string) => ['PARTNER_IDENTITY_UPDATED', 'PARTNER_ACTIVATION_UPDATED'].includes(action)), role).toEqual([]);
    }
  });
});

describe('reading: GET /api/partner-accounts and /history (representative)', () => {
  it('the list carries postalCode / address / phone and the new customer appears; history lists created / profile / contact rows newest first with the actor', async () => {
    const created = await createCustomer(CANARY);
    await patch('admin', `/api/partner-accounts/${created.id}/profile`, { phone: '03-7777-8888' });
    await patch('admin', `/api/partner-accounts/${created.id}/contact-email`, { contactEmail: 'approvals@customer-p7.example' });
    const list = await get('admin', '/api/partner-accounts');
    expect(list.status).toBe(200);
    const row = list.body.accounts.find((entry: any) => entry.id === created.id);
    expect(row).toMatchObject({ role: 'end_customer', postalCode: CANARY.postalCode, address: CANARY.address, phone: '03-7777-8888', contactEmail: 'approvals@customer-p7.example' });
    const history = await get('admin', '/api/partner-accounts/history?limit=100');
    expect(history.status).toBe(200);
    const mine = history.body.events.filter((event: any) => event.accountId === created.id);
    expect(mine.map((event: any) => event.action)).toEqual(['PARTNER_CONTACT_EMAIL_UPDATED', 'PARTNER_PROFILE_UPDATED', 'PARTNER_ACCOUNT_CREATED']);
    expect(mine[0]).toMatchObject({ accountName: created.name, actorDisplayName: DISPLAY.admin });
    expect((await get('admin', '/api/partner-accounts/history?limit=1')).body.events).toHaveLength(1);
    expect((await get('admin', '/api/partner-accounts/history?limit=abc')).status).toBe(200);
  });

  it('history never lists a maker account\'s events, even one carrying a partner action written around the API', async () => {
    const maker = await post('admin', '/api/maker-accounts', { name: `合成P7メーカー${tag()}` });
    expect(maker.status).toBe(201);
    await pool.query("insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at) values ($1, null, $2, 'PARTNER_PROFILE_UPDATED', 'account', $3, '{}'::jsonb, now())", [uuidv7(), ids.admin, maker.body.id]);
    const history = await get('admin', '/api/partner-accounts/history?limit=100');
    expect(history.body.events.some((event: any) => event.accountId === maker.body.id)).toBe(false);
  });
});

describe('canary: the new fields reach the representative and nobody else, on any GET', () => {
  const GETS = (project: string) => [
    '/api/me', '/api/projects', `/api/projects/${project}`, `/api/projects/${project}/assignments`, `/api/projects/${project}/audit-history`,
    `/api/projects/${project}/audit-history?limit=500&order=desc`, `/api/projects/${project}/evidence-metadata`, `/api/projects/${project}/film-supply-orders`,
    `/api/projects/${project}/maker-recipient-addresses`, '/api/representative-queue', '/api/assignable-users', '/api/maker-accounts',
    '/api/partner-accounts', '/api/partner-accounts/history', '/api/status-labels', '/api/health'
  ];

  it('the project\'s own customer holds canary address / postal code / phone (created, then edited); staff, viewer and auditor read none of it on any GET; the representative does', async () => {
    await pool.query("update accounts set postal_code = $2, address = $3, phone = $4 where id = $1", [ids.customer, CANARY.postalCode, CANARY.address, CANARY.phone]);
    // Both audit kinds exist for the project's customer, with the canary inside them.
    const edit = await patch('admin', `/api/partner-accounts/${ids.customer}/profile`, { address: `${CANARY.address} 別館`, phone: CANARY.phone, postalCode: CANARY.postalCode });
    expect(edit.status, edit.text).toBe(200);
    const made = await createCustomer(CANARY);
    expect(made.address).toBe(CANARY.address);
    const urls = GETS(ids.projectA);
    const seenByAdmin = new Set<string>();
    for (const url of urls) {
      const answer = await get('admin', url);
      if (CANARY_RE.test(answer.text)) seenByAdmin.add(url);
    }
    // Control: the sweep can see the canary (partner list, history, the project\'s own audit history).
    expect([...seenByAdmin].sort()).toEqual(expect.arrayContaining(['/api/partner-accounts', '/api/partner-accounts/history', `/api/projects/${ids.projectA}/audit-history`]));
    const leaks: string[] = [];
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      for (const url of urls) {
        const answer = await get(role, url);
        const found = CANARY_RE.exec(answer.text) ?? CANARY_RE.exec(Buffer.from(answer.text, 'utf8').toString('latin1'));
        if (found) leaks.push(`${role} ${answer.status} ${url} ${found[0]}`);
      }
    }
    expect(leaks).toEqual([]);
  });

  it('the project\'s audit history: the representative sees the customer\'s profile change, the auditor sees only the contact-address change, staff and viewer see neither', async () => {
    await patch('admin', `/api/partner-accounts/${ids.customer}/contact-email`, { contactEmail: `approvals@p7-${tag()}.example` });
    const actions = async (role: Role) => (await get(role, `/api/projects/${ids.projectA}/audit-history?limit=500`)).body.events?.map((event: any) => event.action) ?? [];
    expect(await actions('admin')).toEqual(expect.arrayContaining(['PARTNER_PROFILE_UPDATED', 'PARTNER_CONTACT_EMAIL_UPDATED']));
    const auditor = await actions('auditor');
    expect(auditor).toContain('PARTNER_CONTACT_EMAIL_UPDATED');
    expect(auditor).not.toContain('PARTNER_PROFILE_UPDATED');
    expect(auditor).not.toContain('PARTNER_ACCOUNT_CREATED');
    for (const role of ['staff', 'viewer'] as const) {
      const seen = await actions(role);
      expect(seen.filter((action: string) => action.startsWith('PARTNER_')), role).toEqual([]);
    }
  });

  it('the GET route list: the two partner reads are the only partner GETs (a new one fails here until swept)', async () => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(path.join(__dirname, '../apps/api/src/p5-routes.ts'), 'utf8');
    expect([...source.matchAll(/app\.get\('([^']+)'/g)].map((match) => match[1]).sort()).toEqual(['/api/partner-accounts', '/api/partner-accounts/history']);
  });
});

describe('database: migration 0034', () => {
  it('the three columns are nullable text and the journal and the preflight know the migration', async () => {
    const { rows } = await pool.query("select column_name, data_type, is_nullable from information_schema.columns where table_name = 'accounts' and column_name in ('postal_code','address','phone') order by column_name");
    expect(rows).toEqual([
      { column_name: 'address', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'phone', data_type: 'text', is_nullable: 'YES' },
      { column_name: 'postal_code', data_type: 'text', is_nullable: 'YES' }
    ]);
    const migration = requiredMigrations().find((entry) => entry.tag === '0034_p7_account_profile');
    expect(migration?.hash).toMatch(/^[0-9a-f]{64}$/);
    const ledger = await pool.query("select count(*)::int as n from drizzle.__drizzle_migrations where created_at = $1", [migration!.createdAt]);
    expect(ledger.rows[0].n).toBe(1);
  });

  it('the CHECK constraints refuse a malformed value even when written around the API', async () => {
    const id = uuidv7();
    for (const [column, value] of [['postal_code', '1000005'], ['postal_code', '１００-０００５'], ['address', ''], ['phone', '12345'], ['phone', '1'.repeat(21)]] as const) {
      await expect(pool.query(`insert into accounts (id, name, role, ${column}) values ($1, $2, 'end_customer', $3)`, [id, `合成P7直接${tag()}`, value]), `${column}=${value}`).rejects.toMatchObject({ code: '23514' });
    }
    await pool.query("insert into accounts (id, name, role, postal_code, address, phone) values ($1, $2, 'end_customer', '100-0005', 'x', '03-1234-5678')", [id, `合成P7直接${tag()}`]);
  });

  it('an account written before the migration shape (no profile at all) reads as nulls', async () => {
    const answer = await get('admin', '/api/partner-accounts');
    const seven = answer.body.accounts.find((entry: any) => entry.id === ids.seven);
    expect(seven).toHaveProperty('postalCode');
    const plain = await db.select().from(accounts).where(eq(accounts.id, ids.maker));
    expect(plain[0]).toMatchObject({ postalCode: null, address: null, phone: null });
  });
});

describe('the audit log stays append-only for the new events', () => {
  it('an audit row of the new kinds cannot be updated or deleted', async () => {
    const created = await createCustomer();
    await expect(pool.query("update audit_events set action = 'X' where entity_id = $1", [created.id])).rejects.toBeTruthy();
    await expect(pool.query('delete from audit_events where entity_id = $1', [created.id])).rejects.toBeTruthy();
    expect(await db.select({ id: auditEvents.id }).from(auditEvents).where(eq(auditEvents.entityId, created.id))).toHaveLength(1);
  });
});
