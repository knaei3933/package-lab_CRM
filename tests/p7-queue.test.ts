import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/queue: the representative queue's web fallback (loadRepresentativeQueue without the server queue)
 * read `audit-history?entityType=film_supply_order&limit=500` — the oldest 500 rows, oldest first — and
 * replayed them. Past 500 audit rows an order created after the window never appeared and a later status
 * change never moved the order. Here the real API (in process) answers with more than 500 audit rows in the project.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-queue tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

const ids = { admin: uuidv7(), staff: uuidv7(), customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7(), quiet: uuidv7() };
const signedIn = vi.hoisted(() => ({ token: '' }));
let app: ReturnType<typeof createApp>;

vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://in-process',
  readSessionToken: async () => signedIn.token,
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  callApi: async (apiPath: string) => {
    const response = await app.request(apiPath, { headers: { cookie: `kanei_mvp_session=${signedIn.token}` } });
    const raw = await response.text();
    let data: unknown = null;
    try { data = raw.length > 0 ? JSON.parse(raw) : null; } catch { data = null; }
    return { ok: response.ok, status: response.status, data, error: response.ok ? null : `status ${response.status}`, code: null };
  }
}));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
const { loadRepresentativeQueue } = await import('../apps/web/src/lib/representative-queue.js');

const base = Date.parse('2026-11-01T00:00:00.000Z');
const at = (index: number) => new Date(base + index * 1_000).toISOString();
const orderIds = { oldHeld: uuidv7(), midDraft: uuidv7(), lateApproved: uuidv7(), lateSent: uuidv7(), lateDraft: uuidv7() };

async function insertUser(id: string, username: string, role: 'admin' | 'staff') {
  await db.execute(sql`insert into users (id, username, password_hash, display_name, role) values (${id}, ${username}, 'not-a-login-hash', ${`合成P7QUEUE-${role}`}, ${role})`);
  const { token, tokenHash } = issueToken();
  await db.execute(sql`insert into sessions (id, user_id, token_hash, expires_at) values (${uuidv7()}, ${id}, ${sessionTokenHashForRole(tokenHash, role)}, now() + interval '1 hour')`);
  return token;
}

async function order(id: string, code: string, status: string, createdAt: string, extra: { holdReason?: string } = {}) {
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, status, hold_reason, created_by_user_id, created_at, updated_at)
    values (${id}, ${ids.project}, ${code}, 'prepaid', ${status}::film_supply_order_status, ${extra.holdReason ?? null}, ${ids.staff}, ${createdAt}, ${createdAt})
  `);
}

async function audit(index: number, action: string, entityId: string, afterState: Record<string, unknown>) {
  await db.execute(sql`
    insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at, request_metadata)
    values (${uuidv7()}, ${ids.project}, ${ids.staff}, ${action}, 'film_supply_order', ${entityId}, null, ${JSON.stringify(afterState)}::jsonb, ${at(index)}, '{}'::jsonb)
  `);
}

const wipe = () => db.execute(sql`
  truncate table audit_events, film_supply_order_lines, film_supply_orders, idempotency_keys, sessions,
    project_assignments, projects, accounts, users cascade
`);

beforeAll(async () => {
  await wipe();
  signedIn.token = await insertUser(ids.admin, 'p7queue_admin', 'admin');
  await insertUser(ids.staff, 'p7queue_staff', 'staff');
  await db.execute(sql`
    insert into accounts (id, name, role, external_code) values
      (${ids.customer}, '合成顧客P7QUEUE', 'end_customer', 'P7Q-C'), (${ids.seven}, '合成セブンP7QUEUE', 'seven', 'P7Q-S'), (${ids.maker}, '合成メーカーP7QUEUE', 'maker', 'P7Q-M')
  `);
  for (const [id, code] of [[ids.project, 'P7QUEUE.MAIN'], [ids.quiet, 'P7QUEUE.QUIET']] as const) {
    await db.execute(sql`
      insert into projects (id, code, name, business_unit, route, lead_source, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
      values (${id}, ${code}, ${`合成案件${code}`}, 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})
    `);
  }
  // The oldest order is held; its hold is recorded after the 500-row window (index 600).
  await order(orderIds.oldHeld, 'FSO-P7Q-OLD-HELD', 'ON_HOLD', at(0), { holdReason: '確認待ち' });
  await audit(1, 'FILM_SUPPLY_ORDER_CREATED', orderIds.oldHeld, { code: 'FSO-P7Q-OLD-HELD', status: 'DRAFT' });
  await order(orderIds.midDraft, 'FSO-P7Q-MID', 'DRAFT', at(2));
  await audit(3, 'FILM_SUPPLY_ORDER_CREATED', orderIds.midDraft, { code: 'FSO-P7Q-MID', status: 'DRAFT' });
  // Filler rows of the same entity type: audit rows 4..549 push everything after them out of an oldest-500 window.
  for (let index = 4; index < 550; index += 1) {
    await audit(index, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', orderIds.midDraft, { paymentTerms: 'prepaid' });
  }
  await order(orderIds.lateApproved, 'FSO-P7Q-LATE-APPROVED', 'DUAL_APPROVED', at(560));
  await audit(560, 'FILM_SUPPLY_ORDER_CREATED', orderIds.lateApproved, { code: 'FSO-P7Q-LATE-APPROVED', status: 'DRAFT' });
  await audit(561, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.lateApproved, { status: 'DUAL_APPROVED' });
  await order(orderIds.lateSent, 'FSO-P7Q-LATE-SENT', 'MAKER_PO_SENT_MANUALLY', at(570));
  await audit(570, 'FILM_SUPPLY_ORDER_CREATED', orderIds.lateSent, { code: 'FSO-P7Q-LATE-SENT', status: 'DRAFT' });
  await order(orderIds.lateDraft, 'FSO-P7Q-LATE-DRAFT', 'DRAFT', at(580));
  await audit(580, 'FILM_SUPPLY_ORDER_CREATED', orderIds.lateDraft, { code: 'FSO-P7Q-LATE-DRAFT', status: 'DRAFT' });
  await audit(600, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.oldHeld, { status: 'ON_HOLD', holdReason: '確認待ち' });
  // A project of 130 orders with no audit row at all: the oldest is under cancellation review, the newest waits for its maker-paper approval.
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, status, created_by_user_id, created_at, updated_at)
    select gen_random_uuid(), ${ids.quiet}, 'FSO-P7Q-BIG-' || lpad(n::text, 3, '0'), 'prepaid',
           (case when n = 1 then 'CANCELLATION_REVIEW' when n = 130 then 'MAKER_PO_READY' else 'DRAFT' end)::film_supply_order_status,
           ${ids.staff}, timestamptz '2026-10-01 00:00:00+00' + n * interval '1 second', timestamptz '2026-10-01 00:00:00+00' + n * interval '1 second'
    from generate_series(1, 130) as n
  `);
  app = createApp({ db });
});

