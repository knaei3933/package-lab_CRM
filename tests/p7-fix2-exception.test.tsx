import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { orderScreen } from './helpers/project-screen.js';

/**
 * p7/search fix 2 (H-1): an order in an exception state (保留中・変更確認中・取消確認中) keeps the state it left
 * (`lastNormalStatus`), which the progress stepper (済 / 中断 / 現在の手順), the 変更確認からの再開 groups and the
 * "printing has started" count read. The values below are what the code before R06 (bc38c2f) answered for the same
 * real-API flows — the same file runs unchanged on that commit. Real database, real API, the web's own
 * loadWorkspace; the order states are made through the API's transitions, plus audit rows written directly for the
 * states a short flow cannot reach (FILM_IN_PRODUCTION, PROOF_READY).
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-fix2 tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

type Role = 'admin' | 'staff' | 'viewer' | 'auditor';
const ids: Record<Role, string> = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7() };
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
  redirect: () => undefined, usePathname: () => '/p/FIX2.P/o/x',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }), useSearchParams: () => new URLSearchParams()
}));

const { loadWorkspace, orderProgress } = await import('../apps/web/src/lib/project-data.js');
const { printingStartedOrderIds } = await import('../apps/web/src/lib/change-request.js');
const { transitionChoicesFor } = await import('../apps/web/src/lib/transitions.js');
const { holdSummaryText } = await import('../apps/web/src/lib/decision-facts.js');

let counter = 0;
async function post(who: Role, url: string, body: unknown = {}) {
  const response = await app.request(url, { method: 'POST', headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens[who]!}` }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as Record<string, unknown> };
}
async function sevenPo(): Promise<string> {
  const tag = String(++counter).padStart(4, '0');
  const po = await post('staff', `/api/projects/${projectId}/seven-purchase-orders`, { poNumber: `SEVEN-FIX2-${tag}` });
  expect(po.status).toBe(201);
  const id = po.body.id as string;
  expect((await post('staff', `/api/seven-purchase-orders/${id}/verification-checklist`, {
    issuerNameRecorded: true, issuerName: '合成セブン', documentNumberRecorded: true, documentNumber: `PO-FIX2-${tag}`, issueDateRecorded: true, issueDate: '2026-11-15',
    sendingChannelRecorded: true, sendingChannel: '専用ポータル', pastTransactionCompared: true, pastTransactionNote: '様式一致', quoteCompared: true, quoteMatchesPo: true,
    quoteComparisonNote: '一致', tamperHints: '', uncertain: false, confirmationReplyRecorded: false, confirmationReplyNote: '', verificationNote: '合成'
  })).status).toBe(200);
  expect((await post('staff', `/api/seven-purchase-orders/${id}/register-official`, { officialRegisteredAt: '2026-11-14' })).status).toBe(200);
  return id;
}
async function order(poId: string, code: string): Promise<string> {
  const created = await post('staff', `/api/seven-purchase-orders/${poId}/supply-orders`, {
    code, paymentTerms: 'prepaid', lines: [{ lineNumber: 1, description: `合成明細 ${code}`, orderedQuantity: 100, unit: 'sheets' }]
  });
  expect(created.status, code).toBe(201);
  return created.body.id as string;
}
const move = async (who: Role, orderId: string, to: string, extra: Record<string, unknown> = {}) => {
  const result = await post(who, `/api/film-supply-orders/${orderId}/transitions`, { to, ...extra });
  expect(result.status, `${to}: ${JSON.stringify(result.body).slice(0, 160)}`).toBe(200);
};
/** A state the short API flow cannot reach: the order row and its audit row are written as the API would have. */
async function fakeException(code: string, poId: string, from: string, to: string): Promise<string> {
  const orderId = await order(poId, code);
  await db.execute(sql`update film_supply_orders set status = ${to}::film_supply_order_status where id = ${orderId}`);
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at, request_metadata)
    values (${uuidv7()}, ${projectId}, ${ids.staff}, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', ${orderId},
      ${JSON.stringify({ status: from })}::jsonb, ${JSON.stringify({ status: to })}::jsonb, now() + interval '1 second', '{"operation":"film_order:transition"}'::jsonb)`);
  return orderId;
}

/** One more audit row of an order's transition, `seconds` after now (so the newest entry is the one made last). */
async function fakeMove(orderId: string, from: string, to: string, seconds: number) {
  await db.execute(sql`update film_supply_orders set status = ${to}::film_supply_order_status where id = ${orderId}`);
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at, request_metadata)
    values (${uuidv7()}, ${projectId}, ${ids.staff}, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', ${orderId},
      ${JSON.stringify({ status: from })}::jsonb, ${JSON.stringify({ status: to })}::jsonb, now() + ${seconds} * interval '1 second', '{"operation":"film_order:transition"}'::jsonb)`);
}
/** Old data: an order in an exception state whose entry has NO audit row (a state the API's flows cannot leave behind). */
async function noTrail(code: string, poId: string, to: string, reason: string | null): Promise<string> {
  const orderId = await order(poId, code);
  await db.execute(sql`update film_supply_orders set status = ${to}::film_supply_order_status, hold_reason = ${reason} where id = ${orderId}`);
  return orderId;
}

