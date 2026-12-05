/**
 * P7 pay (2026-11-25): record the fact that money arrived without making it a
 * gate. Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in
 * for the API or the database.
 */
import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { Pool } from 'pg';
import { accounts, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) {
  throw new Error('p7-pay tests require kanei_crm_mvp_test');
}
const { createDatabase } = await import('@kanei/db');
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(),
  staff: uuidv7(),
  outsideStaff: uuidv7(),
  viewer: uuidv7(),
  auditor: uuidv7(),
  customer: uuidv7(),
  seven: uuidv7(),
  maker: uuidv7(),
  project: uuidv7()
};
const tokens = { admin: '', staff: '', outsideStaff: '', viewer: '', auditor: '' };
type Role = keyof typeof tokens;
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(role: Role | null, method: string, url: string, body?: unknown) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}

async function orderRow(orderId: string) {
  const { rows } = await pool.query(
    'select status, payment_confirmed_at, updated_at from film_supply_orders where id = $1',
    [orderId]
  );
  return rows[0] as { status: string; payment_confirmed_at: Date | null; updated_at: Date };
}

async function auditRows(orderId: string) {
  const { rows } = await pool.query(
    `select action, before_state, after_state, actor_user_id, request_metadata, occurred_at
       from audit_events where entity_id = $1 and action like 'FILM_SUPPLY_ORDER_PAYMENT_%'
       order by occurred_at, id`,
    [orderId]
  );
  return rows as Array<{
    action: string;
    before_state: any;
    after_state: any;
    actor_user_id: string;
    request_metadata: any;
    occurred_at: Date;
  }>;
}

async function makeOrder(status = 'DRAFT'): Promise<{ id: string; code: string }> {
  const id = uuidv7();
  const code = `P7PAY-${tag()}`;
  await pool.query(
    `insert into film_supply_orders
       (id, project_id, code, status, payment_terms, created_by_user_id, created_at, updated_at, deleted_at)
     values ($1, $2, $3, $4, 'prepaid', $5, now(), now(), null)`,
    [id, ids.project, code, status, ids.admin]
  );
  return { id, code };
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
  await db.insert(users).values((['admin', 'staff', 'outsideStaff', 'viewer', 'auditor'] as const).map((name) => ({
    id: ids[name],
    username: `${name}_p7pay`,
    passwordHash: 'not-a-login-hash',
    displayName: `合成P7PAY ${name}`,
    role: name === 'outsideStaff' ? 'staff' : name
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成P7PAY顧客', role: 'end_customer', externalCode: 'P7PAY-CUST' },
    { id: ids.seven, name: '合成P7PAYセブン', role: 'seven', externalCode: 'P7PAY-SEVEN' },
    { id: ids.maker, name: '合成P7PAYメーカー', role: 'maker', externalCode: 'P7PAY-MAKER' }
  ] as any);
  await db.insert(projects).values({
    id: ids.project,
    code: 'P7PAY',
    name: '合成P7PAY案件',
    businessUnit: 'F1',
    route: 'F1',
    leadSource: 'KANEI',
    status: 'DRAFT',
    endCustomerAccountId: ids.customer,
    sevenAccountId: ids.seven,
    makerAccountId: ids.maker,
    createdByUserId: ids.admin,
    createdAt: new Date(),
    updatedAt: new Date()
  });
  await db.insert(projectAssignments).values(
    (['staff', 'viewer', 'auditor'] as const).map((name) => ({
      id: uuidv7(),
      userId: ids[name],
      projectId: ids.project
    }))
  );
  for (const role of Object.keys(tokens) as Role[]) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({
      id: uuidv7(),
      userId: ids[role],
      tokenHash: sessionTokenHashForRole(tokenHash, role === 'auditor' ? 'auditor' : 'staff'),
      expiresAt: new Date(Date.now() + 3600_000)
    });
    tokens[role] = token;
  }
});

afterAll(async () => { await pool.end(); });

