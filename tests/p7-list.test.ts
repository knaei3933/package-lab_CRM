import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-list tests require kanei_crm_mvp_test');
}

const { db, pool } = createDatabase(databaseUrl);

/** Read only: ask this shared database what it accepts for one cursor timestamp. */
async function postgresAcceptsTimestamptz(value: string): Promise<boolean> {
  try {
    await db.execute(sql`select ${value}::timestamptz`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Cursor checks that intentionally stayed narrower than PostgreSQL after the
 * first fix. These were already 422 before that fix and must not grow.
 */
function legacyCursorCheckRejects(value: string): boolean {
  const cursorRegex = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}(?::?\d{2})?)$/;
  if (!cursorRegex.test(value)) return true;
  if (Number(value.slice(17, 19)) === 60) return true;
  const fraction = value.match(/\.(\d+)/)?.[1];
  return (fraction?.length ?? 0) > 6;
}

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
  otherProject: uuidv7(),
  microProject: uuidv7(),
  linkedProject: uuidv7(),
  sevenPurchaseOrder: uuidv7()
};
const tokens: Partial<Record<'admin' | 'staff' | 'viewer' | 'auditor' | 'outside', string>> = {};
const ORDER_COUNT = 80;

/**
 * Real PostgreSQL answers measured with `SELECT $1::timestamptz` on the
 * scratch database. Cursor syntax checks that already rejected a shape before
 * this fix (for example 7-digit fractions) stay 422 even when PostgreSQL would
 * truncate it.
 */
