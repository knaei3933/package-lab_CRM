/**
 * p8/small Q7 (owner decision 2026-12-06, DECISIONS.md Q7 (a), G11 / rehearsal F9): the project's first 発注
 * (film supply order, either creation route) makes the project 「有効」 (DRAFT → ACTIVE) in the same
 * transaction, with one PROJECT_ACTIVATED audit row. A project that already had an order before (an old
 * project) is not touched; a resume returns to the status the project had when it was stopped.
 * Real database (tests/setup.ts guard); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, createDatabase, filmSupplyOrders, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p8-small project activation tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const ids = { admin: uuidv7(), staff: uuidv7(), auditor: uuidv7(), customer: uuidv7(), seven: uuidv7(), maker: uuidv7() };
const tokens = { admin: '', staff: '', auditor: '' };
type Role = keyof typeof tokens;
type Status = 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(role: Role, method: string, url: string, body?: unknown) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE}=${tokens[role]}`,
      ...(method === 'GET' ? {} : { 'Idempotency-Key': `pa-${tag()}-key` })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}
const post = (role: Role, url: string, body: unknown) => send(role, 'POST', url, body);

async function newProject(status: Status = 'DRAFT') {
  const id = uuidv7();
  const now = new Date();
  await db.insert(projects).values({
    id, code: `PA-${tag()}`, name: `合成PA案件${tag()}`, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status,
    endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin, createdAt: now, updatedAt: now
  } as any);
  await db.insert(projectAssignments).values([
    { id: uuidv7(), userId: ids.staff, projectId: id },
    { id: uuidv7(), userId: ids.auditor, projectId: id }
  ]);
  return id;
}
const projectStatus = async (id: string) => (await pool.query('select status::text as status, updated_at from projects where id = $1', [id])).rows[0] as { status: Status; updated_at: Date };
async function projectAudit(projectId: string, action?: string) {
  const { rows } = await pool.query(
    'select id, action, before_state, after_state, request_metadata, actor_user_id, occurred_at, entity_type, entity_id from audit_events where project_id = $1 order by occurred_at, id',
    [projectId]
  );
  return (rows as Array<Record<string, any>>).filter((row) => action === undefined || row.action === action);
}
const filmOrder = (projectId: string, role: Role = 'staff') =>
  post(role, `/api/projects/${projectId}/film-supply-orders`, { code: `FSO-PA-${tag()}`, paymentTerms: 'prepaid' });

function fullChecklist() {
  return {
    issuerNameRecorded: true, issuerName: '合成セブン化学PA',
    documentNumberRecorded: true, documentNumber: 'PO-PA-0001',
    issueDateRecorded: true, issueDate: '2026-11-11',
    sendingChannelRecorded: true, sendingChannel: '専用ポータル',
    pastTransactionCompared: true, pastTransactionNote: '過去の発注書と一致',
    quoteCompared: true, quoteMatchesPo: true, quoteComparisonNote: '見積と一致',
    tamperHints: '', uncertain: false, confirmationReplyRecorded: false, confirmationReplyNote: '',
    verificationNote: '合成チェックリストPA'
  };
}
async function verifiedSevenPo(projectId: string) {
  const created = await post('staff', `/api/projects/${projectId}/seven-purchase-orders`, {
    poNumber: `SEVEN-PA-${tag()}`, officialRegisteredAt: '2026-11-01T09:00:00.000Z'
  });
  expect(created.status, created.text).toBe(201);
  const checked = await post('staff', `/api/seven-purchase-orders/${created.body.id}/verification-checklist`, fullChecklist());
  expect(checked.status, checked.text).toBe(200);
  return created.body.id as string;
}

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p8-small-activation-'));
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
  await db.insert(users).values((['admin', 'staff', 'auditor'] as const).map((name) => ({
    id: ids[name], username: `${name}_pa`, passwordHash: 'not-a-login-hash', displayName: `合成${name}PA`, role: name
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成PA顧客', role: 'end_customer', externalCode: 'PA-CUST' },
    { id: ids.seven, name: '合成PAセブン', role: 'seven', externalCode: 'PA-SEVEN' },
    { id: ids.maker, name: '合成PAメーカー', role: 'maker', externalCode: 'PA-MAKER' }
  ] as any);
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

describe('the first order makes the project 「有効」 (DRAFT → ACTIVE)', () => {
  it('POST /api/projects/:id/film-supply-orders: answers projectActivated, the project is ACTIVE, one PROJECT_ACTIVATED row right after the creation row', async () => {
    const projectId = await newProject();
    const created = await filmOrder(projectId);
    expect(created.status, created.text).toBe(201);
    expect(created.body.projectActivated).toBe(true);
    expect((await projectStatus(projectId)).status).toBe('ACTIVE');
    const rows = await projectAudit(projectId);
    const activated = rows.filter((row) => row.action === 'PROJECT_ACTIVATED');
    expect(activated).toHaveLength(1);
    expect(activated[0]).toMatchObject({
      entity_type: 'project', entity_id: projectId, actor_user_id: ids.staff,
      before_state: { id: projectId, status: 'DRAFT' },
      after_state: { id: projectId, status: 'ACTIVE' },
      request_metadata: { operation: 'film_order:create', automatic: true, rule: 'first_film_supply_order', filmSupplyOrderId: created.body.id }
    });
    // Same time as the creation and ordered after it in every (occurred_at, id) read.
    const createdIndex = rows.findIndex((row) => row.action === 'FILM_SUPPLY_ORDER_CREATED');
    const activatedIndex = rows.findIndex((row) => row.action === 'PROJECT_ACTIVATED');
    expect(activatedIndex).toBe(createdIndex + 1);
    expect(rows[activatedIndex]!.occurred_at).toEqual(rows[createdIndex]!.occurred_at);
  });

  it('the second order changes nothing: projectActivated false, still ACTIVE, no second row, updated_at kept', async () => {
    const projectId = await newProject();
    expect((await filmOrder(projectId)).body.projectActivated).toBe(true);
    const before = await projectStatus(projectId);
    const second = await filmOrder(projectId);
    expect(second.status, second.text).toBe(201);
    expect(second.body.projectActivated).toBe(false);
    const after = await projectStatus(projectId);
    expect(after.status).toBe('ACTIVE');
    expect(after.updated_at).toEqual(before.updated_at);
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(1);
  });

  it('the seven-PO route (POST /api/seven-purchase-orders/:id/supply-orders) does the same', async () => {
    const projectId = await newProject();
    const sevenPoId = await verifiedSevenPo(projectId);
    expect((await projectStatus(projectId)).status).toBe('DRAFT');
    const created = await post('staff', `/api/seven-purchase-orders/${sevenPoId}/supply-orders`, { code: `FSO-PA-${tag()}`, paymentTerms: 'prepaid' });
    expect(created.status, created.text).toBe(201);
    expect(created.body.projectActivated).toBe(true);
    expect((await projectStatus(projectId)).status).toBe('ACTIVE');
    const [row] = await projectAudit(projectId, 'PROJECT_ACTIVATED');
    expect(row!.request_metadata).toMatchObject({ operation: 'supply_order:create', filmSupplyOrderId: created.body.id });
  });

  it('two first orders at the same time: both 201, exactly one activation', async () => {
    const projectId = await newProject();
    const answers = await Promise.all([filmOrder(projectId), filmOrder(projectId), filmOrder(projectId)]);
    expect(answers.map((answer) => answer.status)).toEqual([201, 201, 201]);
    expect(answers.filter((answer) => answer.body.projectActivated === true)).toHaveLength(1);
    expect((await projectStatus(projectId)).status).toBe('ACTIVE');
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(1);
  });
});

describe('what it does not touch', () => {
  it('an old project (DRAFT, with an order from before the rule) stays DRAFT when it gets another order', async () => {
    const projectId = await newProject();
    await db.insert(filmSupplyOrders).values({
      id: uuidv7(), projectId, code: `FSO-PA-OLD-${tag()}`, status: 'DRAFT', paymentTerms: 'prepaid', createdByUserId: ids.admin
    } as any);
    const created = await filmOrder(projectId);
    expect(created.status, created.text).toBe(201);
    expect(created.body.projectActivated).toBe(false);
    expect((await projectStatus(projectId)).status).toBe('DRAFT');
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(0);
  });

  it('a project that is already ACTIVE (set on the production day, no order yet) gets no second activation row', async () => {
    const projectId = await newProject('ACTIVE');
    const before = await projectStatus(projectId);
    const created = await filmOrder(projectId);
    expect(created.status, created.text).toBe(201);
    expect(created.body.projectActivated).toBe(false);
    expect(await projectStatus(projectId)).toEqual(before);
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(0);
  });

  it('a soft-deleted earlier order still counts (first means the first ever)', async () => {
    const projectId = await newProject();
    await db.insert(filmSupplyOrders).values({
      id: uuidv7(), projectId, code: `FSO-PA-DEL-${tag()}`, status: 'DRAFT', paymentTerms: 'prepaid', createdByUserId: ids.admin, deletedAt: new Date()
    } as any);
    expect((await filmOrder(projectId)).body.projectActivated).toBe(false);
    expect((await projectStatus(projectId)).status).toBe('DRAFT');
  });

  it('an ARCHIVED project refuses the order (409 PROJECT_ARCHIVED) and stays ARCHIVED, no activation row', async () => {
    const projectId = await newProject('ARCHIVED');
    const refused = await filmOrder(projectId);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe('PROJECT_ARCHIVED');
    expect((await projectStatus(projectId)).status).toBe('ARCHIVED');
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(0);
  });

  it('a refused order (bad payment terms, duplicate code) changes nothing', async () => {
    const projectId = await newProject();
    expect((await post('staff', `/api/projects/${projectId}/film-supply-orders`, { code: `FSO-PA-${tag()}` })).status).toBe(422);
    const other = await newProject();
    const code = `FSO-PA-DUP-${tag()}`;
    expect((await post('staff', `/api/projects/${other}/film-supply-orders`, { code, paymentTerms: 'prepaid' })).status).toBe(201);
    const duplicate = await post('staff', `/api/projects/${projectId}/film-supply-orders`, { code, paymentTerms: 'prepaid' });
    expect(duplicate.status, duplicate.text).toBe(409);
    expect((await projectStatus(projectId)).status).toBe('DRAFT');
    expect(await projectAudit(projectId, 'PROJECT_ACTIVATED')).toHaveLength(0);
  });

  it('a filling order is not a 発注 of this rule: the project stays DRAFT', async () => {
    const projectId = await newProject();
    const filling = await post('admin', `/api/projects/${projectId}/filling-orders`, { code: `FIL-PA-${tag()}` });
    expect(filling.status, filling.text).toBe(201);
    expect((await projectStatus(projectId)).status).toBe('DRAFT');
  });
});

describe('stop and resume keep the activation', () => {
  const activation = (projectId: string, isActive: boolean) => send('admin', 'PATCH', `/api/projects/${projectId}/activation`, { isActive });

  it('an ACTIVE project that is stopped resumes as ACTIVE; the audit rows say so', async () => {
    const projectId = await newProject();
    await filmOrder(projectId);
    expect((await activation(projectId, false)).body.status).toBe('ARCHIVED');
    const resumed = await activation(projectId, true);
    expect(resumed.status, resumed.text).toBe(200);
    expect(resumed.body.status).toBe('ACTIVE');
    expect((await projectStatus(projectId)).status).toBe('ACTIVE');
    const [archived] = await projectAudit(projectId, 'PROJECT_ARCHIVED');
    const [back] = await projectAudit(projectId, 'PROJECT_RESUMED');
    expect(archived!.before_state.status).toBe('ACTIVE');
    expect(back).toMatchObject({ before_state: { status: 'ARCHIVED' }, after_state: { status: 'ACTIVE' } });
  });

  it('a DRAFT project (no order) that is stopped resumes as DRAFT, as before', async () => {
    const projectId = await newProject();
    await activation(projectId, false);
    expect((await activation(projectId, true)).body.status).toBe('DRAFT');
  });

  it('the latest stop decides: ACTIVE → stop → resume → (old row stopped as DRAFT is older) → stop → resume is ACTIVE', async () => {
    const projectId = await newProject();
    await filmOrder(projectId);
    await activation(projectId, false);
    await activation(projectId, true);
    await activation(projectId, false);
    expect((await activation(projectId, true)).body.status).toBe('ACTIVE');
    expect(await projectAudit(projectId, 'PROJECT_ARCHIVED')).toHaveLength(2);
  });

  it('an ARCHIVED project with no PROJECT_ARCHIVED row (stopped by hand) resumes as DRAFT', async () => {
    const projectId = await newProject('ARCHIVED');
    expect((await activation(projectId, true)).body.status).toBe('DRAFT');
  });
});

describe('who sees it', () => {
  it('the representative, assigned staff and the auditor read PROJECT_ACTIVATED in the project history (status only for the auditor)', async () => {
    const projectId = await newProject();
    await filmOrder(projectId);
    for (const role of ['admin', 'staff', 'auditor'] as const) {
      const answer = await send(role, 'GET', `/api/projects/${projectId}/audit-history?limit=500`);
      expect(answer.status, role).toBe(200);
      const event = answer.body.events.find((entry: any) => entry.action === 'PROJECT_ACTIVATED');
      expect(event, role).toBeTruthy();
      expect(event.afterState?.status, role).toBe('ACTIVE');
    }
  });
});
