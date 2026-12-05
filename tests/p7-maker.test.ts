/**
 * P7 maker lifecycle: a maker account's name can be changed and the account can be stopped and resumed —
 * the same shape as the customer's identity / activation routes (tests/p7-int.test.ts), by the same actor
 * (the representative), with the customer's rule: a maker with a project that is not ARCHIVED (and not
 * soft-deleted) cannot be stopped. The 取引先コード is not changed here.
 * Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-maker tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), projectA: uuidv7()
};
const DISPLAY = { admin: '合成代表者MK', staff: '合成担当者MK', viewer: '合成閲覧者MK', auditor: '合成監査MK' } as const;
const tokens = { admin: '', staff: '', viewer: '', auditor: '' };
type Role = keyof typeof tokens;
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(role: Role | null, method: string, url: string, body?: unknown, key = `mk-${tag()}-key`) {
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

async function auditRows(entityId: string, action?: string) {
  const { rows } = await pool.query('select action, before_state, after_state, request_metadata, project_id, actor_user_id from audit_events where entity_id = $1 order by occurred_at, id', [entityId]);
  return (rows as Array<{ action: string; before_state: any; after_state: any; request_metadata: any; project_id: string | null; actor_user_id: string }>)
    .filter((row) => action === undefined || row.action === action);
}
const dbAccount = async (id: string) => (await pool.query('select name, role, external_code, is_active, updated_at from accounts where id = $1', [id])).rows[0];
const createMaker = async (extra: Record<string, unknown> = {}) => {
  const answer = await post('admin', '/api/maker-accounts', { name: `合成MKメーカー${tag()}`, ...extra });
  expect(answer.status, answer.text).toBe(201);
  return answer.body as Record<string, any>;
};
const insertProject = async (makerId: string, status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED', deleted = false) => {
  const now = new Date();
  const id = uuidv7();
  await db.insert(projects).values({
    id, code: `MK-${tag()}`, name: `合成MK案件${tag()}`, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status,
    endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: makerId, createdByUserId: ids.admin,
    createdAt: now, updatedAt: now, ...(deleted ? { deletedAt: now } : {})
  } as any);
  return id;
};
const identityUrl = (id: string) => `/api/maker-accounts/${id}/identity`;
const activationUrl = (id: string) => `/api/maker-accounts/${id}/activation`;

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p7-maker-'));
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
    id: ids[name], username: `${name}_mk`, passwordHash: 'not-a-login-hash', displayName: DISPLAY[name], role: name
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成MK顧客', role: 'end_customer', externalCode: 'MK-CUST' },
    { id: ids.seven, name: '合成MKセブン', role: 'seven', externalCode: 'MK-SEVEN' },
    { id: ids.maker, name: '合成MKメーカー（案件あり）', role: 'maker', externalCode: 'MK-MAKER' }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.projectA, code: 'MK-A', name: '合成MK-A', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'DRAFT',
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

describe('PATCH /api/maker-accounts/:accountId/identity (rename)', () => {
  it('renames, collapses and trims the name, keeps the code, writes one MAKER_ACCOUNT_IDENTITY_UPDATED audit row (no project, actor = admin)', async () => {
    const created = await createMaker({ externalCode: `MK-${tag()}` });
    const newName = `合成MK改名${tag()}`;
    const answer = await patch('admin', identityUrl(created.id), { name: `  ${newName.replace('改名', '改 名')}  ` });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body).toMatchObject({ id: created.id, name: newName.replace('改名', '改 名'), externalCode: created.externalCode, isActive: true, changed: true });
    expect(await dbAccount(created.id)).toMatchObject({ name: newName.replace('改名', '改 名'), role: 'maker', external_code: created.externalCode, is_active: true });
    const audit = await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      before_state: { id: created.id, role: 'maker', name: created.name },
      after_state: { id: created.id, role: 'maker', name: newName.replace('改名', '改 名') },
      project_id: null, actor_user_id: ids.admin, request_metadata: { operation: 'maker_master:manage', fields: ['name'] }
    });
    // The list the maker screen reads shows the new name and no second maker.
    const list = (await get('admin', '/api/maker-accounts')).body.makers as any[];
    expect(list.filter((maker) => maker.id === created.id)).toHaveLength(1);
    expect(list.some((maker) => maker.name === created.name)).toBe(false);
  });

  it('a save of the same name changes nothing and writes no audit row (updated_at stays)', async () => {
    const created = await createMaker();
    const before = await dbAccount(created.id);
    const same = await patch('admin', identityUrl(created.id), { name: `  ${created.name}  ` });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ changed: false, name: created.name });
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(0);
    expect((await dbAccount(created.id)).updated_at).toEqual(before.updated_at);
  });

  it('refuses a name another maker already has with 409 MAKER_ACCOUNT_DUPLICATE; a customer or セブン化学 with the same name does not block', async () => {
    const a = await createMaker();
    const b = await createMaker();
    const refused = await patch('admin', identityUrl(b.id), { name: a.name });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'MAKER_ACCOUNT_DUPLICATE', field: 'name' });
    expect((await dbAccount(b.id)).name).toBe(b.name);
    expect(await auditRows(b.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(0);
    // The unique rule is per role: a customer named like the maker's new name is not a duplicate.
    const sharedName = `合成MK共通名${tag()}`;
    await db.insert(accounts).values({ id: uuidv7(), name: sharedName, role: 'end_customer' } as any);
    const allowed = await patch('admin', identityUrl(b.id), { name: sharedName });
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.body).toMatchObject({ name: sharedName, changed: true });
  });

  it.each([
    ['empty', {}],
    ['blank', { name: '   ' }],
    ['too long (201 code points)', { name: 'あ'.repeat(201) }],
    ['not a string', { name: 5 }],
    ['null', { name: null }],
    ['NUL', { name: 'x\u0000y' }],
    ['zero-width space', { name: 'x​y' }],
    ['right-to-left override', { name: 'x‮y' }],
    ['a control character', { name: 'x\u0007y' }],
    ['a lone surrogate', { name: 'x\ud800y' }]
  ])('refuses %s with 422 MAKER_ACCOUNT_INVALID and changes nothing', async (_label, body) => {
    const created = await createMaker();
    const refused = await patch('admin', identityUrl(created.id), body);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body).toMatchObject({ code: 'MAKER_ACCOUNT_INVALID', field: 'name' });
    expect((await dbAccount(created.id)).name).toBe(created.name);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(0);
  });

  it('accepts exactly 200 code points (the boundary), and refuses a body that is not an object', async () => {
    const created = await createMaker();
    const exact = 'あ'.repeat(199) + `${counter % 10}`;
    expect([...exact]).toHaveLength(200);
    expect((await patch('admin', identityUrl(created.id), { name: exact })).status).toBe(200);
    for (const body of [[], 'x', 7, null]) {
      const refused = await patch('admin', identityUrl(created.id), body);
      expect([refused.status, refused.body.code], JSON.stringify(body)).toEqual([422, 'MAKER_ACCOUNT_INVALID']);
    }
  });

  it('does not change the 取引先コード: an externalCode in the body is refused (field externalCode) and nothing is written', async () => {
    const created = await createMaker({ externalCode: `MK-KEEP-${tag()}` });
    for (const externalCode of ['NEW-CODE', null, '']) {
      const refused = await patch('admin', identityUrl(created.id), { name: `合成MK別名${tag()}`, externalCode });
      expect(refused.status, JSON.stringify({ externalCode })).toBe(422);
      expect(refused.body).toMatchObject({ code: 'MAKER_ACCOUNT_INVALID', field: 'externalCode' });
    }
    expect(await dbAccount(created.id)).toMatchObject({ name: created.name, external_code: created.externalCode });
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(0);
  });

  it('only the representative: 401 without a session, 403 CEO_ONLY for staff, viewer and auditor (nothing written)', async () => {
    const created = await createMaker();
    expect((await patch(null, identityUrl(created.id), { name: 'x' })).status).toBe(401);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await patch(role, identityUrl(created.id), { name: `合成MK越権${tag()}` });
      expect([refused.status, refused.body.code], role).toEqual([403, 'CEO_ONLY']);
      expect(refused.headers.get('cache-control')).toBe('private, no-store');
    }
    expect((await dbAccount(created.id)).name).toBe(created.name);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(0);
  });

  it('a bad id is 400; a customer, セブン化学, an unknown id and a soft-deleted maker are 404 MAKER_ACCOUNT_NOT_FOUND', async () => {
    expect((await patch('admin', identityUrl('not-a-uuid'), { name: 'x' })).status).toBe(400);
    const deleted = await createMaker();
    await pool.query('update accounts set deleted_at = now() where id = $1', [deleted.id]);
    for (const id of [ids.customer, ids.seven, uuidv7(), deleted.id]) {
      const refused = await patch('admin', identityUrl(id), { name: `合成MK対象外${tag()}` });
      expect([refused.status, refused.body.code], id).toEqual([404, 'MAKER_ACCOUNT_NOT_FOUND']);
    }
    expect((await dbAccount(ids.customer)).name).toBe('合成MK顧客');
  });

  it('a rename keeps the maker usable: its project still points at the same account', async () => {
    const renamed = await patch('admin', identityUrl(ids.maker), { name: '合成MKメーカー（案件あり）' });
    expect(renamed.status).toBe(200);
    const [project] = await db.select({ makerAccountId: projects.makerAccountId }).from(projects).where(eq(projects.id, ids.projectA));
    expect(project!.makerAccountId).toBe(ids.maker);
  });
});

describe('PATCH /api/maker-accounts/:accountId/activation (stop / resume)', () => {
  it('stops a maker with no open project, writes one MAKER_ACCOUNT_ACTIVATION_UPDATED row, and resumes it', async () => {
    const created = await createMaker();
    const stop = await patch('admin', activationUrl(created.id), { isActive: false });
    expect(stop.status, stop.text).toBe(200);
    expect(stop.headers.get('cache-control')).toBe('private, no-store');
    expect(stop.body).toMatchObject({ id: created.id, name: created.name, isActive: false, changed: true });
    expect((await dbAccount(created.id)).is_active).toBe(false);
    const audit = await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED');
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      before_state: { id: created.id, role: 'maker', isActive: true }, after_state: { id: created.id, role: 'maker', isActive: false },
      project_id: null, actor_user_id: ids.admin, request_metadata: { operation: 'maker_master:manage' }
    });
    // The master list still shows a stopped maker (with its flag) so it can be resumed.
    expect(((await get('admin', '/api/maker-accounts')).body.makers as any[]).find((maker) => maker.id === created.id)).toMatchObject({ isActive: false, name: created.name });
    const resume = await patch('admin', activationUrl(created.id), { isActive: true });
    expect(resume.status).toBe(200);
    expect(resume.body).toMatchObject({ isActive: true, changed: true });
    expect((await dbAccount(created.id)).is_active).toBe(true);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED')).toHaveLength(2);
  });

  it('refuses to stop a maker that has a DRAFT or ACTIVE project (409 MAKER_HAS_OPEN_PROJECTS), writes nothing, and allows it once the project is ARCHIVED', async () => {
    const created = await createMaker();
    const project = await insertProject(created.id, 'DRAFT');
    for (const status of ['DRAFT', 'ACTIVE']) {
      await pool.query('update projects set status = $2::project_status where id = $1', [project, status]);
      const refused = await patch('admin', activationUrl(created.id), { isActive: false });
      expect([refused.status, refused.body.code], status).toEqual([409, 'MAKER_HAS_OPEN_PROJECTS']);
      expect((await dbAccount(created.id)).is_active).toBe(true);
      expect(await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED')).toHaveLength(0);
    }
    await pool.query("update projects set status = 'ARCHIVED' where id = $1", [project]);
    const stop = await patch('admin', activationUrl(created.id), { isActive: false });
    expect(stop.status, stop.text).toBe(200);
    expect((await dbAccount(created.id)).is_active).toBe(false);
  });

  it('a soft-deleted unfinished project is not open work, so the maker can stop (D19)', async () => {
    const created = await createMaker();
    await insertProject(created.id, 'ACTIVE', true);
    const stop = await patch('admin', activationUrl(created.id), { isActive: false });
    expect(stop.status, stop.text).toBe(200);
    expect(stop.body).toMatchObject({ isActive: false, changed: true });
  });

  it('a project that belongs to another maker is not this maker\'s open work', async () => {
    const mine = await createMaker();
    const other = await createMaker();
    await insertProject(other.id, 'ACTIVE');
    expect((await patch('admin', activationUrl(mine.id), { isActive: false })).status).toBe(200);
    expect((await patch('admin', activationUrl(other.id), { isActive: false })).status).toBe(409);
  });

  it('a stop of a stopped maker (and a resume of an active one) changes nothing and writes no audit row', async () => {
    const created = await createMaker();
    const resumeActive = await patch('admin', activationUrl(created.id), { isActive: true });
    expect(resumeActive.body).toMatchObject({ isActive: true, changed: false });
    await patch('admin', activationUrl(created.id), { isActive: false });
    const before = await dbAccount(created.id);
    const again = await patch('admin', activationUrl(created.id), { isActive: false });
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ isActive: false, changed: false });
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED')).toHaveLength(1);
    expect((await dbAccount(created.id)).updated_at).toEqual(before.updated_at);
  });

  /**
   * Hold the account row with an open transaction, fire three writes, and release only when all of
   * them are waiting on a lock: whether the route took the row lock FOR UPDATE then decides the result
   * (without it, all three read the old state and each writes its own audit row).
   */
  async function threeWritesBehindALock(accountId: string, requests: Array<() => Promise<{ status: number; body: any }>>) {
    const holder = await pool.connect();
    try {
      await holder.query('begin');
      await holder.query('select id from accounts where id = $1 for update', [accountId]);
      const pending = requests.map((request) => request());
      const deadline = Date.now() + 8_000;
      for (;;) {
        const { rows } = await pool.query("select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()");
        if (rows[0].n >= requests.length || Date.now() > deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      await holder.query('commit');
      return await Promise.all(pending);
    } finally {
      holder.release();
    }
  }

  it('three parallel stops: one stops it (changed true), the others change nothing, one audit row', async () => {
    const created = await createMaker();
    const answers = await threeWritesBehindALock(created.id, [1, 2, 3].map((n) => () => patch('admin', activationUrl(created.id), { isActive: false }, `mk-par-${tag()}-${n}`)));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(answers.filter((answer) => answer.body.changed === true)).toHaveLength(1);
    expect(answers.filter((answer) => answer.body.changed === false)).toHaveLength(2);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED')).toHaveLength(1);
    expect((await dbAccount(created.id)).is_active).toBe(false);
  });

  it('three parallel renames to the same new name: one writes the audit row, the others change nothing', async () => {
    const created = await createMaker();
    const name = `合成MK並行${tag()}`;
    const answers = await threeWritesBehindALock(created.id, [1, 2, 3].map((n) => () => patch('admin', identityUrl(created.id), { name }, `mk-ren-${tag()}-${n}`)));
    expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
    expect(answers.filter((answer) => answer.body.changed === true)).toHaveLength(1);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_IDENTITY_UPDATED')).toHaveLength(1);
    expect((await dbAccount(created.id)).name).toBe(name);
  });

  it('a stopped maker cannot become a new project (422 PROJECT_ACCOUNT_INVALID); resuming it allows it again', async () => {
    const created = await createMaker();
    await patch('admin', activationUrl(created.id), { isActive: false });
    const payload = { name: '停止メーカーの新規', route: 'F1', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: created.id };
    const refused = await post('admin', '/api/projects', { ...payload, code: `MK-STOPPED-${tag()}` });
    expect(refused.status).toBe(422);
    expect(refused.body).toMatchObject({ code: 'PROJECT_ACCOUNT_INVALID' });
    await patch('admin', activationUrl(created.id), { isActive: true });
    expect((await post('admin', '/api/projects', { ...payload, code: `MK-RESUMED-${tag()}` })).status).toBe(201);
  });

  it('stopping and project creation are serialized: exactly one wins, and the database agrees with the answer', async () => {
    const created = await createMaker();
    const code = `MK-RACE-${tag()}`;
    const [made, stopped] = await Promise.all([
      post('admin', '/api/projects', {
        code, name: '停止と競合', route: 'F1', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: created.id
      }, `mk-project-race-${tag()}`),
      patch('admin', activationUrl(created.id), { isActive: false }, `mk-stop-race-${tag()}`)
    ]);
    expect([made.status, stopped.status]).not.toEqual([201, 200]);
    const rows = await db.select({ id: projects.id }).from(projects).where(eq(projects.code, code));
    if (made.status === 201) {
      expect(stopped.status).toBe(409);
      expect(rows).toHaveLength(1);
      expect((await dbAccount(created.id)).is_active).toBe(true);
    } else {
      expect(made.status).toBe(422);
      expect(stopped.status).toBe(200);
      expect(rows).toHaveLength(0);
      expect((await dbAccount(created.id)).is_active).toBe(false);
    }
  });

  it.each([
    ['empty', {}],
    ['a string', { isActive: 'false' }],
    ['a number', { isActive: 0 }],
    ['null', { isActive: null }]
  ])('refuses isActive %s with 422 MAKER_ACCOUNT_INVALID', async (_label, body) => {
    const created = await createMaker();
    const refused = await patch('admin', activationUrl(created.id), body);
    expect([refused.status, refused.body.code, refused.body.field]).toEqual([422, 'MAKER_ACCOUNT_INVALID', 'isActive']);
    expect((await dbAccount(created.id)).is_active).toBe(true);
  });

  it('only the representative: 401 without a session, 403 CEO_ONLY for staff, viewer and auditor (nothing written)', async () => {
    const created = await createMaker();
    expect((await patch(null, activationUrl(created.id), { isActive: false })).status).toBe(401);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await patch(role, activationUrl(created.id), { isActive: false });
      expect([refused.status, refused.body.code], role).toEqual([403, 'CEO_ONLY']);
    }
    expect((await dbAccount(created.id)).is_active).toBe(true);
    expect(await auditRows(created.id, 'MAKER_ACCOUNT_ACTIVATION_UPDATED')).toHaveLength(0);
  });

  it('a bad id is 400; a customer, セブン化学, an unknown id and a soft-deleted maker are 404', async () => {
    expect((await patch('admin', activationUrl('not-a-uuid'), { isActive: false })).status).toBe(400);
    const deleted = await createMaker();
    await pool.query('update accounts set deleted_at = now() where id = $1', [deleted.id]);
    for (const id of [ids.customer, ids.seven, uuidv7(), deleted.id]) {
      const refused = await patch('admin', activationUrl(id), { isActive: false });
      expect([refused.status, refused.body.code], id).toEqual([404, 'MAKER_ACCOUNT_NOT_FOUND']);
    }
    expect((await dbAccount(ids.customer)).is_active).toBe(true);
    expect((await dbAccount(ids.seven)).is_active).toBe(true);
  });

  it('the customer routes do not touch a maker (the existing customer lifecycle is unchanged)', async () => {
    const created = await createMaker();
    expect((await patch('admin', `/api/partner-accounts/${created.id}/activation`, { isActive: false })).status).toBe(404);
    expect((await patch('admin', `/api/partner-accounts/${created.id}/identity`, { name: 'x', externalCode: null })).status).toBe(404);
    expect((await dbAccount(created.id)).is_active).toBe(true);
  });
});