const POSTGRES_CURSOR_BOUNDARY: ReadonlyArray<{ value: string; postgresAccepts: boolean }> = [
  { value: '0000-11-02 00:00:00+00', postgresAccepts: false },
  { value: '0001-11-02 00:00:00+00', postgresAccepts: true },
  { value: '9999-11-02 00:00:00+00', postgresAccepts: true },
  { value: '2024-02-28 00:00:00+00', postgresAccepts: true },
  { value: '2024-02-29 00:00:00+00', postgresAccepts: true },
  { value: '2024-02-30 00:00:00+00', postgresAccepts: false },
  { value: '2023-02-28 00:00:00+00', postgresAccepts: true },
  { value: '2023-02-29 00:00:00+00', postgresAccepts: false },
  { value: '2026-02-28 00:00:00+00', postgresAccepts: true },
  { value: '2026-02-29 00:00:00+00', postgresAccepts: false },
  { value: '2026-02-30 00:00:00+00', postgresAccepts: false },
  { value: '2026-02-30T00:00:00Z', postgresAccepts: false },
  { value: '2026-04-30 00:00:00+00', postgresAccepts: true },
  { value: '2026-04-31 00:00:00+00', postgresAccepts: false },
  { value: '2026-12-31 00:00:00+00', postgresAccepts: true },
  { value: '2026-11-02 23:59:59+00', postgresAccepts: true },
  { value: '2026-11-02 24:00:00+00', postgresAccepts: true },
  { value: '2026-11-02 24:01:00+00', postgresAccepts: false },
  { value: '2026-11-02 24:00:01+00', postgresAccepts: false },
  { value: '2026-11-02 00:00:00+15:59', postgresAccepts: true },
  { value: '2026-11-02 00:00:00+16:00', postgresAccepts: false },
  { value: '2026-11-02 00:00:00-15:59', postgresAccepts: true },
  { value: '2026-11-02 00:00:00-16:00', postgresAccepts: false },
  { value: '2026-11-02 00:00:00+24', postgresAccepts: false },
  { value: '2026-11-02 00:00:00+0900', postgresAccepts: true },
  { value: '2026-11-02 00:00:00+09', postgresAccepts: true },
  { value: '2026-11-02T00:00:00Z', postgresAccepts: true },
  { value: '2026-11-02T00:00:00+00', postgresAccepts: true },
  { value: '2026-11-02T00:00:00+00:00', postgresAccepts: true },
  { value: '2026-11-02T00:00:00+09:00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00+00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00.0+00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00.123+00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00.123456+00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00.1234567+00', postgresAccepts: true },
  { value: '2026-13-02 00:00:00+00', postgresAccepts: false },
  { value: '2026-11-00 00:00:00+00', postgresAccepts: false },
  { value: '2026-11-02 25:00:00+00', postgresAccepts: false },
  { value: '2026-11-02 00:00:60+00', postgresAccepts: true },
  { value: '2026-11-02 00:00:00+99', postgresAccepts: false },
  { value: '2026-11-02 00:00:00+00:60', postgresAccepts: false },
  { value: '2026-11-02 00:00:00-00:60', postgresAccepts: false },
  // Third-round additions: leap-century, minute 60, and the full 24:00 surface.
  { value: '1900-02-29 00:00:00+00', postgresAccepts: false },
  { value: '2100-02-29 00:00:00+00', postgresAccepts: false },
  { value: '0100-02-29 00:00:00+00', postgresAccepts: false },
  { value: '2000-02-29 00:00:00+00', postgresAccepts: true },
  { value: '2400-02-29 00:00:00+00', postgresAccepts: true },
  { value: '2026-11-02 23:60:00+00', postgresAccepts: false },
  { value: '2026-11-02 23:59:60+00', postgresAccepts: true },
  { value: '2026-11-02 24:00:00+15:59', postgresAccepts: true },
  { value: '2026-11-02 24:00:00-15:59', postgresAccepts: true },
  { value: '2026-11-02 24:00:00+09', postgresAccepts: true },
  { value: '2026-11-02 24:00:00+0900', postgresAccepts: true },
  { value: '2026-11-02 24:00:00Z', postgresAccepts: true },
  { value: '2026-11-02 24:00:00+16', postgresAccepts: false },
  { value: '2026-11-02 24:00:00+16:00', postgresAccepts: false },
  { value: '2026-11-02 24:00:00+1600', postgresAccepts: false },
  { value: '2026-11-02 24:00:00+15:60', postgresAccepts: false },
  { value: '2026-11-02 24:00:00-16', postgresAccepts: false },
  { value: '2026-11-02 24:00:00+0560', postgresAccepts: false },
  { value: '2026-11-02 24:00:00.000001+00', postgresAccepts: false },
  { value: '2026-11-02 24:00:00.5+00', postgresAccepts: false },
  { value: '2026-11-02 24:00:00.5-00', postgresAccepts: false },
  { value: '2026-11-02 24:00:00.000000+00', postgresAccepts: true },
  // Established narrowing: lowercase separators/zones and one-digit offsets.
  { value: '2026-11-02t00:00:00+00', postgresAccepts: true },
  { value: '2026-11-02T00:00:00z', postgresAccepts: true },
  { value: '2026-11-02T00:00:00+5:30', postgresAccepts: true }
];

function cursorForCreatedAt(createdAt: string): string {
  return Buffer.from(JSON.stringify({
    projectId: ids.project,
    createdAt,
    id: uuidv7()
  }), 'utf8').toString('base64url');
}