describe('POST /payment-confirmation records only the fact', () => {
  it('requires a session, then representative role; no role below admin writes or audits', async () => {
    const order = await makeOrder();
    const base = `/api/film-supply-orders/${order.id}/payment-confirmation`;
    expect((await send(null, 'POST', base)).status).toBe(401);
    for (const role of ['staff', 'outsideStaff', 'viewer', 'auditor'] as const) {
      expect((await send(role, 'POST', base)).status, role).toBe(403);
      expect((await send(role, 'DELETE', base)).status, role).toBe(403);
    }
    expect((await orderRow(order.id)).payment_confirmed_at).toBeNull();
    expect(await auditRows(order.id)).toEqual([]);
  });

  it('admin records now, writes one before/after audit row and never changes the order state', async () => {
    const order = await makeOrder();
    const before = new Date(Date.now() - 10);
    const answer = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(answer.status, answer.text).toBe(201);
    expect(answer.body).toMatchObject({ orderId: order.id, orderStatus: 'DRAFT', changed: true });
    const row = await orderRow(order.id);
    expect(row.status).toBe('DRAFT');
    expect(row.payment_confirmed_at?.getTime()).toBeGreaterThan(before.getTime());
    const audit = await auditRows(order.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED',
      actor_user_id: ids.admin,
      before_state: { paymentConfirmedAt: null },
      request_metadata: {
        operation: 'film_order:confirm_payment',
        actorRole: 'admin',
        orderStatus: 'DRAFT'
      }
    });
    expect(audit[0]!.after_state.paymentConfirmedAt).toBe(row.payment_confirmed_at!.toISOString());
  });

  it('a repeat of the same recorded state is idempotent, writes no audit row and keeps the first fact', async () => {
    const order = await makeOrder();
    const first = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    const recorded = (await orderRow(order.id)).payment_confirmed_at!;
    const second = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(first.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ orderId: order.id, orderStatus: 'DRAFT', changed: false });
    expect((await orderRow(order.id)).payment_confirmed_at?.toISOString()).toBe(recorded.toISOString());
    expect(await auditRows(order.id)).toHaveLength(1);
  });

  it('a cancelled order refuses a new confirmation but permits revoking an old wrong fact', async () => {
    const order = await makeOrder('CANCELLED');
    const refused = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe('PAYMENT_CONFIRMATION_ORDER_CANCELLED');
    expect((await orderRow(order.id)).payment_confirmed_at).toBeNull();
    expect(await auditRows(order.id)).toEqual([]);

    const wrongAt = new Date('2026-11-24T01:00:00.000Z');
    await pool.query('update film_supply_orders set payment_confirmed_at = $1 where id = $2', [wrongAt, order.id]);
    const revoked = await send('admin', 'DELETE', `/api/film-supply-orders/${order.id}/payment-confirmation`);
    expect(revoked.status, revoked.text).toBe(200);
    expect(revoked.body).toMatchObject({
      orderId: order.id,
      orderStatus: 'CANCELLED',
      revokedPaymentConfirmedAt: wrongAt.toISOString(),
      paymentConfirmedAt: null,
      changed: true
    });
    const audit = await auditRows(order.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMATION_REVOKED',
      before_state: { paymentConfirmedAt: wrongAt.toISOString() },
      after_state: { paymentConfirmedAt: null }
    });
  });
});

describe('DELETE /payment-confirmation revokes without deleting history', () => {
  it('admin revokes, sets null, and appends a revocation row; a second revoke is refused without another row', async () => {
    const order = await makeOrder();
    await pool.query('update film_supply_orders set payment_confirmed_at = $1 where id = $2', [new Date('2026-11-25T03:00:00.000Z'), order.id]);
    const answer = await send('admin', 'DELETE', `/api/film-supply-orders/${order.id}/payment-confirmation`);
    expect(answer.status, answer.text).toBe(200);
    expect(answer.body.changed).toBe(true);
    expect((await orderRow(order.id)).payment_confirmed_at).toBeNull();
    expect(await auditRows(order.id)).toHaveLength(1);

    const repeat = await send('admin', 'DELETE', `/api/film-supply-orders/${order.id}/payment-confirmation`);
    expect(repeat.status).toBe(422);
    expect(repeat.body.code).toBe('PAYMENT_CONFIRMATION_NOT_RECORDED');
    expect(await auditRows(order.id)).toHaveLength(1);
  });
});

