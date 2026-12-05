/**
 * p7/projedit: representative-only project rename and archive/resume.
 * Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { eq, sql } from 'drizzle-orm';
import { accounts, auditEvents, createDatabase, artworkApprovalEvents, artworkRevisions, documents, documentVersions, filmDeliveries, filmSupplyOrderLines, filmSupplyOrders, fillingDeliveries, fillingOrderLines, fillingOrders, makerPoEvents, makerPurchaseOrders, preOrderReferences, sevenPurchaseOrders, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { canPerform } from '@kanei/core';
import { createApp } from '../apps/api/src/app.js';
import { projectAdvisoryKey } from '../apps/api/src/project-context.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('project edit tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(), staff: uuidv7(), staffOther: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7(), projectOther: uuidv7(), projectDeleted: uuidv7()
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
const del = (role: Role | null, url: string, body: unknown = {}) => send(role, 'DELETE', url, body);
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
  for (const [projectId, code] of [[ids.project, 'PROJEDIT-A'], [ids.projectOther, 'PROJEDIT-B'], [ids.projectDeleted, 'PROJEDIT-DELETED']] as const) {
    await db.insert(projects).values({
      id: projectId, code, name: `合成案件 ${code}`, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI',
      status: 'DRAFT', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker,
      createdByUserId: ids.admin, createdAt: now, updatedAt: now
    });
  }
  await db.update(projects).set({ deletedAt: new Date() }).where(eq(projects.id, ids.projectDeleted));
  await db.insert(projectAssignments).values([
    { id: uuidv7(), userId: ids.staff, projectId: ids.project },
    { id: uuidv7(), userId: ids.viewer, projectId: ids.project },
    { id: uuidv7(), userId: ids.auditor, projectId: ids.project },
    { id: uuidv7(), userId: ids.admin, projectId: ids.project },
    ...(['staff', 'viewer', 'auditor'] as const).map((role) => ({
      id: uuidv7(), userId: ids[role], projectId: ids.projectDeleted
    }))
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

afterAll(async () => { await Promise.race([pool.end(), new Promise((resolve) => setTimeout(resolve, 5000))]); });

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

describe('by-code visibility and by-id parity', () => {
  const projectCode = '/api/projects/by-code/';
  type RoleName = 'admin' | 'staff' | 'staffOther' | 'viewer' | 'auditor';
  it.each([
    ['admin', 'PROJEDIT-A', 200],
    ['admin', 'PROJEDIT-DELETED', 404],
    ['admin', 'PROJEDIT-MISSING', 404],
    ['staff', 'PROJEDIT-A', 200],
    ['staff', 'PROJEDIT-DELETED', 404],
    ['staff', 'PROJEDIT-MISSING', 403],
    ['staffOther', 'PROJEDIT-A', 403],
    ['staffOther', 'PROJEDIT-DELETED', 403],
    ['staffOther', 'PROJEDIT-MISSING', 403],
    ['viewer', 'PROJEDIT-A', 200],
    ['viewer', 'PROJEDIT-DELETED', 404],
    ['viewer', 'PROJEDIT-MISSING', 403],
    ['auditor', 'PROJEDIT-A', 200],
    ['auditor', 'PROJEDIT-DELETED', 404],
    ['auditor', 'PROJEDIT-MISSING', 403]
  ] as const)('%s %s -> %i, with the same no-state answer as by-id', async (role, suffix, expected) => {
    const answer = await get(role as RoleName, projectCode + suffix);
    expect(answer.status, answer.text).toBe(expected);
    if (expected === 200) expect(answer.headers.get('cache-control')).toBe('private, no-store');
    if (expected !== 200) expect([403, 404]).toContain(answer.status);
  });

  it('malformed and slash-bearing code names are path/input refusals, not existence probes', async () => {
    expect((await get('admin', '/api/projects/by-code/bad code')).status).toBe(400);
    expect((await get('admin', '/api/projects/by-code/%2F')).status).toBe(400);
    expect((await get('admin', '/api/projects/by-code/案件_ok')).status).toBe(404);
  });

  it('default lists hide ARCHIVED and only admin may include it; assigned readers keep by-id reads', async () => {
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(await codes('admin')).toContain('PROJEDIT-B');
    expect(await codes('admin')).not.toContain('PROJEDIT-A');
    expect(await codes('admin', '/api/projects?includeArchived=true')).toContain('PROJEDIT-A');
    expect(await codes('staff')).toEqual([]);
    const staffInclude = await get('staff', '/api/projects?includeArchived=true');
    expect(staffInclude.status).toBe(403);
    expect(staffInclude.body.code).toBe('CEO_ONLY');
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const answer = await get(role, `/api/projects/${ids.project}`);
      expect(answer.status, answer.text).toBe(200);
      expect(answer.body).toMatchObject({ code: 'PROJEDIT-A', status: 'ARCHIVED' });
    }
    expect((await get('staffOther', `/api/projects/${ids.project}`)).status).toBe(403);
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    expect(await codes('staff')).toContain('PROJEDIT-A');
  });
});

describe('guard core with a held project advisory lock', () => {
  async function holdKey(key: string) {
    const client = await pool.connect();
    let released = false;
    await client.query('begin');
const holderKey = projectAdvisoryKey(key);
    await client.query('select pg_advisory_xact_lock($1)', [holderKey]);
    if (key === ids.project) await client.query("update projects set status = 'ARCHIVED' where id = $1", [key]);
    return {
      release: async (action: 'commit' | 'rollback') => {
        if (released) return;
        released = true;
        try { await client.query(action); } finally { client.release(); }
      }
    };
  }

  async function waitForUngrantedAdvisory(): Promise<void> {
    for (let limit = 0; limit < 200; limit += 1) {
      const { rows } = await pool.query(`
        select 1 from pg_locks
         where locktype = 'advisory' and granted = false
           and database = (select oid from pg_database where datname = current_database())
      `);
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error('guarded transaction did not expose an ungranted advisory lock');
  }

  it.each([
    ['M3/M4: seven-po-like transaction', 'seven_purchase_orders'],
    ['M3/M4: child-id film-delivery-like transaction', 'film_supply_orders']
  ] as const)('%s waits while the lock is held, then refuses after archive commits', async (_label, table) => {
    const { withProjectWriteGuard, runWithProjectWriteScope, ProjectArchivedError, projectAdvisoryKey } = await import('../apps/api/src/project-context.js');
    const source = { transaction: db.transaction.bind(db) };
    const guarded = withProjectWriteGuard(source as any);
    const holder = await holdKey(ids.project);
    try {
      const promise = runWithProjectWriteScope({ projectId: ids.project, allowArchived: false }, () => guarded.transaction(async (tx: any) => {
        const before = await tx.execute(sql`select status::text as status, ${projectAdvisoryKey(ids.project)} as key from projects where id = ${ids.project}`);
        return { status: before.rows[0]?.status, key: before.rows[0]?.key };
      }));
      await waitForUngrantedAdvisory();
      await holder.release('commit');
      await promise.then(
        (value) => { throw new Error(`resolved instead of archived: ${JSON.stringify(value)}`); },
        (error) => {
          expect(error).toBeInstanceOf(ProjectArchivedError);
        }
      );
      const count = await pool.query(`select count(*)::int as n from ${table} where project_id = $1`, [ids.project]);
      expect(count.rows[0].n).toBe(0);
    } finally {
      await holder.release('commit');
    }
  });

  it('M6: allowArchived=true still takes the lock and reaches the guarded callback after archive commits', async () => {
    const { withProjectWriteGuard, runWithProjectWriteScope, projectAdvisoryKey } = await import('../apps/api/src/project-context.js');
    const source = { transaction: db.transaction.bind(db) };
    const guarded = withProjectWriteGuard(source as any);
    const holder = await holdKey(ids.project);
    let reached = false;
    try {
      const promise = runWithProjectWriteScope({ projectId: ids.project, allowArchived: true }, () => guarded.transaction(async () => {
        reached = true;
        return 'reached';
      }));
      await waitForUngrantedAdvisory();
      await holder.release('commit');
      await expect(promise).resolves.toBe('reached');
      expect(reached).toBe(true);
    } finally {
      await holder.release('commit');
    }
  });
});

describe('archived project direct-write gate', () => {
  it('seven-po creation under an archived project answers 409 PROJECT_ARCHIVED and stores nothing', async () => {
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false })).status).toBe(200);
    const before = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
    const answer = await post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `ARCHIVED-${tag()}` });
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    const after = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
    expect(after.rows[0].n).toBe(before.rows[0].n);
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
  });
});

describe('archived project write guard', () => {
  /** Hold the project's advisory lock on a separate client, before the route transaction starts. */
  async function holdProjectLock(): Promise<{ release: (action: 'commit' | 'rollback') => Promise<void>; client: any }> {
    const client = await pool.connect();
    let released = false;
    await client.query('begin');
    await client.query('select pg_advisory_xact_lock($1)', [projectAdvisoryKey(ids.project)]);
    return {
      client,
      release: async (action) => {
        if (released) return;
        released = true;
        try { await client.query(action); } finally { client.release(); }
      }
    };
  }

  /** Poll pg_locks for an ungranted advisory waiter; never rely on a fixed request delay. */
  async function waitForAdvisoryWaiter(holder?: { client: any }): Promise<void> {
    const deadline = Date.now() + 2_000;
    let lastRows: any[] = [];
    while (Date.now() < deadline) {
      const { rows } = await pool.query(`
        select locktype, database, granted, mode, pid, objid, classid
          from pg_locks
         where locktype = 'advisory'
           or granted = false
      `);
      lastRows = rows;
      if (rows.some((row: any) => row.locktype === 'advisory' && row.granted === false)) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`the route transaction did not wait for the project advisory lock: ${JSON.stringify(lastRows)}`);
  }

  async function expectArchivedAfterHolderCommit(
    promise: ReturnType<typeof post>,
    holder: Awaited<ReturnType<typeof holdProjectLock>>,
    table: string
  ): Promise<void> {
    await waitForAdvisoryWaiter();
    await pool.query("update projects set status = 'ARCHIVED' where id = $1", [ids.project]);
    await holder.release('commit');
    const [answer, count] = await Promise.all([
      promise,
      pool.query(`select count(*)::int as n from ${table} where project_id = $1`, [ids.project])
    ]);
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    if (table === 'seven_purchase_orders') expect(count.rows[0].n).toBe(0);
  }

  beforeEach(async () => {
    await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.project]);
    await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
  });

  it('a completed write wins the lock; the later stop archives after it', async () => {
    const path = `/api/projects/${ids.project}/seven-purchase-orders`;
    const created = await post('admin', path, { poNumber: 'LOCK-WRITE-FIRST' });
    expect(created.status).toBe(201);
    const stopped = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect(created.status).toBe(201);
    expect(stopped.status).toBe(200);
    expect((await projectState())?.status).toBe('ARCHIVED');
    expect(await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project])).toMatchObject({ rows: [{ n: 1 }] });
    await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
  });

  it('the production app transaction waits for a held project advisory lock, then refuses after archive commits', async () => {
    expect((await projectState())?.status).toBe('DRAFT');
    const holder = await holdProjectLock();
    const promise = post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `APP-LOCK-${tag()}` });
    try {
      await waitForAdvisoryWaiter(holder);
      await pool.query("update projects set status = 'ARCHIVED' where id = $1", [ids.project]);
      await holder.release('commit');
      const [answer, count] = await Promise.all([
        promise,
        pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project])
      ]);
      expect(answer.status).toBe(409);
      expect(answer.body).toMatchObject({ code: 'PROJECT_ARCHIVED' });
      expect(count.rows[0].n).toBe(0);
    } finally {
      await holder.release('commit');
      await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    }
  });

  it('a held lock that rolls back lets the production app write continue', async () => {
    await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.project]);
    await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
    const holder = await holdProjectLock();
    const promise = post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `APP-ROLLBACK-${tag()}` });
    try {
      await waitForAdvisoryWaiter(holder);
      await holder.release('rollback');
      const answer = await promise;
      expect(answer.status).toBe(201);
      const stored = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
      expect(stored.rows[0].n).toBe(1);
    } finally {
      await holder.release('rollback');
      await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
      await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.project]);
    }
  });

  it('film-delivery target resolution reaches PROJECT_ARCHIVED before its confirmation handler', async () => {
    const orderId = uuidv7();
    const lineId = uuidv7();
    const deliveryId = uuidv7();
    await db.insert(filmSupplyOrders).values({
      id: orderId, projectId: ids.project, code: `PROJEDIT-ORDER-${tag()}`, status: 'DRAFT',
      createdByUserId: ids.admin, createdAt: new Date(), updatedAt: new Date()
    } as any);
    await db.insert(filmSupplyOrderLines).values({
      id: lineId, filmSupplyOrderId: orderId, lineNumber: 1, description: 'resolver coverage',
      orderedQuantity: '1', unit: 'rolls', createdAt: new Date(), updatedAt: new Date()
    } as any);
    await db.insert(filmDeliveries).values({
      id: deliveryId, filmSupplyOrderId: orderId, filmSupplyOrderLineId: lineId,
      unit: 'rolls', deliveredQuantity: '1', deliverySequence: 1, deliveredAt: new Date()
    } as any);
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false })).status).toBe(200);
    const answer = await post('admin', `/api/film-deliveries/${deliveryId}/confirmation`, {});
    expect(answer.status).toBe(409);
    expect(answer.body).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
  });
});