interface FilmOrderPage {
  orders: Array<{ id: string; code: string; sevenPurchaseOrderId?: string | null }>;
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
  await db.execute(sql`
    insert into projects (id, code, name, business_unit, route, lead_source,
      end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values
      (${ids.microProject}, 'P7LIST.MICRO', '合成マイクロ案件P7LIST', 'F1', 'F1', 'KANEI',
       ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.linkedProject}, 'P7LIST.LINKED', '合成紐付案件P7LIST', 'F1', 'F1', 'KANEI',
       ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})
  `);
  await db.execute(sql`
    insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id)
    values (${ids.sevenPurchaseOrder}, ${ids.linkedProject}, 'SEVEN-P7LIST-LINKED', ${ids.staff})
  `);
  for (const userId of [ids.staff, ids.viewer, ids.auditor]) {
    await db.execute(sql`
      insert into project_assignments (id, user_id, project_id)
      values (${uuidv7()}, ${userId}, ${ids.project})
    `);
  }
  // Linked-row role-shape checks need only the assigned staff and viewer.
  for (const userId of [ids.staff, ids.viewer]) {
    await db.execute(sql`
      insert into project_assignments (id, user_id, project_id)
      values (${uuidv7()}, ${userId}, ${ids.linkedProject})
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
  // Sixty rows share one exact database timestamp with microseconds. A cursor
  // that rounds through JS Date keeps only the millisecond and loses the page.
  const tiedAt = '2026-11-02T00:00:00.123456+00';
  for (let index = 1; index <= 60; index += 1) {
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${uuidv7()}, ${ids.otherProject}, ${`FSO-P7LIST-TIE-${index}`},
              'undetermined', ${ids.staff}, ${tiedAt}, ${tiedAt})
    `);
  }
  // Nine rows share a millisecond but differ only below it: the other half of
  // the precision bug.
  for (let microsecond = 1; microsecond <= 9; microsecond += 1) {
    const at = `2026-11-03T00:00:00.123${String(microsecond).padStart(3, '0')}+00`;
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${uuidv7()}, ${ids.microProject}, ${`FSO-P7LIST-MICRO-${microsecond}`},
              'undetermined', ${ids.staff}, ${at}, ${at})
    `);
  }
  // A deleted newest row must stay outside every page and never move a cursor.
  const deletedAt = '2026-11-04T00:00:00.000Z';
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id,
      created_at, updated_at, deleted_at)
    values (${uuidv7()}, ${ids.project}, 'FSO-P7LIST-DELETED', 'undetermined',
            ${ids.staff}, ${deletedAt}, ${deletedAt}, ${deletedAt})
  `);
  // One audited linked order and one table-only linked order expose a row the
  // old audit replay never saw.
  for (const [index, audited] of [[1, true], [2, false]] as const) {
    const orderId = uuidv7();
    const code = `FSO-P7LIST-LINKED-${index}`;
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, seven_purchase_order_id,
        payment_terms, created_by_user_id, created_at, updated_at)
      values (${orderId}, ${ids.linkedProject}, ${code}, ${ids.sevenPurchaseOrder},
              'undetermined', ${ids.staff}, ${`2026-11-05T00:00:0${index}.000Z`}, ${`2026-11-05T00:00:0${index}.000Z`})
    `);
    if (audited) {
      await db.execute(sql`
        insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id,
          before_state, after_state, occurred_at, request_metadata)
        values (${uuidv7()}, ${ids.linkedProject}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED',
                'film_supply_order', ${orderId}, null,
                jsonb_build_object('id', ${orderId}::text, 'code', ${code}::text,
                  'status', 'DRAFT', 'paymentTerms', 'undetermined', 'lineCount', 0,
                  'sevenPurchaseOrderId', ${ids.sevenPurchaseOrder}::text),
                ${`2026-11-05T00:00:0${index}.000Z`}, jsonb_build_object('operation', 'film_order:create'))
      `);
    }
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
    const seenIds: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const query = new URLSearchParams({ limit: '7', order: 'desc' });
      if (cursor) query.set('cursor', cursor);
      const response = await app.request(
        `/api/projects/${ids.otherProject}/film-supply-orders?${query}`,
        get(tokens.admin!, '')
      );
      const body = await response.json() as FilmOrderPage;
      expect(response.status).toBe(200);
      expect(body.orders.length).toBeLessThanOrEqual(7);
      expect(body.orders.length).toBeGreaterThan(0);
      seenIds.push(...body.orders.map((order) => order.id));
      cursor = body.pagination.nextCursor;
      pages += 1;
      if (!body.pagination.hasMore) expect(cursor).toBeNull();
    } while (cursor);
    expect(pages).toBe(Math.ceil(60 / 7));
    expect(seenIds).toHaveLength(60);
    expect(new Set(seenIds).size).toBe(60);
    expect(seenIds).toEqual([...seenIds].sort().reverse());
  });

  it('keeps microseconds distinct when rows share a millisecond', async () => {
    const app = createApp({ db });
    const seenIds: string[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '3', order: 'desc' });
      if (cursor) query.set('cursor', cursor);
      const response = await app.request(
        `/api/projects/${ids.microProject}/film-supply-orders?${query}`,
        get(tokens.admin!, '')
      );
      const body = await response.json() as FilmOrderPage;
      expect(response.status).toBe(200);
      seenIds.push(...body.orders.map((order) => order.id));
      cursor = body.pagination.nextCursor;
    } while (cursor);
    expect(seenIds).toHaveLength(9);
    expect(new Set(seenIds).size).toBe(9);
  });

  it('omits a deleted order from every page of a keyset traversal', async () => {
    const app = createApp({ db });
    const deleted = await db.execute(sql`
      select id from film_supply_orders where code = 'FSO-P7LIST-DELETED' limit 1
    `);
    const deletedId = (deleted.rows[0] as { id: string }).id;
    const seenIds: string[] = [];
    let cursor: string | null = null;
    do {
      const query = new URLSearchParams({ limit: '30', order: 'desc' });
      if (cursor) query.set('cursor', cursor);
      const response = await app.request(
        `/api/projects/${ids.project}/film-supply-orders?${query}`,
        get(tokens.admin!, '')
      );
      const body = await response.json() as FilmOrderPage;
      expect(response.status).toBe(200);
      expect(body.orders.some((order) => order.id === deletedId)).toBe(false);
      seenIds.push(...body.orders.map((order) => order.id));
      cursor = body.pagination.nextCursor;
    } while (cursor);
    expect(seenIds).toHaveLength(ORDER_COUNT);
    expect(new Set(seenIds).size).toBe(ORDER_COUNT);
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

  it('rejects cursor dates accepted by JavaScript but not PostgreSQL', async () => {
    const app = createApp({ db });
    const invalidDates = [
      '2026-02-30 00:00:00+00',
      '2026-02-30T00:00:00Z',
      '0000-11-02 00:00:00+00',
      '2026-11-02T00:00:00+16:00',
      '2026-11-02 00:00:00+24',
      '2026-11-02 24:01:00+00',
      '2026-11-02 00:00:00-00:60',
      '2026-11-02 24:00:00.5-00'
    ];
    for (const createdAt of invalidDates) {
      const response = await app.request(
        `/api/projects/${ids.project}/film-supply-orders?limit=5&order=desc&cursor=${encodeURIComponent(cursorForCreatedAt(createdAt))}`,
        get(tokens.staff!, '')
      );
      expect(response.status, createdAt).toBe(422);
      const body = await response.json() as { code: string };
      expect(body.code, createdAt).toBe('VALIDATION_FAILED');
    }
  });

  it('matches the measured PostgreSQL timestamp boundary without a server error', async () => {
    const app = createApp({ db });
    const statuses: Array<{ value: string; postgresAccepts: boolean; status: number }> = [];
    for (const boundary of POSTGRES_CURSOR_BOUNDARY) {
      const actualPostgresAccepts = await postgresAcceptsTimestamptz(boundary.value);
      // The table is generated from the database, not trusted as a fixture.
      expect(actualPostgresAccepts, boundary.value).toBe(boundary.postgresAccepts);
      const response = await app.request(
        `/api/projects/${ids.project}/film-supply-orders?limit=5&order=desc&cursor=${encodeURIComponent(cursorForCreatedAt(boundary.value))}`,
        get(tokens.staff!, '')
      );
      statuses.push({ value: boundary.value, postgresAccepts: actualPostgresAccepts, status: response.status });
      // Every response body is drained; the contract table uses response
      // codes only.
      await response.text();
    }
    for (const boundary of POSTGRES_CURSOR_BOUNDARY) {
      const result = statuses.find((entry) => entry.value === boundary.value)!;
      const expected = result.postgresAccepts && !legacyCursorCheckRejects(boundary.value) ? 200 : 422;
      expect(result.status, boundary.value).toBe(expected);
      expect(result.status, boundary.value).not.toBe(500);
    }
  });

  it('rejects attention paging and non-decimal limits instead of producing a dead cursor', async () => {
    const app = createApp({ db });
    const attentionPage = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=50&order=desc&attention=true`,
      get(tokens.staff!, '')
    );
    expect(attentionPage.status).toBe(422);
    expect((await attentionPage.json() as { code: string }).code).toBe('VALIDATION_FAILED');

    for (const limit of ['1e1', '0x10', '%2B5', '%205', '1.5', '0', '-1', '101']) {
      const response = await app.request(
        `/api/projects/${ids.project}/film-supply-orders?limit=${limit}&order=desc`,
        get(tokens.staff!, '')
      );
      expect(response.status).toBe(422);
    }

    const decimalLimit = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=5&order=desc`,
      get(tokens.staff!, '')
    );
    expect(decimalLimit.status).toBe(200);
  });

  it('keeps no-limit compatibility explicit and refuses an unknown order', async () => {
    const app = createApp({ db });
    // Earlier tests in this file add a live concurrent order; contract checks
    // here are relative to the current live count, not a constant fixture size.
    const liveCount = await db.execute(sql`
      select count(*)::int as count from film_supply_orders
      where project_id = ${ids.project} and deleted_at is null
    `);
    const expectedLiveCount = (liveCount.rows[0] as { count: number }).count;
    const legacy = await app.request(
      `/api/projects/${ids.project}/film-supply-orders`,
      get(tokens.staff!, '')
    );
    const legacyBody = await legacy.json() as FilmOrderPage;
    expect(legacy.status).toBe(200);
    expect(legacyBody.orders).toHaveLength(expectedLiveCount);
    expect(legacyBody.pagination).toEqual({ hasMore: false, nextCursor: null });

    const noLimitDesc = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?order=desc`,
      get(tokens.staff!, '')
    );
    const descBody = await noLimitDesc.json() as FilmOrderPage;
    expect(noLimitDesc.status).toBe(200);
    expect(descBody.orders).toHaveLength(expectedLiveCount);
    expect(descBody.pagination).toEqual({ hasMore: false, nextCursor: null });

    const noLimitAsc = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?order=asc`,
      get(tokens.staff!, '')
    );
    const ascBody = await noLimitAsc.json() as FilmOrderPage;
    expect(noLimitAsc.status).toBe(200);
    expect(ascBody.orders).toHaveLength(expectedLiveCount);
    expect(ascBody.orders[0]!.code).toBe('FSO-P7LIST-001');

    const ascPage = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?limit=5&order=asc`,
      get(tokens.staff!, '')
    );
    expect(ascPage.status).toBe(422);

    const unknownOrder = await app.request(
      `/api/projects/${ids.project}/film-supply-orders?order=CODE`,
      get(tokens.staff!, '')
    );
    expect(unknownOrder.status).toBe(422);
  });

  it('returns the linked seven purchase order unless its detail shape hides it from the role', async () => {
    const app = createApp({ db });
    const response = await app.request(
      `/api/projects/${ids.linkedProject}/film-supply-orders?order=desc`,
      get(tokens.staff!, '')
    );
    expect(response.status).toBe(200);
    const staffBody = await response.json() as FilmOrderPage;
    expect(staffBody.orders).toHaveLength(2);
    expect(staffBody.orders.map((order) => order.sevenPurchaseOrderId))
      .toEqual([ids.sevenPurchaseOrder, ids.sevenPurchaseOrder]);

    const viewerResponse = await app.request(
      `/api/projects/${ids.linkedProject}/film-supply-orders?order=desc`,
      get(tokens.viewer!, '')
    );
    expect(viewerResponse.status).toBe(200);
    const viewerBody = await viewerResponse.json() as { orders: Array<Record<string, unknown>> };
    for (const order of viewerBody.orders) {
      expect('sevenPurchaseOrderId' in order).toBe(false);
      // The role shape is narrowed, not emptied.
      expect(order.id).toBeTypeOf('string');
      expect(order.code).toBeTypeOf('string');
    }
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