const codes = { reholdProof: 'FSO-FIX2-REHOLD-PROOF', noTrailHold: 'FSO-FIX2-NOTRAIL-HOLD', noTrailReview: 'FSO-FIX2-NOTRAIL-REVIEW', hold: 'FSO-FIX2-HOLD', review: 'FSO-FIX2-REVIEW', cancel: 'FSO-FIX2-CANCEL', rehold: 'FSO-FIX2-REHOLD', printHold: 'FSO-FIX2-PRINT-HOLD', proofReview: 'FSO-FIX2-PROOF-REVIEW', plain: 'FSO-FIX2-PLAIN' };
const orderIds: Record<string, string> = {};

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'fix2-'));
  app = createApp({ db });
  await db.execute(sql`truncate table audit_events, maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, artwork_revisions, artwork_approval_events,
    evidence_manual_verifications, documents, document_versions, pre_order_references, seven_purchase_orders, film_supply_orders, film_supply_order_lines, film_deliveries,
    filling_orders, filling_order_lines, filling_deliveries, commission_readiness, delivery_confirmations, idempotency_keys, project_assignments, projects, sessions, accounts, users cascade`);
  for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
    await db.insert(users).values({ id: ids[role], username: `fix2_${role}`, passwordHash: 'not-a-login-hash', displayName: `合成FIX2-${role}`, role });
    const { token, tokenHash } = issueToken();
    tokens[role] = token;
    await db.insert(sessions).values({ id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3_600_000) });
  }
  const [c, s, m] = [uuidv7(), uuidv7(), uuidv7()];
  await db.insert(accounts).values([
    { id: c, name: '合成FIX2顧客', role: 'end_customer', externalCode: 'FIX2-C' },
    { id: s, name: '合成FIX2セブン', role: 'seven', externalCode: 'FIX2-S' },
    { id: m, name: '合成FIX2メーカー', role: 'maker', externalCode: 'FIX2-M' }
  ]);
  await db.insert(projects).values({ id: projectId, code: 'FIX2.P', name: '合成FIX2案件', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'DRAFT',
    endCustomerAccountId: c, sevenAccountId: s, makerAccountId: m, createdByUserId: ids.admin });
  await db.insert(projectAssignments).values((['staff', 'viewer', 'auditor'] as const).map((role) => ({ id: uuidv7(), userId: ids[role], projectId })));
  const po = await sevenPo();
  orderIds.plain = await order(po, codes.plain);
  await move('staff', orderIds.plain, 'ARTWORK_RECEIVED');
  // real flows through the API
  orderIds.hold = await order(po, codes.hold);
  await move('staff', orderIds.hold, 'ARTWORK_RECEIVED');
  await move('staff', orderIds.hold, 'ON_HOLD', { holdReason: '合成の保留理由FIX2' });
  orderIds.review = await order(po, codes.review);
  await move('staff', orderIds.review, 'ARTWORK_RECEIVED');
  await move('staff', orderIds.review, 'CHANGE_REVIEW');
  orderIds.cancel = await order(po, codes.cancel);
  await move('staff', orderIds.cancel, 'ARTWORK_RECEIVED');
  await move('admin', orderIds.cancel, 'CANCELLATION_REVIEW');
  orderIds.rehold = await order(po, codes.rehold);
  await move('staff', orderIds.rehold, 'ARTWORK_RECEIVED');
  await move('staff', orderIds.rehold, 'ON_HOLD', { holdReason: '一回目FIX2' });
  expect((await post('admin', `/api/film-supply-orders/${orderIds.rehold}/hold-release`, { reason: '合成解除', resumeStatus: 'ARTWORK_RECEIVED' })).status).toBe(200);
  await move('admin', orderIds.rehold, 'ON_HOLD', { holdReason: '二回目FIX2' });
  // states the short flow cannot reach
  orderIds.printHold = await fakeException(codes.printHold, po, 'FILM_IN_PRODUCTION', 'ON_HOLD');
  orderIds.proofReview = await fakeException(codes.proofReview, po, 'PROOF_READY', 'CHANGE_REVIEW');
  // held from ARTWORK_RECEIVED, released, moved on to PROOF_READY, held again: the state left is the NEWEST entry's (PROOF_READY)
  orderIds.reholdProof = await order(po, codes.reholdProof);
  await move('staff', orderIds.reholdProof, 'ARTWORK_RECEIVED');
  await move('staff', orderIds.reholdProof, 'ON_HOLD', { holdReason: '一回目FIX2-PROOF' });
  expect((await post('admin', `/api/film-supply-orders/${orderIds.reholdProof}/hold-release`, { reason: '合成解除', resumeStatus: 'ARTWORK_RECEIVED' })).status).toBe(200);
  await fakeMove(orderIds.reholdProof, 'ARTWORK_RECEIVED', 'PROOF_READY', 2);
  await fakeMove(orderIds.reholdProof, 'PROOF_READY', 'ON_HOLD', 3);
  orderIds.noTrailHold = await noTrail(codes.noTrailHold, po, 'ON_HOLD', '古い保留の理由');
  orderIds.noTrailReview = await noTrail(codes.noTrailReview, po, 'CHANGE_REVIEW', null);
}, 180_000);