describe('project lock wait budget', () => {
  it('a held project lock answers the existing busy contract, then a retry succeeds', async () => {
    await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.project]);
    await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
    const client = await pool.connect();
    let released = false;
    let releasePromise = Promise.resolve();
    const release = (action: 'commit' | 'rollback') => {
      if (released) return releasePromise;
      released = true;
      releasePromise = (async () => {
        try { await client.query(action); } finally { client.release(); }
      })();
      return releasePromise;
    };
    try {
      await client.query('begin');
      await client.query('select pg_advisory_xact_lock($1)', [projectAdvisoryKey(ids.project)]);
      let deadlineTimer: NodeJS.Timeout | undefined;
      let deadlineReject: ((reason?: unknown) => void) | undefined;
      const started = Date.now();
      const request = post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `LOCK-BUSY-${tag()}` });
      const deadline = new Promise<never>((_, reject) => {
        deadlineReject = reject;
        deadlineTimer = setTimeout(() => deadlineReject?.(new Error('project lock did not reach its busy contract')), 6_000);
      });
      try {
        // The holder stays acquired until the request itself resolves, so a slow
        // request start cannot turn the test into a race between PostgreSQL's
        // 1 second lock budget and the test's own release timer.
        const answer = await Promise.race([request, deadline]);
        const elapsed = Date.now() - started;
        expect(answer.status).toBe(429);
        expect(answer.headers.get('retry-after')).toBe('1');
        expect(answer.body).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
        // The holder never releases early, so a slow request start can only make
        // elapsed longer. These bounds pin PostgreSQL's own 1 second lock budget.
        expect(elapsed).toBeGreaterThanOrEqual(900);
        expect(elapsed).toBeLessThan(4_000);
      } finally {
        if (deadlineTimer) clearTimeout(deadlineTimer);
        deadline.catch(() => undefined);
        await release('rollback');
      }
      const retry = await post('admin', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: `LOCK-BUSY-RETRY-${tag()}` });
      expect(retry.status).toBe(201);
      const stored = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
      expect(stored.rows[0].n).toBe(1);
    } finally {
      await release('rollback');
      await pool.query('delete from seven_purchase_orders where project_id = $1', [ids.project]);
      await pool.query("update projects set status = 'DRAFT' where id = $1", [ids.project]);
    }
  }, 8_000);
});

