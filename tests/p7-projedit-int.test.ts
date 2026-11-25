/**
 * p7/projedit: representative-only project rename and archive/resume.
 * Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { accounts, auditEvents, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { canPerform } from '@kanei/core';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) throw new Error('project edit tests require kanei_crm_mvp_test');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(), staff: uuidv7(), staffOther: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7(), projectOther: uuidv7()
};
const tokens = { admin: '', staff: '', staffOther: '', viewer: '', auditor: '' };
type Role = keyof typeof tokens;
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(role: Role | null, method: string, url: string, body?: unknown) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {}),
      ...(method === 'GET' ? {} : { 'Idempotency-Key': `projedit-${tag()}` })
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const get = (role: Role | null, url: string) => send(role, 'GET', url);
const patch = (role: Role | null, url: string, body: unknown) => send(role, 'PATCH', url, body);
const post = (role: Role | null, url: string, body: unknown) => send(role, 'POST', url, body);
const codes = async (role: Role, url = '/api/projects') => {
  const answer = await get(role, url);
  expect(answer.status, answer.text).toBe(200);
  return (answer.body.projects as Array<{ code: string }>).map((project) => project.code);
};
const projectState = async () => (await pool.query('select name, status::text as status from projects where id = $1', [ids.project])).rows[0];
async function auditActions(entityId: string, action: string) {
  const { rows } = await pool.query(
    `select before_state, after_state, project_id, actor_user_id
       from audit_events where entity_id = $1 and action = $2 order by occurred_at, id`,
    [entityId, action]
  );
  return rows as Array<{ before_state: any; after_state: any; project_id: string; actor_user_id: string }>;
}

beforeAll(async () => {
  app = createApp({ db, dbPool: pool });
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade
  `);
  await db.insert(users).values([
    { id: ids.admin, username: 'admin_projedit', passwordHash: 'not-a-login-hash', displayName: '合成代表者案件変更', role: 'admin' },
    { id: ids.staff, username: 'staff_projedit', passwordHash: 'not-a-login-hash', displayName: '合成担当者案件変更', role: 'staff' },
    { id: ids.staffOther, username: 'staff_other_projedit', passwordHash: 'not-a-login-hash', displayName: '合成担当者案件変更別', role: 'staff' },
    { id: ids.viewer, username: 'viewer_projedit', passwordHash: 'not-a-login-hash', displayName: '合成閲覧者案件変更', role: 'viewer' },
    { id: ids.auditor, username: 'auditor_projedit', passwordHash: 'not-a-login-hash', displayName: '合成監査案件変更', role: 'auditor' }
  ] as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成案件変更顧客', role: 'end_customer', externalCode: 'PROJEDIT-CUST' },
    { id: ids.seven, name: '合成案件変更セブン', role: 'seven', externalCode: 'PROJEDIT-SEVEN' },
    { id: ids.maker, name: '合成案件変更メーカー', role: 'maker', externalCode: 'PROJEDIT-MAKER' }
  ] as any);
  const now = new Date();
  for (const [projectId, code] of [[ids.project, 'PROJEDIT-A'], [ids.projectOther, 'PROJEDIT-B']] as const) {
    await db.insert(projects).values({
      id: projectId, code, name: `合成案件 ${code}`, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI',
      status: 'DRAFT', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker,
      createdByUserId: ids.admin, createdAt: now, updatedAt: now
    });
  }
  await db.insert(projectAssignments).values([
    { id: uuidv7(), userId: ids.staff, projectId: ids.project },
    { id: uuidv7(), userId: ids.viewer, projectId: ids.project },
    { id: uuidv7(), userId: ids.auditor, projectId: ids.project }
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

describe('authorization core', () => {
  it('project:update is representative-only for every role matrix', () => {
    for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
      const decision = canPerform({ id: 'x', role, isActive: true, assignedProjectIds: [ids.project] }, 'project:update', 'F1', ids.project);
      expect(decision.allowed, role).toBe(role === 'admin');
    }
  });
});

describe('rename', () => {
  it('admin trims the shared name rule, keeps the code, and records before → after in one audit row', async () => {
    const answer = await patch('admin', `/api/projects/${ids.project}`, { name: `  案件名変更 ${tag()}  ` });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body).toMatchObject({ id: ids.project, code: 'PROJEDIT-A', changed: true });
    expect(await projectState()).toMatchObject({ name: answer.body.name, status: 'DRAFT' });
    const rows = await auditActions(ids.project, 'PROJECT_RENAMED');
    expect(rows).toHaveLength(1);
    expect(rows[0]!.before_state.name).toBe('合成案件 PROJEDIT-A');
    expect(rows[0]!.after_state.name).toBe(answer.body.name);
    expect(rows[0]!.before_state.code).toBe('PROJEDIT-A');
    expect(rows[0]!.after_state.code).toBe('PROJEDIT-A');
    expect(rows[0]!.project_id).toBe(ids.project);
    expect(rows[0]!.actor_user_id).toBe(ids.admin);
  });

  it('the same name is idempotent and appends no audit row', async () => {
    const state = await projectState();
    const answer = await patch('admin', `/api/projects/${ids.project}`, { name: state!.name });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ changed: false, name: state!.name });
    expect(await auditActions(ids.project, 'PROJECT_RENAMED')).toHaveLength(1);
  });

  it.each([
    ['missing name', {}],
    ['blank name', { name: '   ' }],
    ['over 200 code points', { name: 'あ'.repeat(201) }]
  ])('%s is refused by the shared definition', async (_label, body) => {
    const before = await projectState();
    const answer = await patch('admin', `/api/projects/${ids.project}`, body);
    expect(answer.status).toBe(422);
    expect(await projectState()).toEqual(before);
    expect(await auditActions(ids.project, 'PROJECT_RENAMED')).toHaveLength(1);
  });

  it('code or route fields are immutable even with a valid name', async () => {
    for (const extra of [{ code: 'PROJEDIT-Z' }, { route: 'F2' }, { businessUnit: 'F2' }]) {
      const answer = await patch('admin', `/api/projects/${ids.project}`, { name: '別名', ...extra });
      expect(answer.status).toBe(422);
      expect(answer.body.code).toBe('ROUTE_IMMUTABLE');
    }
    expect((await projectState())!.name).not.toBe('別名');
  });

  it('two simultaneous renames are row-locked into one applied order and a gapless audit chain', async () => {
    const first = `同時名前A-${tag()}`;
    const second = `同時名前B-${tag()}`;
    const answers = await Promise.all([
      patch('admin', `/api/projects/${ids.project}`, { name: first }),
      patch('admin', `/api/projects/${ids.project}`, { name: second })
    ]);
    expect(answers.map((answer) => answer.status)).toEqual([200, 200]);
    expect(answers.map((answer) => answer.body.changed)).toEqual([true, true]);
    const rows = await auditActions(ids.project, 'PROJECT_RENAMED');
    expect(rows).toHaveLength(3);
    expect([rows[1]!.before_state.name, rows[1]!.after_state.name, rows[2]!.before_state.name, rows[2]!.after_state.name])
      .toEqual(expect.arrayContaining([first, second]));
    expect(rows[2]!.before_state.name).toBe(rows[1]!.after_state.name);
    expect((await projectState())!.name).toBe(rows.at(-1)!.after_state.name);
  });
});

describe('activation', () => {
  it('admin stops and resumes; repeated requests to the same state are idempotent', async () => {
    const stop = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(stop.status, stop.text).toBe(200);
    expect(stop.body).toMatchObject({ code: 'PROJEDIT-A', status: 'ARCHIVED', changed: true });
    const repeat = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(repeat.status).toBe(200);
    expect(repeat.body).toMatchObject({ status: 'ARCHIVED', changed: false });

    const resume = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    expect(resume.status, resume.text).toBe(200);
    expect(resume.body).toMatchObject({ status: 'DRAFT', changed: true });
    const resumeRepeat = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    expect(resumeRepeat.status).toBe(200);
    expect(resumeRepeat.body).toMatchObject({ status: 'DRAFT', changed: false });

    const archived = await auditActions(ids.project, 'PROJECT_ARCHIVED');
    const resumed = await auditActions(ids.project, 'PROJECT_RESUMED');
    expect(archived).toHaveLength(1);
    expect(resumed).toHaveLength(1);
    expect(archived[0]!.before_state.status).toBe('DRAFT');
    expect(archived[0]!.after_state.status).toBe('ARCHIVED');
    expect(resumed[0]!.before_state.status).toBe('ARCHIVED');
    expect(resumed[0]!.after_state.status).toBe('DRAFT');
  });

  it('invalid isActive is refused without a state or audit change', async () => {
    const before = await projectState();
    const audits = await auditActions(ids.project, 'PROJECT_ARCHIVED');
    for (const value of [null, 'false', 0, undefined]) {
      const answer = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: value });
      expect(answer.status).toBe(422);
    }
    expect(await projectState()).toEqual(before);
    expect(await auditActions(ids.project, 'PROJECT_ARCHIVED')).toHaveLength(audits.length);
  });

  it('simultaneous stop and resume remain in the allowed states and keep the audit chain exact', async () => {
    const [stopped, resumed] = await Promise.all([
      patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false }),
      patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true })
    ]);
    expect([stopped.status, resumed.status]).toEqual([200, 200]);
    const state = await projectState();
    expect(['DRAFT', 'ARCHIVED']).toContain(state!.status);
    const archived = await auditActions(ids.project, 'PROJECT_ARCHIVED');
    const resumedRows = await auditActions(ids.project, 'PROJECT_RESUMED');
    expect(state!.status === 'ARCHIVED' ? archived.length : resumedRows.length).toBeGreaterThan(0);
    if (state!.status === 'ARCHIVED') {
      expect(resumedRows.at(-1)?.after_state.status).toBe('DRAFT');
      expect(archived.at(-1)!.before_state.status).toBe('DRAFT');
      expect(archived.at(-1)!.after_state.status).toBe('ARCHIVED');
    } else {
      expect(resumedRows.at(-1)!.before_state.status).toBe('ARCHIVED');
      expect(resumedRows.at(-1)!.after_state.status).toBe('DRAFT');
    }
  });
});

describe('roles', () => {
  it.each([
    [null, 401, null],
    ['staff', 403, 'CEO_ONLY'],
    ['viewer', 403, 'READ_ONLY_ROLE'],
    ['auditor', 403, 'READ_ONLY_ROLE']
  ] as const)('%s cannot rename or activate: 401/403 order and code', async (role, status, code) => {
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true })).status).toBe(200);
    const answers = [
      await patch(role, `/api/projects/${ids.project}`, { name: '不許可名' }),
      await patch(role, `/api/projects/${ids.project}/activation`, { isActive: false })
    ];
    for (const answer of answers) {
      expect(answer.status, answer.text).toBe(status);
      if (code) expect(answer.body.code).toBe(code);
    }
    expect((await projectState())!.status).not.toBe('ARCHIVED');
  });

  it('unassigned staff also receives CEO_ONLY; an unknown project is 404 only for admin', async () => {
    const assignedAttempt = await patch('staffOther', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(assignedAttempt.status).toBe(403);
    expect(assignedAttempt.body.code).toBe('CEO_ONLY');
    const missing = await patch('admin', `/api/projects/${uuidv7()}/activation`, { isActive: false });
    expect(missing.status).toBe(404);
  });
});

describe('visibility', () => {
  it('default lists hide ARCHIVED; only admin may include it; assigned readers can still open it by id', async () => {
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(await codes('admin')).toContain('PROJEDIT-B');
    expect(await codes('admin')).not.toContain('PROJEDIT-A');
    expect(await codes('admin', '/api/projects?includeArchived=true')).toContain('PROJEDIT-A');
    expect(await codes('staff')).toEqual([]);
    expect((await get('staff', '/api/projects?includeArchived=true')).status).toBe(403);
    expect((await get('staff', '/api/projects?includeArchived=true')).body.code).toBe('CEO_ONLY');

    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const answer = await get(role, `/api/projects/${ids.project}`);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.body).toMatchObject({ code: 'PROJEDIT-A', status: 'ARCHIVED' });
      expect(answer.headers.get('cache-control')).toBe('private, no-store');
    }
    expect((await get('staffOther', `/api/projects/${ids.project}`)).status).toBe(403);
    // The named route resolver lets the old /p/{code} address render for readers,
    // while the chooser list stays clean.
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const byCode = await get(role, '/api/projects/by-code/PROJEDIT-A');
      expect(byCode.status, role).toBe(200);
      expect(byCode.body).toMatchObject({ code: 'PROJEDIT-A', status: 'ARCHIVED' });
    }
    expect((await get('staffOther', '/api/projects/by-code/PROJEDIT-A')).status).toBe(403);
    expect((await get('admin', '/api/projects/by-code/PROJEDIT-MISSING')).status).toBe(404);
    expect((await get('admin', '/api/projects/by-code/bad code')).status).toBe(400);
    expect((await codes('admin', '/api/projects?includeArchived=true')).filter((code) => code === 'PROJEDIT-A')).toHaveLength(1);
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    expect(await codes('staff')).toContain('PROJEDIT-A');
  });
});

describe('archived write gate', () => {
  it('the common project resolver locks and refuses a new purchase order; stop and order creation are serialized', async () => {
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    const order = await post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `ARCHIVED-${tag()}` });
    expect(order.status).toBe(409);
    expect(order.body.code).toBe('PROJECT_ARCHIVED');
    const orders = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
    expect(orders.rows[0].n).toBe(0);

    // Project lifecycle owns the project lock; a concurrent write is either first
    // (creation succeeds before stop) or blocked (stop wins and returns 409).
    const [created, stopped] = await Promise.all([
      post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `RACE-${tag()}` }),
      patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false })
    ]);
    expect([created.status, stopped.status]).not.toEqual([201, 200]);
    if (created.status === 201) {
      expect(stopped.status).toBe(200);
      expect(await projectState()).toMatchObject({ status: 'ARCHIVED' });
    } else {
      expect(created.status).toBe(409);
      expect(created.body.code).toBe('PROJECT_ARCHIVED');
      expect(await projectState()).toMatchObject({ status: 'ARCHIVED' });
    }
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
  });
});
