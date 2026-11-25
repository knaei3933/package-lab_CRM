import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) {
  throw new Error('p7-list tests require kanei_crm_mvp_test');
}

const { db, pool } = createDatabase(databaseUrl);
const ids = {
  admin: uuidv7(),
  staff: uuidv7(),
  viewer: uuidv7(),
  auditor: uuidv7(),
  outsideViewer: uuidv7(),
  customer: uuidv7(),
  seven: uuidv7(),
  maker: uuidv7(),
  project: uuidv7(),
  otherProject: uuidv7()
};
const tokens: Partial<Record<'admin' | 'staff' | 'viewer' | 'auditor' | 'outside', string>> = {};
const ORDER_COUNT = 80;

interface FilmOrderPage {
  orders: Array<{ id: string; code: string }>;
  count: number;
  pagination: { hasMore: boolean; nextCursor: string | null };
}

function get(token: string, path: string) {
  return {
    method: 'GET' as const,
    headers: { cookie: `${SESSION_COOKIE}=${token}` }
  };
}

async function insertUser(id: string, username: string, role: string) {
  await db.execute(sql`
    insert into users (id, username, password_hash, display_name, role)
    values (${id}, ${username}, 'not-a-login-hash', ${`合成P7LIST-${role}`}, ${role})
  `);
  const { token, tokenHash } = issueToken();
  tokens[username.replace('p7list_', '') as keyof typeof tokens] = token;
  const storedHash = sessionTokenHashForRole(tokenHash, role as 'admin' | 'staff' | 'viewer' | 'auditor');
  await db.execute(sql`
    insert into sessions (id, user_id, token_hash, expires_at)
    values (${uuidv7()}, ${id}, ${storedHash}, now() + interval '1 hour')
  `);
}

beforeAll(async () => {
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, film_supply_orders, filling_order_lines, filling_orders,
      artwork_revisions, artwork_approval_events, documents, document_versions,
      maker_po_send_manual_verifications, maker_po_events, maker_purchase_orders,
      maker_po_display_numbers, seven_purchase_orders, pre_order_references,
      commission_readiness, idempotency_keys, sessions, project_assignments,
      projects, accounts, users cascade
  `);
  await insertUser(ids.admin, 'p7list_admin', 'admin');
  await insertUser(ids.staff, 'p7list_staff', 'staff');
  await insertUser(ids.viewer, 'p7list_viewer', 'viewer');
  await insertUser(ids.auditor, 'p7list_auditor', 'auditor');
  await insertUser(ids.outsideViewer, 'p7list_outside', 'viewer');

  await db.execute(sql`
    insert into accounts (id, name, role, external_code) values
      (${ids.customer}, '合成顧客P7LIST', 'end_customer', 'P7LIST-C'),
      (${ids.seven}, '合成セブンP7LIST', 'seven', 'P7LIST-S'),
      (${ids.maker}, '合成メーカーP7LIST', 'maker', 'P7LIST-M')
  `);
  await db.execute(sql`
    insert into projects (id, code, name, business_unit, route, lead_source,
      end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values
      (${ids.project}, 'P7LIST.MAIN', '合成案件P7LIST', 'F1', 'F1', 'KANEI',
       ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.otherProject}, 'P7LIST.OTHER', '合成別案件P7LIST', 'F1', 'F1', 'KANEI',
       ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})
  `);
  for (const userId of [ids.staff, ids.viewer, ids.auditor]) {
    await db.execute(sql`
      insert into project_assignments (id, user_id, project_id)
      values (${uuidv7()}, ${userId}, ${ids.project})
    `);
  }

  const base = Date.parse('2026-11-01T00:00:00.000Z');
  for (let index = 1; index <= ORDER_COUNT; index += 1) {
    const orderId = uuidv7();
    const occurredAt = new Date(base + index * 1_000).toISOString();
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${orderId}, ${ids.project}, ${`FSO-P7LIST-${String(index).padStart(3, '0')}`},
              'undetermined', ${ids.staff}, ${occurredAt}, ${occurredAt})
    `);
    await db.execute(sql`
      insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id,
        before_state, after_state, occurred_at, request_metadata)
      values (${uuidv7()}, ${ids.project}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', ${orderId},
              null, jsonb_build_object('id', ${orderId}::text, 'code', ${`FSO-P7LIST-${String(index).padStart(3, '0')}`}::text,
                                      'status', 'DRAFT', 'paymentTerms', 'undetermined', 'lineCount', 1),
              ${occurredAt}, jsonb_build_object('operation', 'film_order:create'))
    `);
  }
  // Fill the exact 500-row audit window with older film-order rows. The newest
  // creation above is row 501 and is what the old replay silently lost.
  for (let index = 1; index <= 421; index += 1) {
    await db.execute(sql`
      insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id,
        before_state, after_state, occurred_at, request_metadata)
      values (${uuidv7()}, ${ids.project}, ${ids.staff}, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', 'film_supply_order',
              ${ids.admin}, jsonb_build_object('paymentTerms', 'undetermined'),
              jsonb_build_object('paymentTerms', 'undetermined'),
              ${new Date(base - index * 1_000).toISOString()}, jsonb_build_object('operation', 'film_order:update_payment_terms'))
    `);
  }

  // Four rows at one timestamp prove that the UUID tie-breaker stays stable
  // across page boundaries instead of relying on created_at alone.
  const tiedAt = '2026-11-02T00:00:00.000Z';
  for (let index = 1; index <= 4; index += 1) {
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${uuidv7()}, ${ids.otherProject}, ${`FSO-P7LIST-TIE-${index}`},
              'undetermined', ${ids.staff}, ${tiedAt}, ${tiedAt})
    `);
  }
});

afterAll(async () => {
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, film_supply_orders, filling_order_lines, filling_orders,
      artwork_revisions, artwork_approval_events, documents, document_versions,
      maker_po_send_manual_verifications, maker_po_events, maker_purchase_orders,
      maker_po_display_numbers, seven_purchase_orders, pre_order_references,
      commission_readiness, idempotency_keys, sessions, project_assignments,
      projects, accounts, users cascade
  `);
  await pool.end();
});

