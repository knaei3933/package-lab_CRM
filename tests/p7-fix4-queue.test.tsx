import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/search fix 4 (A4-L1): the representative's inbox (承認箱) says since WHEN a hold or a cancellation review waits.
 * That is the time the order ENTERED the state, from the audit row that moved it there — never the order row's
 * updated_at (which moves with any later edit, and for old data without a trail row is no time at all: the inbox then
 * says none). The no-trail form cannot be made through the API, so the order table alone is rewritten into the state
 * (the audit table is append-only). Real database, real API, the web's own HomeScreen.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-fix4 tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

type Role = 'admin' | 'staff' | 'viewer';
const ids: Record<Role, string> = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7() };
const tokens: Partial<Record<Role, string>> = {};
const projectId = uuidv7();
let app: ReturnType<typeof createApp>;
const signedIn = vi.hoisted(() => ({ token: '', role: 'admin', id: '', projectId: '' }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session', PROJECT_COOKIE: 'kanei_web_project', apiBaseUrl: 'http://in-process',
  readSessionToken: async () => signedIn.token,
  readSelectedProjectId: async () => signedIn.projectId,
  loadSessionUser: async () => ({ id: signedIn.id, role: signedIn.role, displayName: '合成' }),
  loadSession: async () => ({ kind: 'user', user: { id: signedIn.id, role: signedIn.role, displayName: '合成' } }),
  callApi: async (apiPath: string) => {
    const response = await app.request(apiPath, { headers: { cookie: `${SESSION_COOKIE}=${signedIn.token}` } });
    const raw = await response.text();
    let data: unknown = null;
    try { data = raw.length > 0 ? JSON.parse(raw) : null; } catch { data = null; }
    return { ok: response.ok, status: response.status, data, error: response.ok ? null : `status ${response.status}`, code: null };
  }
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('next/navigation', () => ({
  redirect: () => undefined, usePathname: () => '/home',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }), useSearchParams: () => new URLSearchParams()
}));
const { HomeScreen } = await import('../apps/web/src/screens/HomeScreen.js');

const ENTERED = { holdTrail: '2026-11-10T03:00:00.000Z', reviewTrail: '2026-11-12T04:00:00.000Z' };
const UPDATED = { holdTrail: '2026-11-20T05:00:00.000Z', holdOld: '2026-11-18T06:00:00.000Z', reviewTrail: '2026-11-21T05:00:00.000Z', reviewOld: '2026-11-19T07:00:00.000Z' };
const codes = { holdTrail: 'FSO-FIX4-HOLD-TRAIL', holdOld: 'FSO-FIX4-HOLD-OLD', reviewTrail: 'FSO-FIX4-REVIEW-TRAIL', reviewOld: 'FSO-FIX4-REVIEW-OLD' };
const sevenPo = uuidv7();

async function addOrder(code: string, status: string, updatedAt: string, trail: { from: string; at: string } | null, extraTrailAt?: string) {
  const orderId = uuidv7();
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, hold_reason, created_by_user_id, created_at, updated_at)
    values (${orderId}, ${projectId}, ${code}, ${status}::film_supply_order_status, ${sevenPo}, 'on_delivery', ${status === 'ON_HOLD' ? '合成の保留' : null}, ${ids.staff}, '2026-11-01T00:00:00Z', ${updatedAt}::timestamptz)`);
  await db.execute(sql`insert into film_supply_order_lines (id, film_supply_order_id, line_number, description, ordered_quantity, unit) values (${uuidv7()}, ${orderId}, 1, '合成', 10, 'sheets')`);
  for (const at of [extraTrailAt, trail?.at].filter((value): value is string => Boolean(value))) {
    await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
      values (${uuidv7()}, ${projectId}, ${ids.staff}, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', ${orderId},
        ${JSON.stringify({ status: trail?.from ?? 'DRAFT' })}::jsonb, ${JSON.stringify({ status })}::jsonb, ${at}::timestamptz)`);
  }
  return orderId;
}

beforeAll(async () => {
  app = createApp({ db });
  await db.execute(sql`truncate table audit_events, maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, artwork_revisions, artwork_approval_events,
    evidence_manual_verifications, documents, document_versions, pre_order_references, seven_purchase_orders, film_supply_orders, film_supply_order_lines, film_deliveries,
    filling_orders, filling_order_lines, filling_deliveries, commission_readiness, delivery_confirmations, idempotency_keys, project_assignments, projects, sessions, accounts, users cascade`);
  for (const role of ['admin', 'staff', 'viewer'] as const) {
    await db.insert(users).values({ id: ids[role], username: `fix4_${role}`, passwordHash: 'not-a-login-hash', displayName: `合成FIX4-${role}`, role });
    const { token, tokenHash } = issueToken();
    tokens[role] = token;
    await db.insert(sessions).values({ id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3_600_000) });
  }
  const [c, s, m] = [uuidv7(), uuidv7(), uuidv7()];
  await db.insert(accounts).values([
    { id: c, name: '合成FIX4顧客', role: 'end_customer', externalCode: 'FIX4-C' },
    { id: s, name: '合成FIX4セブン', role: 'seven', externalCode: 'FIX4-S' },
    { id: m, name: '合成FIX4メーカー', role: 'maker', externalCode: 'FIX4-M' }
  ]);
  await db.insert(projects).values({ id: projectId, code: 'FIX4.P', name: '合成FIX4案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ACTIVE',
    endCustomerAccountId: c, sevenAccountId: s, makerAccountId: m, createdByUserId: ids.admin });
  await db.insert(projectAssignments).values([{ id: uuidv7(), userId: ids.staff, projectId }, { id: uuidv7(), userId: ids.viewer, projectId }]);
  await db.execute(sql`insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id, official_registered_at, verification_status, verified_at, verified_by_user_id)
    values (${sevenPo}, ${projectId}, 'SEVEN-FIX4', ${ids.staff}, '2026-10-01T00:00:00Z', 'verified', '2026-10-01T00:00:00Z', ${ids.admin})`);
  // with a trail row (the order row was edited LATER: updated_at is not the entry time; an older entry row exists too)
  await addOrder(codes.holdTrail, 'ON_HOLD', UPDATED.holdTrail, { from: 'ARTWORK_RECEIVED', at: ENTERED.holdTrail }, '2026-11-02T00:00:00Z');
  await addOrder(codes.reviewTrail, 'CANCELLATION_REVIEW', UPDATED.reviewTrail, { from: 'PROOF_READY', at: ENTERED.reviewTrail });
  // old data: no trail row at all
  await addOrder(codes.holdOld, 'ON_HOLD', UPDATED.holdOld, null);
  await addOrder(codes.reviewOld, 'CANCELLATION_REVIEW', UPDATED.reviewOld, null);
}, 120_000);