afterAll(async () => { await pool.end(); });

async function workspaceAs(role: Role) {
  signedIn.token = tokens[role]!; signedIn.role = role; signedIn.id = ids[role]; signedIn.projectId = projectId;
  const workspace = await loadWorkspace(projectId);
  expect(workspace.error).toBeNull();
  return new Map(workspace.filmOrders.map((entry) => [entry.code, entry]));
}

describe('exception orders keep the state they left (every role reads it as the audit history allows)', () => {
  const EXPECTED: Record<string, string> = {
    [codes.hold]: 'ARTWORK_RECEIVED', [codes.review]: 'ARTWORK_RECEIVED', [codes.cancel]: 'ARTWORK_RECEIVED', [codes.rehold]: 'ARTWORK_RECEIVED',
    [codes.printHold]: 'FILM_IN_PRODUCTION', [codes.proofReview]: 'PROOF_READY', [codes.reholdProof]: 'PROOF_READY'
  };
  for (const role of ['admin', 'staff', 'viewer', 'auditor'] as const) {
    it(`${role}: lastNormalStatus and the stepper's 中断 mark of every exception order`, async () => {
      const orders = await workspaceAs(role);
      for (const [code, left] of Object.entries(EXPECTED)) {
        const found = orders.get(code)!;
        expect(found.lastNormalStatus, `${role} ${code}`).toBe(left);
        const progress = orderProgress(found);
        expect(progress.phase, code).toBe('exception');
        expect(progress.interruptedStep, code).not.toBeNull();
        expect(progress.marks.includes('interrupted'), code).toBe(true);
      }
      // a normal order is untouched
      expect(orders.get(codes.plain)!.lastNormalStatus).toBe('ARTWORK_RECEIVED');
      expect(orderProgress(orders.get(codes.plain)!).phase).toBe('active');
    });
  }

  it('the stepper marks the steps before the interruption 済 and the interrupted step 中断', async () => {
    const orders = await workspaceAs('staff');
    const printing = orderProgress(orders.get(codes.printHold)!);
    const early = orderProgress(orders.get(codes.hold)!);
    expect(printing.interruptedStep).toBeGreaterThan(early.interruptedStep!);
    expect(printing.marks.filter((mark) => mark === 'done').length).toBeGreaterThan(early.marks.filter((mark) => mark === 'done').length);
    expect(early.marks.filter((mark) => mark === 'interrupted')).toHaveLength(1);
  });

  it('the 変更確認からの再開 choices split by the state left: ahead of it sits under 先の段階へ進める（注意）', async () => {
    const orders = await workspaceAs('admin');
    const label = (key: string) => key;
    const fromArtwork = transitionChoicesFor('CHANGE_REVIEW', label, orders.get(codes.review)!.lastNormalStatus).choices;
    const fromProof = transitionChoicesFor('CHANGE_REVIEW', label, orders.get(codes.proofReview)!.lastNormalStatus).choices;
    const unknown = transitionChoicesFor('CHANGE_REVIEW', label, null).choices;
    const groups = (choices: Array<{ group?: string }>) => new Set(choices.map((choice) => choice.group));
    // left at PROOF_READY: APPROVAL_PENDING is a jump forward, the state left comes first among the rest
    expect(fromProof.find((choice) => choice.value === 'APPROVAL_PENDING')?.group).toBe('先の段階へ進める（注意）');
    expect(fromProof.find((choice) => choice.value === 'ARTWORK_RECEIVED')?.group).not.toBe('先の段階へ進める（注意）');
    // left at ARTWORK_RECEIVED: PROOF_READY is already a step ahead
    expect(fromArtwork.find((choice) => choice.value === 'PROOF_READY')?.group).toBe('先の段階へ進める（注意）');
    // the same list for an unknown origin has no 先の段階 group at all (what the lost value used to produce)
    expect(groups(unknown).has('先の段階へ進める（注意）')).toBe(false);
    expect(groups(fromProof).has('先の段階へ進める（注意）')).toBe(true);
  });

  it('printing counts as started for a hold that left FILM_IN_PRODUCTION, and for nothing else here', async () => {
    const orders = await workspaceAs('admin');
    const started = printingStartedOrderIds([...orders.values()]);
    expect(started).toEqual([orderIds.printHold]);
  });

  it('keeps the hold facts: the reason (representative only) and who held it last', async () => {
    const admin = await workspaceAs('admin');
    expect(admin.get(codes.hold)!.hold).toMatchObject({ reason: '合成の保留理由FIX2', reasonHidden: false, actorName: '合成FIX2-staff' });
    expect(admin.get(codes.rehold)!.hold).toMatchObject({ reason: '二回目FIX2', actorName: '合成FIX2-admin' });
    const staff = await workspaceAs('staff');
    expect(staff.get(codes.hold)!.hold).toMatchObject({ reason: null, reasonHidden: true });
  });
});