describe('visibility stays inside the current payment-gate read and the recording is not a gate', () => {
  it('assigned staff, viewer and auditor read paymentConfirmedAt through the existing gate; outside staff do not', async () => {
    const order = await makeOrder();
    await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
      const answer = await send(role, 'GET', `/api/film-supply-orders/${order.id}/payment-gate`);
      expect(answer.status, `${role} ${answer.text}`).toBe(200);
      expect(typeof answer.body.paymentConfirmedAt).toBe('string');
      expect(answer.body.paymentTerms).toBe('prepaid');
    }
    expect((await send('outsideStaff', 'GET', `/api/film-supply-orders/${order.id}/payment-gate`)).status).toBe(403);
  });

  it('payment-confirmation canary sweep: the exact value reaches only the current gate readers and no write path', async () => {
    const order = await makeOrder();
    const canaryAt = new Date('2026-11-25T04:44:44.444Z');
    await pool.query('update film_supply_orders set payment_confirmed_at = $1 where id = $2', [canaryAt, order.id]);
    const expected = canaryAt.toISOString();
    for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
      const gate = await send(role, 'GET', `/api/film-supply-orders/${order.id}/payment-gate`);
      expect(gate.status, `${role} gate ${gate.text}`).toBe(200);
      expect(gate.body.paymentConfirmedAt).toBe(expected);
    }
    expect((await send('outsideStaff', 'GET', `/api/film-supply-orders/${order.id}/payment-gate`)).status).toBe(403);
    for (const role of ['staff', 'outsideStaff', 'viewer', 'auditor'] as const) {
      const post = await send(role, 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
      const del = await send(role, 'DELETE', `/api/film-supply-orders/${order.id}/payment-confirmation`);
      expect(post.status, `${role} post`).toBe(403);
      expect(del.status, `${role} delete`).toBe(403);
      expect((await orderRow(order.id)).payment_confirmed_at?.toISOString()).toBe(expected);
    }
    expect(await auditRows(order.id)).toEqual([]);
  });

  it('A03: an undetermined payment term does not turn payment confirmation into a gate', async () => {
    const order = await makeOrder();
    await pool.query('update film_supply_orders set payment_terms = $1 where id = $2', ['undetermined', order.id]);
    const answer = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(answer.status, answer.text).toBe(201);
    expect(answer.body.changed).toBe(true);
    const gate = await send('admin', 'GET', `/api/film-supply-orders/${order.id}/payment-gate`);
    expect(gate.status).toBe(200);
    expect(gate.body.paymentTerms).toBe('undetermined');
    expect(gate.body.gate).toMatchObject({ satisfied: false, code: 'PAYMENT_GATE_UNSATISFIED' });
    const row = await orderRow(order.id);
    expect(row.status).toBe('DRAFT');
    expect(row.payment_confirmed_at).not.toBeNull();
  });

  it('A09: the normal terminal state still accepts a recording-only confirmation', async () => {
    const order = await makeOrder('FILM_RECEIPT_ASSUMED_NO_ISSUE');
    const answer = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(answer.status, answer.text).toBe(201);
    expect(answer.body).toMatchObject({ orderStatus: 'FILM_RECEIPT_ASSUMED_NO_ISSUE', changed: true });
    const row = await orderRow(order.id);
    expect(row.status).toBe('FILM_RECEIPT_ASSUMED_NO_ISSUE');
    expect(row.payment_confirmed_at).not.toBeNull();
  });

  it('an order with no confirmation can still complete the existing FILM_DELIVERED closure', async () => {
    const order = await makeOrder('FILM_DELIVERED');
    const answer = await send('staff', 'POST', `/api/film-supply-orders/${order.id}/receipt-assumption`, {
      note: '入金確認なしでも既存の完了記録は進む',
      acknowledgeNoEvidence: true
    });
    expect(answer.status, answer.text).toBe(200);
    const row = await orderRow(order.id);
    expect(row.status).toBe('FILM_RECEIPT_ASSUMED_NO_ISSUE');
    expect(row.payment_confirmed_at).toBeNull();
  });
});