afterAll(async () => {
  await wipe();
  await pool.end();
});

const projectList = () => [
  { id: ids.project, code: 'P7QUEUE.MAIN', name: '合成案件P7QUEUE.MAIN', status: 'ACTIVE' },
  { id: ids.quiet, code: 'P7QUEUE.QUIET', name: '合成案件P7QUEUE.QUIET', status: 'ACTIVE' }
] as never[];

describe('p7/queue: the fallback queue does not depend on how many audit rows the project has', () => {
  it('precondition: the project has more than 500 film-order audit rows, and the 500-row read misses the later ones', async () => {
    const response = await app.request(`/api/projects/${ids.project}/audit-history?entityType=film_supply_order&limit=500`, { headers: { cookie: `${SESSION_COOKIE}=${signedIn.token}` } });
    const body = await response.json() as { events: Array<{ entityId: string; action: string }> };
    expect(body.events).toHaveLength(500);
    const total = await db.execute(sql`select count(*)::int as n from audit_events where entity_type = 'film_supply_order'`);
    expect((total.rows[0] as { n: number }).n).toBeGreaterThan(500);
    expect(body.events.some((event) => event.entityId === orderIds.lateApproved)).toBe(false);
  });

  it('lists the old held order, the late orders, and the first and last of 130 table-only orders — and not the drafts', async () => {
    const queue = await loadRepresentativeQueue(projectList());
    expect(queue.source).toBe('web');
    expect(queue.unreadProjects).toEqual([]);
    const rows = queue.tasks.map((task) => [task.orderCode, task.status, task.step]).sort();
    expect(rows).toEqual([
      ['FSO-P7Q-BIG-001', 'CANCELLATION_REVIEW', null],
      ['FSO-P7Q-BIG-130', 'MAKER_PO_READY', 7],
      ['FSO-P7Q-LATE-APPROVED', 'DUAL_APPROVED', 7],
      ['FSO-P7Q-LATE-SENT', 'MAKER_PO_SENT_MANUALLY', 10],
      ['FSO-P7Q-OLD-HELD', 'ON_HOLD', null]
    ]);
    expect(queue.tasks.filter((task) => task.projectCode === 'P7QUEUE.QUIET')).toHaveLength(2);
  });

  it('follows the table when a later status change is not in the audit window (the held order leaves the queue once released)', async () => {
    await db.execute(sql`update film_supply_orders set status = 'DRAFT'::film_supply_order_status, hold_reason = null where id = ${orderIds.oldHeld}`);
    try {
      const queue = await loadRepresentativeQueue(projectList());
      expect(queue.tasks.map((task) => task.orderCode).sort()).toEqual(['FSO-P7Q-BIG-001', 'FSO-P7Q-BIG-130', 'FSO-P7Q-LATE-APPROVED', 'FSO-P7Q-LATE-SENT']);
    } finally {
      await db.execute(sql`update film_supply_orders set status = 'ON_HOLD'::film_supply_order_status, hold_reason = '確認待ち' where id = ${orderIds.oldHeld}`);
    }
  });

  it('an unreadable project is named, never silently emptied', async () => {
    const ghost = { id: uuidv7(), code: 'P7QUEUE.GHOST', name: '存在しない案件', status: 'ACTIVE' } as never;
    const queue = await loadRepresentativeQueue([...projectList(), ghost]);
    expect(queue.unreadProjects).toEqual(['P7QUEUE.GHOST']);
    expect(queue.tasks).toHaveLength(5);
  });

  it('the server queue (the main path) reads tables too: the held order is there, uncut', async () => {
    const response = await app.request('/api/representative-queue', { headers: { cookie: `${SESSION_COOKIE}=${signedIn.token}` } });
    expect(response.status).toBe(200);
    const body = await response.json() as { items: Array<{ order: { code: string } }>; truncated: boolean };
    expect(body.truncated).toBe(false);
    // The server's rows come from the order / maker-paper tables; a 校了 order without a drafted paper is staff work there.
    expect(body.items.map((item) => item.order.code)).toContain('FSO-P7Q-OLD-HELD');
  });
});