describe('the transition row of an exception order, as GET /records answers it (fix 3, X6)', () => {
  const answer = async (who: Role) => {
    const response = await app.request(`/api/projects/${projectId}/records`, { headers: { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } });
    expect(response.status).toBe(200);
    return (await response.json() as { events: Array<{ action: string; entityType: string; entityId: string; occurredAt?: string | null; actor?: unknown; beforeState?: { status?: string } | null; afterState?: { status?: string } | null }> }).events;
  };
  const transitionOf = (events: Awaited<ReturnType<typeof answer>>, orderId: string) =>
    events.find((event) => event.entityType === 'film_supply_order' && event.entityId === orderId && event.action === 'FILM_SUPPLY_ORDER_TRANSITIONED');

  for (const who of ['admin', 'staff', 'viewer', 'auditor'] as const) {
    it(`${who}: says the state the order is IN (after) and the state it left (before) for each exception state`, async () => {
      const events = await answer(who);
      const expected: Array<[string, string, string]> = [
        [orderIds.hold!, 'ON_HOLD', 'ARTWORK_RECEIVED'], [orderIds.review!, 'CHANGE_REVIEW', 'ARTWORK_RECEIVED'],
        [orderIds.cancel!, 'CANCELLATION_REVIEW', 'ARTWORK_RECEIVED'], [orderIds.printHold!, 'ON_HOLD', 'FILM_IN_PRODUCTION'],
        [orderIds.proofReview!, 'CHANGE_REVIEW', 'PROOF_READY'], [orderIds.reholdProof!, 'ON_HOLD', 'PROOF_READY']
      ];
      for (const [orderId, now, left] of expected) {
        const row = transitionOf(events, orderId);
        expect(row?.afterState?.status, `${who} after ${orderId}`).toBe(now);
        expect(row?.beforeState?.status, `${who} before ${orderId}`).toBe(left);
      }
      // a normal order has no transition row at all
      expect(transitionOf(events, orderIds.plain!)).toBeUndefined();
    });
  }
});