afterAll(async () => {
  await db.execute(sql`truncate table audit_events, film_supply_order_lines, film_supply_orders, seven_purchase_orders, project_assignments, projects, sessions, accounts, users cascade`);
  await pool.end();
});

interface QueueItem { kind: string; order: { code: string }; waitingSince: string | null; detail?: { origin?: string | null; holdReason?: string | null } }
async function queue(who: Role) {
  const response = await app.request('/api/representative-queue', { headers: { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } });
  return { status: response.status, body: (await response.json()) as { items: QueueItem[] } };
}
const itemOf = (items: QueueItem[], code: string, kind: string) => items.find((item) => item.order.code === code && item.kind === kind)!;

describe('GET /api/representative-queue: since when a hold / cancellation review waits', () => {
  it('is the time the order entered the state (the newest entry row), not the order row\'s updated_at', async () => {
    const { status, body } = await queue('admin');
    expect(status).toBe(200);
    const hold = itemOf(body.items, codes.holdTrail, 'hold_release');
    expect(new Date(hold.waitingSince!).toISOString()).toBe(ENTERED.holdTrail);
    expect(new Date(hold.waitingSince!).toISOString()).not.toBe(UPDATED.holdTrail);
    expect(hold.detail?.origin).toBe('ARTWORK_RECEIVED');
    const review = itemOf(body.items, codes.reviewTrail, 'cancellation_review');
    expect(new Date(review.waitingSince!).toISOString()).toBe(ENTERED.reviewTrail);
    expect(review.detail?.origin).toBe('PROOF_READY');
  });

  it('is null for old data with no entry row — never the updated_at stand-in; the reason is still shown', async () => {
    const { body } = await queue('admin');
    const hold = itemOf(body.items, codes.holdOld, 'hold_release');
    expect(hold.waitingSince).toBeNull();
    expect(hold.detail?.holdReason).toBe('合成の保留');
    expect(hold.detail?.origin).toBeNull();
    expect(itemOf(body.items, codes.reviewOld, 'cancellation_review').waitingSince).toBeNull();
    expect(JSON.stringify(body)).not.toContain('2026-11-18T06:00');
    expect(JSON.stringify(body)).not.toContain('2026-11-19T07:00');
  });

  it('keeps the visibility as it was: staff and viewer are refused, an anonymous caller is 401', async () => {
    expect((await queue('staff')).status).toBe(403);
    expect((await queue('viewer')).status).toBe(403);
    expect((await app.request('/api/representative-queue')).status).toBe(401);
  });

  it('draws the inbox with 「…から」 for an order with an entry row and without it for old data', async () => {
    signedIn.token = tokens.admin!; signedIn.role = 'admin'; signedIn.id = ids.admin; signedIn.projectId = projectId;
    const { prelude } = await prerenderToNodeStream((await HomeScreen()) as Parameters<typeof prerenderToNodeStream>[0]);
    const chunks: Buffer[] = [];
    for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
    const html = Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
    // each inbox row is one <li class="p1-inbox-item">; read the facts line of the row of each order
    const rowOf = (code: string) => {
      const row = html.split('<li class="p1-inbox-item">').find((part) => part.includes(code))!;
      return row.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    };
    expect(rowOf(codes.holdTrail)).toMatch(/2026\/11\/10 12:00 JSTから/);
    expect(rowOf(codes.reviewTrail)).toMatch(/2026\/11\/12 13:00 JSTから/);
    expect(rowOf(codes.holdOld)).not.toContain('から');
    expect(rowOf(codes.reviewOld)).not.toContain('から');
    // the old stand-in times (updated_at) are on no row
    expect(html).not.toContain('2026/11/18 15:00');
    expect(html).not.toContain('2026/11/19 16:00');
  });

  it('asks the database the same number of questions for 4 exception orders and for 90', async () => {
    const countFor = async () => {
      const spy = vi.spyOn(pool, 'query');
      try {
        const { status } = await queue('admin');
        expect(status).toBe(200);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const few = await countFor();
    for (let i = 0; i < 86; i += 1) {
      await addOrder(`FSO-FIX4-BULK-${String(i).padStart(3, '0')}`, i % 2 === 0 ? 'ON_HOLD' : 'CANCELLATION_REVIEW', '2026-11-20T00:00:00Z', { from: 'ARTWORK_RECEIVED', at: '2026-11-09T00:00:00Z' });
    }
    const many = await countFor();
    expect(many).toBe(few);
    const { body } = await queue('admin');
    expect(body.items.filter((item) => item.kind === 'hold_release' || item.kind === 'cancellation_review')).toHaveLength(90);
  });
});
