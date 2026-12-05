import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/queue review M-2: the project's order screen (loadWorkspace) replayed the oldest 500 film-order audit rows over
 * the order table, so a project with more than 500 rows showed a held order as 下書き and an order deleted in the table
 * as 校了. The table owns existence and status; the audit rows only add the role-shaped detail of their own window.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-queue-workspace tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

const ids = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7() };
const tokens: Record<'admin' | 'viewer', string> = { admin: '', viewer: '' };
const signedIn = vi.hoisted(() => ({ role: 'admin' as 'admin' | 'viewer', token: '' }));
let app: ReturnType<typeof createApp>;

vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://in-process',
  readSessionToken: async () => signedIn.token,
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => ({ id: 'x', role: signedIn.role, displayName: '合成' }),
  loadSession: async () => ({ kind: 'user', user: { id: 'x', role: signedIn.role, displayName: '合成' } }),
  callApi: async (apiPath: string) => {
    const response = await app.request(apiPath, { headers: { cookie: `kanei_mvp_session=${signedIn.token}` } });
    const raw = await response.text();
    let data: unknown = null;
    try { data = raw.length > 0 ? JSON.parse(raw) : null; } catch { data = null; }
    return { ok: response.ok, status: response.status, data, error: response.ok ? null : `status ${response.status}`, code: null };
  }
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
const { loadWorkspace } = await import('../apps/web/src/lib/project-data.js');

const base = Date.parse('2026-11-01T00:00:00.000Z');
const at = (index: number) => new Date(base + index * 1_000).toISOString();
const orderIds = { oldHeld: uuidv7(), drift: uuidv7(), ghost: uuidv7(), heldInWindow: uuidv7(), releasedInTable: uuidv7(), filler: uuidv7() };

async function insertUser(id: string, username: string, role: 'admin' | 'staff' | 'viewer') {
  await db.execute(sql`insert into users (id, username, password_hash, display_name, role) values (${id}, ${username}, 'not-a-login-hash', ${`合成P7QWS-${role}`}, ${role})`);
  const { token, tokenHash } = issueToken();
  await db.execute(sql`insert into sessions (id, user_id, token_hash, expires_at) values (${uuidv7()}, ${id}, ${sessionTokenHashForRole(tokenHash, role)}, now() + interval '1 hour')`);
  return token;
}
async function order(id: string, code: string, status: string, index: number, extra: { holdReason?: string; deleted?: boolean } = {}) {
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, status, hold_reason, created_by_user_id, created_at, updated_at, deleted_at)
    values (${id}, ${ids.project}, ${code}, 'prepaid', ${status}::film_supply_order_status, ${extra.holdReason ?? null}, ${ids.staff}, ${at(index)}, ${at(index)}, ${extra.deleted ? at(index) : null})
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
  tokens.admin = await insertUser(ids.admin, 'p7qws_admin', 'admin');
  await insertUser(ids.staff, 'p7qws_staff', 'staff');
  tokens.viewer = await insertUser(ids.viewer, 'p7qws_viewer', 'viewer');
  await db.execute(sql`
    insert into accounts (id, name, role, external_code) values
      (${ids.customer}, '合成顧客QWS', 'end_customer', 'QWS-C'), (${ids.seven}, '合成セブンQWS', 'seven', 'QWS-S'), (${ids.maker}, '合成メーカーQWS', 'maker', 'QWS-M')
  `);
  await db.execute(sql`
    insert into projects (id, code, name, business_unit, route, lead_source, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values (${ids.project}, 'P7QWS.MAIN', '合成案件P7QWS', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})
  `);
  await db.execute(sql`insert into project_assignments (id, user_id, project_id) values (${uuidv7()}, ${ids.viewer}, ${ids.project}), (${uuidv7()}, ${ids.staff}, ${ids.project})`);
  // Held in the table; the hold is recorded after the 500-row window, the creation inside it (reads 下書き when replayed alone).
  await order(orderIds.oldHeld, 'FSO-QWS-OLD-HELD', 'ON_HOLD', 0, { holdReason: '確認待ち' });
  await audit(1, 'FILM_SUPPLY_ORDER_CREATED', orderIds.oldHeld, { code: 'FSO-QWS-OLD-HELD', status: 'DRAFT' });
  await order(orderIds.drift, 'FSO-QWS-DRIFT', 'CANCELLATION_REVIEW', 2);
  await audit(3, 'FILM_SUPPLY_ORDER_CREATED', orderIds.drift, { code: 'FSO-QWS-DRIFT', status: 'DRAFT' });
  // Deleted in the table, still created and 校了 in the audit window.
  await order(orderIds.ghost, 'FSO-QWS-GHOST-DELETED', 'DUAL_APPROVED', 4, { deleted: true });
  await audit(5, 'FILM_SUPPLY_ORDER_CREATED', orderIds.ghost, { code: 'FSO-QWS-GHOST-DELETED', status: 'DRAFT' });
  await audit(6, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.ghost, { status: 'DUAL_APPROVED' });
  // Held in the table with its hold inside the window: the hold reason is still shown.
  await order(orderIds.heldInWindow, 'FSO-QWS-HELD-IN-WINDOW', 'ON_HOLD', 7, { holdReason: '窓の中の理由' });
  await audit(8, 'FILM_SUPPLY_ORDER_CREATED', orderIds.heldInWindow, { code: 'FSO-QWS-HELD-IN-WINDOW', status: 'DRAFT' });
  await audit(9, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.heldInWindow, { status: 'ON_HOLD', holdReason: '窓の中の理由' });
  // The table says released (DRAFT) though the window's last move was into ON_HOLD: no stale hold reason.
  await order(orderIds.releasedInTable, 'FSO-QWS-RELEASED', 'DRAFT', 10);
  await audit(11, 'FILM_SUPPLY_ORDER_CREATED', orderIds.releasedInTable, { code: 'FSO-QWS-RELEASED', status: 'DRAFT' });
  await audit(12, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.releasedInTable, { status: 'ON_HOLD', holdReason: '古い理由' });
  await order(orderIds.filler, 'FSO-QWS-FILLER', 'DRAFT', 13);
  await audit(14, 'FILM_SUPPLY_ORDER_CREATED', orderIds.filler, { code: 'FSO-QWS-FILLER', status: 'DRAFT' });
  for (let index = 15; index < 720; index += 1) {
    await audit(index, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', orderIds.filler, { paymentTerms: 'deferred' });
  }
  // A transition after the window that moves the held order out of DRAFT in the audit only.
  await audit(800, 'FILM_SUPPLY_ORDER_TRANSITIONED', orderIds.oldHeld, { status: 'ON_HOLD', holdReason: '確認待ち' });
  app = createApp({ db });
});