describe('an exception order with no audit row of its entry (old data): no time, no person, no guess (fix 3, A3-L2)', () => {
  it('the API leaves occurredAt and the actor out, and gives no origin; an order WITH rows keeps its time and person', async () => {
    const response = await app.request(`/api/projects/${projectId}/records`, { headers: { cookie: `${SESSION_COOKIE}=${tokens.admin!}` } });
    const events = (await response.json() as { events: Array<{ action: string; entityId: string; occurredAt: string | null; actor: { displayName: string } | null; beforeState?: unknown; afterState: { holdReason?: string | null } }> }).events;
    const of = (orderId: string) => events.find((event) => event.entityId === orderId && event.action === 'FILM_SUPPLY_ORDER_TRANSITIONED')!;
    for (const orderId of [orderIds.noTrailHold!, orderIds.noTrailReview!]) {
      expect(of(orderId).occurredAt).toBeNull();
      expect(of(orderId).actor).toBeNull();
      expect(of(orderId).beforeState ?? null).toBeNull();
    }
    expect(of(orderIds.noTrailHold!).afterState.holdReason).toBe('古い保留の理由');
    expect(typeof of(orderIds.hold!).occurredAt).toBe('string');
    expect(of(orderIds.hold!).actor?.displayName).toBe('合成FIX2-staff');
  });

  it('the web keeps the reason but shows no time: hold.at is null and the summary has no 「…に保留」', async () => {
    const admin = await workspaceAs('admin');
    const old = admin.get(codes.noTrailHold)!;
    expect(old.hold).toMatchObject({ reason: '古い保留の理由', actorName: null, at: null });
    expect(old.lastNormalStatus).toBeNull();
    expect(holdSummaryText(old.hold!)).toBe('保留の理由: 古い保留の理由');
    const known = admin.get(codes.hold)!;
    expect(known.hold?.at).toEqual(expect.any(String));
    expect(holdSummaryText(known.hold!)).toMatch(/合成FIX2-staff が .* JST に保留）$/);
  });

  it('the order screen of such an order shows the reason and no hold time; the screen of an order with a row shows both', async () => {
    const render = async (code: string) => {
      signedIn.token = tokens.admin!; signedIn.role = 'admin'; signedIn.id = ids.admin; signedIn.projectId = projectId;
      const { prelude } = await prerenderToNodeStream((await orderScreen(code)()) as Parameters<typeof prerenderToNodeStream>[0]);
      const chunks: Buffer[] = [];
      for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
      return Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    };
    const old = await render(codes.noTrailHold);
    expect(old).toContain('保留の理由: 古い保留の理由');
    expect(old).not.toMatch(/JST に保留/);
    const known = await render(codes.hold);
    expect(known).toMatch(/保留の理由: 合成の保留理由FIX2（合成FIX2-staff が .* JST に保留）/);
  });
});