describe('activation account and race rules', () => {
  it('the isActive refusal says what the field controls, not project-name input', async () => {
    const answer = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: 'false' });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe('PROJECT_UPDATE_INVALID');
    expect(answer.body.error).toContain('使用停止・再開');
  });

  it('resume refuses a stopped end-customer with the same 422 code as creation, then resumes after it restarts', async () => {
    // A project must be archived before its customer may be stopped. This customer
    // also backs PROJEDIT-B, so archive that project for the duration of this check.
    expect((await patch('admin', `/api/projects/${ids.projectOther}/activation`, { isActive: false })).status).toBe(200);
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false })).status).toBe(200);
    const stopCustomer = await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: false });
    expect(stopCustomer.status).toBe(200);
    const refusedResume = await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
    expect(refusedResume.status).toBe(422);
    expect(refusedResume.body).toMatchObject({ code: 'PROJECT_ACCOUNT_INVALID' });
    expect(await projectState()).toMatchObject({ status: 'ARCHIVED' });
    const ordersBefore = await pool.query('select count(*)::int as n from seven_purchase_orders where project_id = $1', [ids.project]);
    expect(ordersBefore.rows[0].n).toBe(0);
    expect((await patch('admin', `/api/partner-accounts/${ids.customer}/activation`, { isActive: true })).status).toBe(200);
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true })).status).toBe(200);
    expect((await patch('admin', `/api/projects/${ids.projectOther}/activation`, { isActive: true })).status).toBe(200);
    expect(await projectState()).toMatchObject({ status: 'DRAFT' });
  });

});