describe('p7 project film order listing', () => {
  it('reproduces the audit-window omission before the table-backed contract exists', async () => {
    const app = createApp({ db });
    const audit = await app.request(
      `/api/projects/${ids.project}/audit-history?entityType=film_supply_order&limit=500`,
      get(tokens.viewer!, '')
    );
    expect(audit.status).toBe(200);
    const auditBody = await audit.json() as { events: Array<{ entityId: string }> };
    expect(auditBody.events).toHaveLength(500);
    const latest = await db.execute(sql`
      select id from film_supply_orders
      where project_id = ${ids.project}
      order by created_at desc, id desc limit 1
    `);
    const latestId = (latest.rows[0] as { id: string }).id;
    expect(auditBody.events.some((event) => event.entityId === latestId)).toBe(false);

    const page = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc`,
      get(tokens.staff!, '')
    );
    expect(page.status).toBe(200);
    const body = await page.json() as { orders: unknown[]; pagination?: { hasMore: boolean; nextCursor: string | null } };
    expect(body.orders).toHaveLength(50);
    expect(body.pagination).toEqual({ hasMore: true, nextCursor: expect.any(String) });
  });

  it('pages newest first without overlap or loss across the boundary', async () => {
    const app = createApp({ db });
    const first = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc`,
      get(tokens.admin!, '')
    );
    expect(first.status).toBe(200);
    const firstBody = await first.json() as FilmOrderPage;
    expect(firstBody.orders.map((order) => order.code)).toEqual(
      Array.from({ length: 50 }, (_, index) => `FSO-P7LIST-${String(80 - index).padStart(3, '0')}`)
    );
    expect(firstBody.count).toBe(50);
    expect(firstBody.pagination).toEqual({ hasMore: true, nextCursor: expect.any(String) });

    const next = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc&cursor=${encodeURIComponent(firstBody.pagination!.nextCursor!)}`,
      get(tokens.admin!, '')
    );
    expect(next.status).toBe(200);
    const nextBody = await next.json() as FilmOrderPage;
    expect(nextBody.orders.map((order) => order.code)).toEqual(
      Array.from({ length: 30 }, (_, index) => `FSO-P7LIST-${String(30 - index).padStart(3, '0')}`)
    );
    expect(nextBody.count).toBe(30);
    expect(nextBody.pagination).toEqual({ hasMore: false, nextCursor: null });
    const firstIds = new Set(firstBody.orders.map((order) => order.id));
    for (const order of nextBody.orders) expect(firstIds.has(order.id)).toBe(false);
  });

  it('uses a stable row-id tie-breaker when created_at is identical', async () => {
    const app = createApp({ db });
    const first = await app.request(
      `/api/projects/${ids.otherProject}/film-supply-orders?limit=2&order=desc`,
      get(tokens.admin!, '')
    );
    const firstBody = await first.json() as FilmOrderPage;
    expect(first.status).toBe(200);
    expect(firstBody.orders).toHaveLength(2);
    expect(firstBody.pagination?.hasMore).toBe(true);
    const second = await app.request(
      `/api/projects/${ids.otherProject}/film-supply-orders?limit=2&order=desc&cursor=${encodeURIComponent(firstBody.pagination!.nextCursor!)}`,
      get(tokens.admin!, '')
    );
    const secondBody = await second.json() as FilmOrderPage;
    expect(second.status).toBe(200);
    expect(secondBody.orders).toHaveLength(2);
    expect(secondBody.pagination).toEqual({ hasMore: false, nextCursor: null });
    const idsSeen = [...firstBody.orders, ...secondBody.orders].map((order) => order.id);
    expect(new Set(idsSeen).size).toBe(4);
    expect(idsSeen).toEqual([...idsSeen].sort().reverse());
  });

  it('keeps a concurrent insertion stable on the already-open cursor page', async () => {
    const app = createApp({ db });
    const first = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=1&order=desc`,
      get(tokens.staff!, '')
    );
    const firstBody = await first.json() as FilmOrderPage;
    expect(firstBody.orders.map((order) => order.code)).toEqual(['FSO-P7LIST-080']);

    const concurrentAt = new Date(Date.parse('2026-11-01T00:01:20.000Z') + 1_000).toISOString();
    const concurrentId = uuidv7();
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${concurrentId}, ${ids.project}, 'FSO-P7LIST-081', 'undetermined',
              ${ids.staff}, ${concurrentAt}, ${concurrentAt})
    `);
    const continuation = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=1&order=desc&cursor=${encodeURIComponent(firstBody.pagination!.nextCursor!)}`,
      get(tokens.staff!, '')
    );
    const continuationBody = await continuation.json() as FilmOrderPage;
    expect(continuation.status).toBe(200);
    expect(continuationBody.orders.map((order) => order.code)).toEqual(['FSO-P7LIST-079']);

    const refreshed = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=1&order=desc`,
      get(tokens.staff!, '')
    );
    const refreshedBody = await refreshed.json() as FilmOrderPage;
    expect(refreshedBody.orders.map((order) => order.code)).toEqual(['FSO-P7LIST-081']);
  });

  it('rejects malformed pagination and a cursor scoped to another project', async () => {
    const app = createApp({ db });
    const badLimit = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=101&order=desc`,
      get(tokens.staff!, '')
    );
    expect(badLimit.status).toBe(422);
    expect((await badLimit.json() as { code: string }).code).toBe('VALIDATION_FAILED');

    const legacySortWithPage = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50`,
      get(tokens.staff!, '')
    );
    expect(legacySortWithPage.status).toBe(422);

    const badCursor = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc&cursor=not-a-cursor`,
      get(tokens.staff!, '')
    );
    expect(badCursor.status).toBe(422);

    const otherCursor = Buffer.from(JSON.stringify({
      projectId: ids.otherProject,
      createdAt: '2026-11-02T00:00:00.000001+00:00',
      id: uuidv7()
    }), 'utf8').toString('base64url');
    const crossed = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc&cursor=${encodeURIComponent(otherCursor)}`,
      get(tokens.staff!, '')
    );
    expect(crossed.status).toBe(422);
  });

  it('keeps assignment checks unchanged for every list role and refuses an unassigned viewer', async () => {
    const app = createApp({ db });
    for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
      const response = await app.request(
        `/api/projects/${ids.project}/film-supply-orders?limit=1&order=desc`,
        get(tokens[role]!, '')
      );
      expect(response.status).toBe(200);
      const body = await response.json() as { orders: Array<{ id: string; lineCount: number }> };
      expect(body.orders).toHaveLength(1);
      // This existing endpoint remains the table-backed list; the web screen
      // applies the audit-history payload shape (tested separately).
      expect(body.orders[0]!.id).toBeTypeOf('string');
      expect(body.orders[0]!.lineCount).toBe(0);
    }

    const outside = await app.request(
      `/api/projects/${ids.project}/film-supply-orders`,
      get(tokens.outside!, '')
    );
    expect(outside.status).toBe(403);
    expect((await outside.json() as { code: string }).code).toBe('FORBIDDEN');
  });
});
