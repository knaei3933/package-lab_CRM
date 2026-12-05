import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { accounts, createDatabase, makerPoEvents, makerPoSendManualVerifications, makerPurchaseOrders, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

/**
 * p7/search fix 5 (A5-L1): the representative's inbox (承認箱) says since WHEN the other four kinds wait.
 * That is the time of the RECORD that put the item into the waiting state — never the row's
 * updated_at (which moves with any later edit, and for old data without a trail row is no time at all: the inbox then
 * says none). The no-trail form cannot be made through the API, so the order table alone is rewritten into the state
 * (the audit table is append-only). Real database, real API, the web's own HomeScreen.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-fix5 tests require an isolated kanei_crm_mvp_test database');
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


const sevenPo = uuidv7();
const HEX = (digit: string) => digit.repeat(64);
const T = (day: number, hour = 0) => new Date(Date.UTC(2026, 10, day, hour, 0, 0));
const LATER = T(25, 9); // every row's updated_at is moved here: it must not matter

async function addOrder(code: string, status: string, terms: string | null = 'on_delivery', createdAt = T(1)) {
  const orderId = uuidv7();
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, created_by_user_id, created_at, updated_at)
    values (${orderId}, ${projectId}, ${code}, ${status}::film_supply_order_status, ${sevenPo}, ${terms}, ${ids.staff}, ${createdAt}, ${LATER})`);
  await db.execute(sql`insert into film_supply_order_lines (id, film_supply_order_id, line_number, description, ordered_quantity, unit) values (${uuidv7()}, ${orderId}, 1, '合成', 10, 'sheets')`);
  return orderId;
}
async function audit(orderId: string, action: string, after: object, at: Date) {
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
    values (${uuidv7()}, ${projectId}, ${ids.staff}, ${action}, 'film_supply_order', ${orderId}, '{}'::jsonb, ${JSON.stringify(after)}::jsonb, ${at})`);
}
async function addPaper(orderId: string, status: string) {
  const paperId = uuidv7();
  await db.insert(makerPurchaseOrders).values({
    id: paperId, filmSupplyOrderId: orderId, snapshot: {}, snapshotSha256: HEX('d'), status: status as 'DRAFT',
    ...(status === 'DRAFT' || status === 'CANCELLED' ? {} : { ceoApprovedByUserId: ids.admin, ceoApprovedAt: T(2) }),
    createdByUserId: ids.staff, createdAt: T(2), updatedAt: LATER
  } as typeof makerPurchaseOrders.$inferInsert);
  return paperId;
}
async function addEvent(paperId: string, eventType: string, at: Date, verificationStatus: string = 'UNVERIFIED', provisional = false) {
  const id = uuidv7();
  await db.insert(makerPoEvents).values({ id, makerPurchaseOrderId: paperId, eventType: eventType as 'SEND_EVIDENCE_REGISTERED',
    verificationStatus: verificationStatus as 'VERIFIED', provisional, recordedByUserId: ids.staff, recordedAt: at });
  return id;
}

const codes = {
  ackRec: 'FSO-F5-ACK-REC', ackTwice: 'FSO-F5-ACK-TWICE', ackOld: 'FSO-F5-ACK-OLD',
  finalVerified: 'FSO-F5-FINAL-VERIFIED', finalManual: 'FSO-F5-FINAL-MANUAL', finalOld: 'FSO-F5-FINAL-OLD', finalProvisional: 'FSO-F5-FINAL-PROV',
  createRec: 'FSO-F5-CREATE-REC', createTwice: 'FSO-F5-CREATE-TWICE', createOld: 'FSO-F5-CREATE-OLD', createRecancel: 'FSO-F5-CREATE-RECANCEL',
  termsNever: 'FSO-F5-TERMS-NEVER', termsNoKey: 'FSO-F5-TERMS-NOKEY', termsNull: 'FSO-F5-TERMS-NULL', createOtherRelease: 'FSO-F5-CREATE-OTHERREL', termsSql: 'FSO-F5-TERMS-SQL', termsPatch: 'FSO-F5-TERMS-PATCH', createReleased: 'FSO-F5-CREATE-RELEASED', createBackTwice: 'FSO-F5-CREATE-BACK2', createResolved: 'FSO-F5-CREATE-RESOLVED', termsBack: 'FSO-F5-TERMS-BACK', termsOld: 'FSO-F5-TERMS-OLD'
};
const EXPECT = {
  ackRec: T(10, 3), ackTwice: T(12, 3), finalVerified: T(11, 3), finalManual: T(13, 3), finalProvisional: T(14, 3),
  createRec: T(15, 3), createTwice: T(17, 3), createRecancel: T(19, 3), termsNever: T(1), createOtherEntry: T(8, 6), termsBack: T(20, 3), termsPatch: T(21, 3), createReleased: T(21, 4), createBackTwice: T(22, 3), createResolved: T(23, 3)
};

beforeAll(async () => {
  app = createApp({ db });
  await db.execute(sql`truncate table audit_events, maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, artwork_revisions, artwork_approval_events,
    evidence_manual_verifications, documents, document_versions, pre_order_references, seven_purchase_orders, film_supply_orders, film_supply_order_lines, film_deliveries,
    filling_orders, filling_order_lines, filling_deliveries, commission_readiness, delivery_confirmations, idempotency_keys, project_assignments, projects, sessions, accounts, users cascade`);
  for (const role of ['admin', 'staff', 'viewer'] as const) {
    await db.insert(users).values({ id: ids[role], username: `fix5_${role}`, passwordHash: 'not-a-login-hash', displayName: `合成FIX5-${role}`, role });
    const { token, tokenHash } = issueToken();
    tokens[role] = token;
    await db.insert(sessions).values({ id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3_600_000) });
  }
  const [c, s, m] = [uuidv7(), uuidv7(), uuidv7()];
  await db.insert(accounts).values([
    { id: c, name: '合成FIX5顧客', role: 'end_customer', externalCode: 'FIX5-C' },
    { id: s, name: '合成FIX5セブン', role: 'seven', externalCode: 'FIX5-S' },
    { id: m, name: '合成FIX5メーカー', role: 'maker', externalCode: 'FIX5-M' }
  ]);
  await db.insert(projects).values({ id: projectId, code: 'FIX5.P', name: '合成FIX5案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'ACTIVE',
    endCustomerAccountId: c, sevenAccountId: s, makerAccountId: m, createdByUserId: ids.admin });
  await db.insert(projectAssignments).values([{ id: uuidv7(), userId: ids.staff, projectId }, { id: uuidv7(), userId: ids.viewer, projectId }]);
  await db.execute(sql`insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id, official_registered_at, verification_status, verified_at, verified_by_user_id)
    values (${sevenPo}, ${projectId}, 'SEVEN-FIX5', ${ids.staff}, '2026-10-01T00:00:00Z', 'verified', '2026-10-01T00:00:00Z', ${ids.admin})`);

  // ---- 取消確認: a cancelled paper after a proven send, not acknowledged
  const ack = async (code: string, cancels: Date[]) => {
    const paper = await addPaper(await addOrder(code, 'MAKER_PO_ACCEPTED'), 'CANCELLED');
    await addEvent(paper, 'SEND_EVIDENCE_REGISTERED', T(3), 'VERIFIED');
    for (const at of cancels) await addEvent(paper, 'MAKER_PO_CANCELLED', at);
  };
  await ack(codes.ackRec, [EXPECT.ackRec]);
  await ack(codes.ackTwice, [T(5, 3), EXPECT.ackTwice]);
  await ack(codes.ackOld, []);
  // ---- 最終受入: a sent paper, no provisional acceptance
  const sent = async (code: string) => addPaper(await addOrder(code, 'MAKER_PO_SENT_MANUALLY'), 'MAKER_PO_SENT_MANUALLY');
  let paper = await sent(codes.finalVerified);
  await addEvent(paper, 'SEND_EVIDENCE_REGISTERED', T(5, 3), 'VERIFIED');
  await addEvent(paper, 'SEND_EVIDENCE_REGISTERED', EXPECT.finalVerified, 'VERIFIED');
  paper = await sent(codes.finalManual);
  const pending = await addEvent(paper, 'SEND_EVIDENCE_REGISTERED', T(6, 3), 'PENDING_MANUAL_VERIFICATION');
  await db.insert(makerPoSendManualVerifications).values({ id: uuidv7(), makerPoEventId: pending, makerPurchaseOrderId: paper, result: 'confirmed', verifierName: '合成', verifiedAt: EXPECT.finalManual, reasonNote: '合成の根拠', recordedByUserId: ids.admin, recordedAt: EXPECT.finalManual });
  await sent(codes.finalOld);
  paper = await sent(codes.finalProvisional);
  await addEvent(paper, 'SEND_EVIDENCE_REGISTERED', T(7, 3), 'VERIFIED');
  await addEvent(paper, 'MAKER_PO_ACCEPT_RECORDED_PROVISIONAL', EXPECT.finalProvisional, 'UNVERIFIED', true);
  // ---- 発注書の作成: MAKER_PO_READY, no live paper
  const ready = async (code: string, entries: Date[]) => {
    const orderId = await addOrder(code, 'MAKER_PO_READY');
    for (const at of entries) await audit(orderId, 'FILM_SUPPLY_ORDER_TRANSITIONED', { status: 'MAKER_PO_READY' }, at);
    return orderId;
  };
  await ready(codes.createRec, [EXPECT.createRec]);
  await ready(codes.createTwice, [T(8, 3), EXPECT.createTwice]);
  await ready(codes.createOld, []);
  const reOrder = await ready(codes.createRecancel, [T(9, 3)]);
  await addEvent(await addPaper(reOrder, 'CANCELLED'), 'MAKER_PO_CANCELLED', EXPECT.createRecancel);
  // ---- 支払条件未定
  const never = await addOrder(codes.termsNever, 'DRAFT', 'undetermined', EXPECT.termsNever);
  await audit(never, 'FILM_SUPPLY_ORDER_CREATED', { paymentTerms: 'undetermined' }, EXPECT.termsNever);
  // created as 前払い, then only the TABLE says 未定 (a migration / a direct write): no record says so
  const sqlOnly = await addOrder(codes.termsSql, 'DRAFT', 'undetermined', T(2));
  await audit(sqlOnly, 'FILM_SUPPLY_ORDER_CREATED', { paymentTerms: 'prepaid' }, T(2));
  // created as 前払い, then set to 未定 through the PATCH: that record's time
  const patched = await addOrder(codes.termsPatch, 'DRAFT', 'undetermined', T(2));
  await audit(patched, 'FILM_SUPPLY_ORDER_CREATED', { paymentTerms: 'prepaid' }, T(2));
  await audit(patched, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', { paymentTerms: 'undetermined' }, EXPECT.termsPatch);
  // back at MAKER_PO_READY after a hold release / a cancellation review's resumption (their own audit actions)
  // released from a hold / resumed from a review into a state OTHER than MAKER_PO_READY: not a coming back to the step, never counted
  const other = await ready(codes.createOtherRelease, [EXPECT.createOtherEntry]);
  await audit(other, 'FILM_SUPPLY_ORDER_HOLD_RELEASED', { status: 'DUAL_APPROVED' }, T(24, 1));
  await audit(other, 'FILM_SUPPLY_ORDER_CANCELLATION_REVIEW_RESOLVED', { status: 'PROOF_READY' }, T(24, 2));
  // an old creation record with no paymentTerms key (before migration 0015's form), and one that wrote null
  const noKey = await addOrder(codes.termsNoKey, 'DRAFT', 'undetermined', T(2));
  await audit(noKey, 'FILM_SUPPLY_ORDER_CREATED', {}, T(2));
  const nullTerms = await addOrder(codes.termsNull, 'DRAFT', 'undetermined', T(2));
  await audit(nullTerms, 'FILM_SUPPLY_ORDER_CREATED', { paymentTerms: null }, T(2));
  const released = await ready(codes.createReleased, [T(8, 3)]);
  await audit(released, 'FILM_SUPPLY_ORDER_HOLD_RELEASED', { status: 'MAKER_PO_READY' }, EXPECT.createReleased);
  const twice = await ready(codes.createBackTwice, [T(8, 4)]);
  await audit(twice, 'FILM_SUPPLY_ORDER_HOLD_RELEASED', { status: 'MAKER_PO_READY' }, T(21, 5));
  await audit(twice, 'FILM_SUPPLY_ORDER_CANCELLATION_REVIEW_RESOLVED', { status: 'MAKER_PO_READY' }, EXPECT.createBackTwice);
  const resolved = await addOrder(codes.createResolved, 'MAKER_PO_READY');
  await audit(resolved, 'FILM_SUPPLY_ORDER_CANCELLATION_REVIEW_RESOLVED', { status: 'MAKER_PO_READY' }, EXPECT.createResolved);
  const back = await addOrder(codes.termsBack, 'DRAFT', 'undetermined', T(2));
  await audit(back, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', { paymentTerms: 'undetermined' }, T(18, 3));
  await audit(back, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', { paymentTerms: 'prepaid' }, T(19, 3));
  await audit(back, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', { paymentTerms: 'undetermined' }, EXPECT.termsBack);
  const old = await addOrder(codes.termsOld, 'DRAFT', 'undetermined', T(2));
  await audit(old, 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED', { paymentTerms: 'prepaid' }, T(18, 3));
}, 180_000);

afterAll(async () => {
  await db.execute(sql`truncate table audit_events, maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, film_supply_order_lines, film_supply_orders, seven_purchase_orders, project_assignments, projects, sessions, accounts, users cascade`);
  await pool.end();
});

interface QueueItem { kind: string; key: string; order: { code: string }; waitingSince: string | null }
interface QueueBody { items: QueueItem[]; blocked: QueueItem[] }
async function queue(who: Role) {
  const response = await app.request('/api/representative-queue', { headers: { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } });
  return { status: response.status, body: (await response.json()) as QueueBody };
}
const since = (items: QueueItem[], code: string, kind: string) => {
  const item = items.find((entry) => entry.order.code === code && entry.kind === kind);
  expect(item, `${kind} ${code}`).toBeDefined();
  return item!.waitingSince === null ? null : new Date(item!.waitingSince).toISOString();
};
const iso = (date: Date) => date.toISOString();

describe('inbox: since when each of the four kinds waits (the time of the record, not of the row\'s last edit)', () => {
  it('取消確認 (cancellation_acknowledgement): the cancellation record — the newest of two — and null without one', async () => {
    const { body } = await queue('admin');
    expect(since(body.items, codes.ackRec, 'cancellation_acknowledgement')).toBe(iso(EXPECT.ackRec));
    expect(since(body.items, codes.ackTwice, 'cancellation_acknowledgement')).toBe(iso(EXPECT.ackTwice));
    expect(since(body.items, codes.ackOld, 'cancellation_acknowledgement')).toBeNull();
  });

  it('最終受入 (maker_po_final_acceptance): the newest proven send (EML check or confirmed manual check); the provisional acceptance when there is one; null without a record', async () => {
    const { body } = await queue('admin');
    expect(since(body.items, codes.finalVerified, 'maker_po_final_acceptance')).toBe(iso(EXPECT.finalVerified));
    expect(since(body.items, codes.finalManual, 'maker_po_final_acceptance')).toBe(iso(EXPECT.finalManual));
    expect(since(body.items, codes.finalProvisional, 'maker_po_final_acceptance')).toBe(iso(EXPECT.finalProvisional));
    expect(since(body.items, codes.finalOld, 'maker_po_final_acceptance')).toBeNull();
  });

  it('発注書の作成 (maker_po_creation): the newest entry into MAKER_PO_READY, or a later cancellation of its paper; null without a record', async () => {
    const { body } = await queue('admin');
    expect(since(body.items, codes.createRec, 'maker_po_creation')).toBe(iso(EXPECT.createRec));
    expect(since(body.items, codes.createTwice, 'maker_po_creation')).toBe(iso(EXPECT.createTwice));
    expect(since(body.items, codes.createRecancel, 'maker_po_creation')).toBe(iso(EXPECT.createRecancel));
    expect(since(body.items, codes.createOld, 'maker_po_creation')).toBeNull();
    // back at MAKER_PO_READY from a hold / a cancellation review: the time of coming back (the newest of two), not the time before the hold
    expect(since(body.items, codes.createReleased, 'maker_po_creation')).toBe(iso(EXPECT.createReleased));
    expect(since(body.items, codes.createBackTwice, 'maker_po_creation')).toBe(iso(EXPECT.createBackTwice));
    expect(since(body.items, codes.createResolved, 'maker_po_creation')).toBe(iso(EXPECT.createResolved));
    // released into DUAL_APPROVED / resumed into PROOF_READY later: those are not a coming back to MAKER_PO_READY — the entry time stays
    expect(since(body.items, codes.createOtherRelease, 'maker_po_creation')).toBe(iso(EXPECT.createOtherEntry));
  });

  it('支払条件未定 (payment_terms_undetermined): the newest record that set it to 未定, the creation time if it was never changed, null if only other changes are on record', async () => {
    const { body } = await queue('admin');
    expect(since(body.blocked, codes.termsNever, 'payment_terms_undetermined')).toBe(iso(EXPECT.termsNever));
    expect(since(body.blocked, codes.termsBack, 'payment_terms_undetermined')).toBe(iso(EXPECT.termsBack));
    expect(since(body.blocked, codes.termsOld, 'payment_terms_undetermined')).toBeNull();
    expect(since(body.blocked, codes.termsSql, 'payment_terms_undetermined')).toBeNull();
    // the creation record has no paymentTerms key / wrote null: it does not say 未定, so no time
    expect(since(body.blocked, codes.termsNoKey, 'payment_terms_undetermined')).toBeNull();
    expect(since(body.blocked, codes.termsNull, 'payment_terms_undetermined')).toBeNull();
    expect(since(body.blocked, codes.termsPatch, 'payment_terms_undetermined')).toBe(iso(EXPECT.termsPatch));
  });

  it('answers every time as an ISO instant (not the driver\'s text)', async () => {
    const { body } = await queue('admin');
    const times = [...body.items, ...body.blocked].filter((item) => item.waitingSince !== null && ['cancellation_acknowledgement', 'maker_po_final_acceptance', 'maker_po_creation', 'payment_terms_undetermined'].includes(item.kind));
    expect(times.length).toBeGreaterThan(8);
    for (const item of times) expect(item.waitingSince, item.key).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  });

  it('never shows the rows\' updated_at (every row was edited on the 25th)', async () => {
    const { body } = await queue('admin');
    const text = JSON.stringify([...body.items, ...body.blocked].filter((item) => ['cancellation_acknowledgement', 'maker_po_final_acceptance', 'maker_po_creation', 'payment_terms_undetermined'].includes(item.kind)).map((item) => item.waitingSince));
    expect(text).not.toContain('2026-11-25');
  });

  it('keeps the visibility: staff and viewer are 403, an anonymous caller 401', async () => {
    expect((await queue('staff')).status).toBe(403);
    expect((await queue('viewer')).status).toBe(403);
    expect((await app.request('/api/representative-queue')).status).toBe(401);
  });

  it('draws 「…から」 only for the items that have a record', async () => {
    signedIn.token = tokens.admin!; signedIn.role = 'admin'; signedIn.id = ids.admin; signedIn.projectId = projectId;
    const { prelude } = await prerenderToNodeStream((await HomeScreen()) as Parameters<typeof prerenderToNodeStream>[0]);
    const chunks: Buffer[] = [];
    for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
    const html = Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
    const rowOf = (code: string) => (html.split('<li class="p1-inbox-item">').find((part) => part.includes(code)) ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    // (the 支払条件未定 rows are in the separate 「止まっている」 list, which draws no time)
    for (const code of [codes.ackRec, codes.finalVerified, codes.createRec]) expect(rowOf(code), code).toContain('JSTから');
    for (const code of [codes.ackOld, codes.finalOld, codes.createOld]) expect(rowOf(code), code).not.toContain('から');
    expect(html).not.toContain('2026/11/25');
  });

  it('asks the database the same number of questions for a few items of each kind and for 90 of each', async () => {
    const countFor = async () => {
      const spy = vi.spyOn(pool, 'query');
      try {
        expect((await queue('admin')).status).toBe(200);
        return spy.mock.calls.length;
      } finally {
        spy.mockRestore();
      }
    };
    const few = await countFor();
    // 90 more of each kind, in single statements
    await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, created_by_user_id, created_at, updated_at)
      select gen_random_uuid(), ${projectId}::uuid, 'FSO-F5-BULK-' || k || '-' || lpad(n::text, 3, '0'),
        (case k when 'ready' then 'MAKER_PO_READY' when 'terms' then 'DRAFT' when 'sent' then 'MAKER_PO_SENT_MANUALLY' else 'MAKER_PO_ACCEPTED' end)::film_supply_order_status,
        ${sevenPo}::uuid, (case k when 'terms' then 'undetermined' else 'on_delivery' end), ${ids.staff}::uuid, timestamptz '2026-11-01 00:00:00+00', timestamptz '2026-11-25 09:00:00+00'
      from unnest(array['ready', 'terms', 'sent', 'cancel']) as k, generate_series(1, 90) as n`);
    await db.execute(sql`insert into maker_purchase_orders (id, film_supply_order_id, snapshot, snapshot_sha256, status, ceo_approved_by_user_id, ceo_approved_at, created_by_user_id, created_at, updated_at)
      select gen_random_uuid(), o.id, '{}'::jsonb, ${HEX('d')}, (case when o.code like 'FSO-F5-BULK-sent-%' then 'MAKER_PO_SENT_MANUALLY' else 'CANCELLED' end)::maker_purchase_order_status,
        case when o.code like 'FSO-F5-BULK-sent-%' then ${ids.admin}::uuid end, case when o.code like 'FSO-F5-BULK-sent-%' then timestamptz '2026-11-02 00:00:00+00' end,
        ${ids.staff}::uuid, timestamptz '2026-11-02 00:00:00+00', timestamptz '2026-11-25 09:00:00+00'
      from film_supply_orders o where o.code like 'FSO-F5-BULK-sent-%' or o.code like 'FSO-F5-BULK-cancel-%'`);
    await db.execute(sql`insert into maker_po_events (id, maker_purchase_order_id, event_type, verification_status, recorded_by_user_id, recorded_at)
      select gen_random_uuid(), m.id, 'SEND_EVIDENCE_REGISTERED', 'VERIFIED', ${ids.staff}::uuid, timestamptz '2026-11-03 00:00:00+00'
      from maker_purchase_orders m join film_supply_orders o on o.id = m.film_supply_order_id where o.code like 'FSO-F5-BULK-%'`);
    const many = await countFor();
    expect(many).toBe(few);
    const { body } = await queue('admin');
    for (const kind of ['maker_po_creation', 'maker_po_final_acceptance', 'cancellation_acknowledgement']) {
      expect(body.items.filter((item) => item.kind === kind).length, kind).toBeGreaterThanOrEqual(90);
    }
    expect(body.blocked.filter((item) => item.kind === 'payment_terms_undetermined').length).toBeGreaterThanOrEqual(90);
  });
});