describe('row locks serialize confirmation with repeats, revocation and order transitions', () => {
  it('two simultaneous confirms produce one fact, one effective write and one audit row', async () => {
    const order = await makeOrder();
    const [first, second] = await Promise.all([
      send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {}),
      send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {})
    ]);
    expect([first.status, second.status].sort()).toEqual([200, 201]);
    expect(first.body.paymentConfirmedAt).toBe(second.body.paymentConfirmedAt);
    expect(await auditRows(order.id)).toHaveLength(1);
  });

  it('simultaneous confirm and revoke end consistent, with no phantom fact', async () => {
    const order = await makeOrder();
    const [confirm, revoke] = await Promise.all([
      send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {}),
      send('admin', 'DELETE', `/api/film-supply-orders/${order.id}/payment-confirmation`)
    ]);
    const audit = await auditRows(order.id);
    if (revoke.status === 200) {
      expect(confirm.status).toBe(201);
      expect((await orderRow(order.id)).payment_confirmed_at).toBeNull();
      expect(audit.map((row) => row.action).sort()).toEqual([
        'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMATION_REVOKED',
        'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED'
      ]);
    } else {
      // The no-op revoke won the lock; the confirm then recorded the only fact.
      expect([confirm.status, revoke.status, revoke.body.code]).toEqual([
        201,
        422,
        'PAYMENT_CONFIRMATION_NOT_RECORDED'
      ]);
      expect((await orderRow(order.id)).payment_confirmed_at).not.toBeNull();
      expect(audit.map((row) => row.action)).toEqual(['FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED']);
    }
  });

  it('confirmation serializes with an order-state transition; both committed effects survive in either order', async () => {
    const order = await makeOrder();
    const [confirm, transition] = await Promise.all([
      send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {}),
      send('staff', 'POST', `/api/film-supply-orders/${order.id}/transitions`, {
        to: 'ON_HOLD',
        holdReason: '同時実行の検査'
      })
    ]);
    expect(confirm.status, confirm.text).toBe(201);
    expect(transition.status, transition.text).toBe(200);
    const row = await orderRow(order.id);
    expect(row.status).toBe('ON_HOLD');
    expect(row.payment_confirmed_at).not.toBeNull();
    const audit = await auditRows(order.id);
    expect(audit.some((entry) => entry.action === 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED')).toBe(true);
    const { rows: stateAudit } = await pool.query(
      `select count(*)::int as count from audit_events
        where entity_id = $1 and action = 'FILM_SUPPLY_ORDER_TRANSITIONED'`,
      [order.id]
    );
    expect(stateAudit[0].count).toBe(1);
  });
});