describe('archived resolver-family sweep', () => {
  it('every resolver family answers PROJECT_ARCHIVED before its handler', async () => {
    const now = new Date();
    const sevenPoId = uuidv7(); const preOrderId = uuidv7(); const orderId = uuidv7(); const lineId = uuidv7();
    const fillingOrderId = uuidv7(); const fillingLineId = uuidv7(); const fillingDeliveryId = uuidv7();
    const makerPoId = uuidv7(); const makerEventId = uuidv7(); const deliveryId = uuidv7();
    const designKey = `SWEEP-${tag()}`;
    const documentId = uuidv7(); const documentVersionId = uuidv7(); const approvalDocumentId = uuidv7(); const approvalVersionId = uuidv7(); const revisionId = uuidv7();
    const approvalEventId = uuidv7();
    await db.insert(sevenPurchaseOrders).values({ id: sevenPoId, projectId: ids.project, poNumber: `SWEEP-PO-${tag()}`, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(preOrderReferences).values({ id: preOrderId, projectId: ids.project, referenceCode: `SWEEP-PRE-${tag()}`, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(filmSupplyOrders).values({ id: orderId, projectId: ids.project, code: `SWEEP-FILM-${tag()}`, status: 'DRAFT', createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(filmSupplyOrderLines).values({ id: lineId, filmSupplyOrderId: orderId, lineNumber: 1, description: 'sweep', orderedQuantity: '1', unit: 'rolls', createdAt: now, updatedAt: now } as any);
    await db.insert(filmDeliveries).values({ id: deliveryId, filmSupplyOrderId: orderId, filmSupplyOrderLineId: lineId, unit: 'rolls', deliveredQuantity: '1', deliverySequence: 1, deliveredAt: now } as any);
    await db.insert(fillingOrders).values({ id: fillingOrderId, projectId: ids.project, code: `SWEEP-FILL-${tag()}`, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(fillingOrderLines).values({ id: fillingLineId, fillingOrderId, lineNumber: 1, description: 'sweep', orderedQuantity: '1', unit: 'pods', createdAt: now, updatedAt: now } as any);
    await db.insert(fillingDeliveries).values({ id: fillingDeliveryId, fillingOrderId, fillingOrderLineId: fillingLineId, unit: 'pods', deliveredQuantity: '1', deliverySequence: 1, deliveredAt: now } as any);
    await db.insert(documents).values({ id: documentId, projectId: ids.project, documentType: 'proof', issuerEntity: 'kanei', sevenPurchaseOrderId: sevenPoId, originalFilename: `SWEEP-DOC-${tag()}.txt`, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(documentVersions).values({ id: documentVersionId, documentId, versionNumber: 1, sha256: 'a'.repeat(64), byteSize: 1, storagePath: `sweep/${documentVersionId}`, originalFilename: `SWEEP-DOC-${tag()}.txt`, declaredMimeType: 'text/plain', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.admin, createdAt: now } as any);
    await db.insert(documents).values({ id: approvalDocumentId, projectId: ids.project, documentType: 'approval_evidence', issuerEntity: 'kanei', sevenPurchaseOrderId: sevenPoId, filmSupplyOrderId: orderId, designKey, originalFilename: `SWEEP-APPROVAL-${tag()}.txt`, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(documentVersions).values({ id: approvalVersionId, documentId: approvalDocumentId, versionNumber: 1, sha256: 'b'.repeat(64), byteSize: 1, storagePath: `sweep/${approvalVersionId}`, originalFilename: `SWEEP-APPROVAL-${tag()}.txt`, declaredMimeType: 'text/plain', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.admin, createdAt: now } as any);
    await db.insert(artworkRevisions).values({ id: revisionId, filmSupplyOrderId: orderId, designKey, revisionNo: 1, fileDocumentVersionId: documentVersionId, createdByUserId: ids.admin, createdAt: now } as any);
    await db.insert(artworkApprovalEvents).values({ id: approvalEventId, artworkRevisionId: revisionId, organization: 'customer', decision: 'APPROVE', approvedFileSha256: 'a'.repeat(64), eventTime: now, recordedAt: now, evidenceDocumentVersionId: approvalVersionId, evidenceSource: 'email', recordedByUserId: ids.admin } as any);
    await db.insert(makerPurchaseOrders).values({ id: makerPoId, filmSupplyOrderId: orderId, snapshot: { orderId }, snapshotSha256: 'a'.repeat(64), status: 'MAKER_PO_SENT_MANUALLY', ceoApprovedByUserId: ids.admin, ceoApprovedAt: now, createdByUserId: ids.admin, createdAt: now, updatedAt: now } as any);
    await db.insert(makerPoEvents).values({ id: makerEventId, makerPurchaseOrderId: makerPoId, eventType: 'SEND_EVIDENCE_REGISTERED', verificationStatus: 'VERIFIED', recordedByUserId: ids.admin, recordedAt: now } as any);
    expect((await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: false })).status).toBe(200);
    const routes: Array<['POST' | 'PATCH' | 'PUT' | 'DELETE', string, unknown]> = [
      ['POST', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: 'SWEEP' }],
      ['POST', `/api/seven-purchase-orders/${sevenPoId}/register-official`, {}],
      ['POST', `/api/projects/${ids.project}/pre-order-references`, { code: 'SWEEP' }],
      ['POST', `/api/pre-order-references/${preOrderId}/promote`, {}],
      ['POST', `/api/pre-order-references/${preOrderId}/promote-official`, {}],
      ['POST', `/api/projects/${ids.project}/film-supply-orders`, { paymentTerms: 'undetermined' }],
      ['PATCH', `/api/film-supply-orders/${orderId}/payment-terms`, {}],
      ['PATCH', `/api/film-supply-orders/${orderId}/delivery-dates`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/lines`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/deliveries`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/transitions`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/auto-advance`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/hold-release`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/cancellation-review-resolve`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/receipt-assumption`, {}],
      ['POST', `/api/film-deliveries/${deliveryId}/confirmation`, {}],
      ['POST', `/api/projects/${ids.project}/filling-orders`, {}],
      ['POST', `/api/filling-orders/${fillingOrderId}/lines`, {}],
      ['POST', `/api/filling-orders/${fillingOrderId}/deliveries`, {}],
      ['POST', `/api/filling-deliveries/${fillingDeliveryId}/confirmation`, {}],
      ['POST', `/api/projects/${ids.project}/commission-readiness`, {}],
      ['POST', `/api/projects/${ids.project}/documents`, {}],
      ['POST', `/api/documents/${documentId}/verify`, {}],
      ['POST', `/api/seven-purchase-orders/${sevenPoId}/verification-checklist`, {}],
      ['PUT', `/api/seven-purchase-orders/${sevenPoId}/order-facts`, {}],
      ['POST', `/api/seven-purchase-orders/${sevenPoId}/supply-orders`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/artwork-revisions`, {}],
      ['POST', `/api/artwork-revisions/${revisionId}/approvals`, {}],
      ['POST', `/api/artwork-approval-events/${approvalEventId}/verification`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/maker-purchase-orders`, {}],
      ['PATCH', `/api/maker-purchase-orders/${makerPoId}/amounts`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/ceo-approval`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/return`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/send-evidence`, {}],
      ['POST', `/api/maker-po-events/${makerEventId}/send-manual-verification`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/cancel`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/cancellation-acknowledgement`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/accept-evidence`, {}],
      ['POST', `/api/maker-purchase-orders/${makerPoId}/provisional-acceptance`, {}],
      ['POST', `/api/film-supply-orders/${orderId}/payment-confirmation`, {}],
      ['DELETE', `/api/film-supply-orders/${orderId}/payment-confirmation`, {}],
      ['POST', `/api/projects/${ids.project}/assignments`, {}]
    ];
    for (const [index, [method, path, body]] of routes.entries()) {
      const answer = await send('admin', method, path, body);
      expect(answer.status, `${index}:${path} => ${answer.text}`).toBe(409);
      expect(answer.body, path).toMatchObject({ code: 'PROJECT_ARCHIVED' });
    }
    await patch('admin', `/api/projects/${ids.project}/activation`, { isActive: true });
  });

});