afterAll(async () => {
  await wipe();
  await pool.end();
});

function statuses(workspace: Awaited<ReturnType<typeof loadWorkspace>>) {
  return Object.fromEntries(workspace.filmOrders.map((order) => [order.code, order.status]));
}

describe('p7/queue M-2: the order screen follows the table, not the first 500 audit rows', () => {
  it('precondition: the project has more than 500 film-order audit rows', async () => {
    const total = await db.execute(sql`select count(*)::int as n from audit_events where entity_type = 'film_supply_order'`);
    expect((total.rows[0] as { n: number }).n).toBeGreaterThan(700);
  });

  it('admin: held, cancellation-review and released orders show the table status; the deleted order is gone', async () => {
    signedIn.role = 'admin';
    signedIn.token = tokens.admin;
    const workspace = await loadWorkspace(ids.project);
    expect(statuses(workspace)).toEqual({
      'FSO-QWS-OLD-HELD': 'ON_HOLD',
      'FSO-QWS-DRIFT': 'CANCELLATION_REVIEW',
      'FSO-QWS-HELD-IN-WINDOW': 'ON_HOLD',
      'FSO-QWS-RELEASED': 'DRAFT',
      'FSO-QWS-FILLER': 'DRAFT'
    });
  });

  it('admin: the hold reason of a hold recorded in the window is shown while the table says ON_HOLD, and never after it says otherwise', async () => {
    signedIn.role = 'admin';
    signedIn.token = tokens.admin;
    const workspace = await loadWorkspace(ids.project);
    const byCode = new Map(workspace.filmOrders.map((order) => [order.code, order]));
    expect(byCode.get('FSO-QWS-HELD-IN-WINDOW')!.hold?.reason).toBe('窓の中の理由');
    expect(byCode.get('FSO-QWS-RELEASED')!.hold ?? null).toBeNull();
    expect(byCode.get('FSO-QWS-DRIFT')!.hold ?? null).toBeNull();
  });

  it('admin: 支払条件 is the table value, not the stale one an audit row of the window recorded', async () => {
    signedIn.role = 'admin';
    signedIn.token = tokens.admin;
    const workspace = await loadWorkspace(ids.project);
    expect(workspace.filmOrders.find((order) => order.code === 'FSO-QWS-FILLER')!.paymentTerms).toBe('prepaid');
  });

  it('viewer: no deleted order, and the hold reason of the audit window is never shown to the role', async () => {
    signedIn.role = 'viewer';
    signedIn.token = tokens.viewer;
    const workspace = await loadWorkspace(ids.project);
    expect(Object.keys(statuses(workspace)).sort()).toEqual(['FSO-QWS-DRIFT', 'FSO-QWS-FILLER', 'FSO-QWS-HELD-IN-WINDOW', 'FSO-QWS-OLD-HELD', 'FSO-QWS-RELEASED']);
    const held = workspace.filmOrders.find((order) => order.code === 'FSO-QWS-HELD-IN-WINDOW')!;
    // The viewer's audit answer carries no hold reason: the screen shows none (nor any other role-withheld text).
    expect(held.hold?.reason ?? null).toBeNull();
    expect(JSON.stringify(workspace.filmOrders)).not.toContain('窓の中の理由');
  });
});