describe('payment confirmation does not disturb existing order bookkeeping', () => {
  it('M-1/A12: record and revoke preserve representative-queue order and updated_at', async () => {
    const base = Date.now() - 3 * 60 * 60 * 1000;
    const orders = [] as Array<{ id: string; code: string; updatedAt: Date }>;
    for (let index = 0; index < 3; index += 1) {
      const order = await makeOrder('MAKER_PO_READY');
      const updatedAt = new Date(base + index * 60 * 60 * 1000);
      await pool.query('update film_supply_orders set updated_at = $1 where id = $2', [updatedAt, order.id]);
      // "Waiting since" of 発注書の作成 is the time the order entered MAKER_PO_READY (its audit row), no longer the row's
      // updated_at: the entry row is written at the same instants, so the queue order and the times below are unchanged.
      await pool.query(`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
        select gen_random_uuid(), project_id, created_by_user_id, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', id::text, '{}'::jsonb, '{"status":"MAKER_PO_READY"}'::jsonb, $1 from film_supply_orders where id = $2`, [updatedAt, order.id]);
      orders.push({ ...order, updatedAt });
    }
    const queueKeys = async () => {
      const answer = await send('admin', 'GET', '/api/representative-queue');
      expect(answer.status, answer.text).toBe(200);
      return ((answer.body.items as Array<{ key: string; waitingSince: string }>) ?? [])
        .filter((item) => item.key.startsWith('maker_po_creation:'))
        .map((item) => ({ key: item.key, waitingSince: new Date(item.waitingSince).getTime() }));
    };
    const before = await queueKeys();
    expect(before.map((item) => item.key)).toEqual(orders.map((order) => `maker_po_creation:${order.id}`));
    expect(before.map((item) => item.waitingSince)).toEqual(orders.map((order) => order.updatedAt.getTime()));

    const confirmed = await send('admin', 'POST', `/api/film-supply-orders/${orders[0]!.id}/payment-confirmation`, {});
    expect(confirmed.status, confirmed.text).toBe(201);
    const afterConfirm = await orderRow(orders[0]!.id);
    expect(afterConfirm.updated_at.getTime()).toBe(orders[0]!.updatedAt.getTime());

    const revoked = await send('admin', 'DELETE', `/api/film-supply-orders/${orders[0]!.id}/payment-confirmation`);
    expect(revoked.status, revoked.text).toBe(200);
    const afterRevoke = await orderRow(orders[0]!.id);
    expect(afterRevoke.updated_at.getTime()).toBe(orders[0]!.updatedAt.getTime());
    expect(await queueKeys()).toEqual(before);
  });

  it('A04: POST waits on the row and refuses a cancellation committed while it waited', async () => {
    const order = await makeOrder();
    const blocker = new Pool({ connectionString: databaseUrl });
    const client = await blocker.connect();
    try {
      await client.query('begin');
      await client.query('select id from film_supply_orders where id = $1 for update', [order.id]);
      const answerPromise = send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
      let answered = false;
      answerPromise.then(() => { answered = true; }, () => { answered = true; });
      // Wait for evidence that the request itself is waiting on this row, not
      // just for an arbitrary wall-clock interval. Committing a status change
      // at that point separates a locked read (fresh CANCELLED -> 422) from an
      // unlocked stale read (old DRAFT -> a forbidden 201).
      let sawRowWait = false;
      const waitStarted = Date.now();
      while (Date.now() - waitStarted < 5000) {
        const waiting = await client.query(
          `select 1 as waiting
             from pg_stat_activity
            where wait_event_type = 'Lock'
              and pg_blocking_pids(pid) @> ARRAY[pg_backend_pid()]`
        );
        if ((waiting.rowCount ?? 0) > 0) { sawRowWait = true; break; }
        if (answered) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(sawRowWait, 'POST did not reach the transaction row wait').toBe(true);
      expect(answered).toBe(false);
      await client.query("update film_supply_orders set status = 'CANCELLED' where id = $1", [order.id]);
      await client.query('commit');
      const answer = await answerPromise;
      expect(answer.status, answer.text).toBe(422);
      expect(answer.body.code).toBe('PAYMENT_CONFIRMATION_ORDER_CANCELLED');
      const row = await orderRow(order.id);
      expect(row.status).toBe('CANCELLED');
      expect(row.payment_confirmed_at).toBeNull();
    } finally {
      client.release();
      await blocker.end();
    }
  });

  it('A08: non-admin audit answers never leak paymentConfirmedAt from before/after states', async () => {
    const order = await makeOrder();
    const confirmed = await send('admin', 'POST', `/api/film-supply-orders/${order.id}/payment-confirmation`, {});
    expect(confirmed.status, confirmed.text).toBe(201);
    const historyUrl = `/api/projects/${ids.project}/audit-history?entityType=film_supply_order&entityId=${order.id}&limit=100`;
    const admin = await send('admin', 'GET', historyUrl);
    const histories = [
      { role: 'staff', response: await send('staff', 'GET', historyUrl) },
      { role: 'viewer', response: await send('viewer', 'GET', historyUrl) },
      { role: 'auditor', response: await send('auditor', 'GET', historyUrl) }
    ] as const;
    expect(admin.status, admin.text).toBe(200);
    for (const { role, response } of histories) expect(response.status, `${role} ${response.text}`).toBe(200);
    type HistoryEvent = { action: string; beforeState?: any; afterState?: any };
    const adminEvent = ((admin.body.events ?? []) as HistoryEvent[])
      .find((event) => event.action === 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED');
    const nonAdminEvents = Object.fromEntries(histories.map(({ role, response }) => [
      role,
      ((response.body.events ?? []) as HistoryEvent[])
        .find((event) => event.action === 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED')
    ])) as Record<'staff' | 'viewer' | 'auditor', HistoryEvent | undefined>;
    expect(adminEvent).toBeDefined();
    for (const role of ['staff', 'viewer', 'auditor'] as const) expect(nonAdminEvents[role], role).toBeDefined();
    expect(adminEvent?.afterState?.paymentConfirmedAt).toBe(confirmed.body.paymentConfirmedAt);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      expect(Object.hasOwn(nonAdminEvents[role]?.afterState ?? {}, 'paymentConfirmedAt'), `${role} afterState`).toBe(false);
      expect(Object.hasOwn(nonAdminEvents[role]?.beforeState ?? {}, 'paymentConfirmedAt'), `${role} beforeState`).toBe(false);
    }
  });

  it('A04b: payment confirmation locks its row for update, not for share', async () => {
    const source = readFileSync(new URL('../apps/api/src/app.ts', import.meta.url), 'utf8');
    const route = source.slice(
      source.indexOf("app.post('/api/film-supply-orders/:orderId/payment-confirmation'"),
      source.indexOf("app.delete('/api/film-supply-orders/:orderId/payment-confirmation'")
    );
    const transactionStart = source.indexOf('const outcome = await db.transaction', route.indexOf("app.post('/api/film-supply-orders/:orderId/payment-confirmation'"));
    const transaction = source.slice(transactionStart, source.indexOf("if (String(locked.status) === 'CANCELLED')", transactionStart));
    expect(transaction).toContain('tx.select().from(filmSupplyOrders)');
    expect(transaction).toContain(".where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update')");
    expect(route).not.toContain(".for('share')");
  });
});
