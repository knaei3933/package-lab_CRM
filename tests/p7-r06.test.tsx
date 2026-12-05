import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import {
  accounts, artworkApprovalEvents, artworkRevisions, createDatabase, deliveryConfirmations, documents, documentVersions,
  filmDeliveries, makerPoEvents, makerPoSendManualVerifications, makerPurchaseOrders, projectAssignments, projects,
  sessions, users, uuidv7
} from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { STAFF_VISIBLE_STATE_KEYS, VIEWER_VISIBLE_STATE_KEYS } from '../apps/web/src/lib/redaction.js';

/**
 * p7/search R06: a project's orders, lines, documents, approvals, deliveries and maker-paper decisions are
 * read from their tables, not from the first 500 / 200 audit rows. One project holds 120 film orders and
 * 600+ audit rows of EVERY entity type written long before the real rows (so an audit window would be full
 * of them and show none of the real records), on the real database, through the real API and the web's own
 * callApi and screens.
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p7-r06 tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);
const app = createApp({ db });

type Who = 'admin' | 'staff' | 'viewer' | 'auditor' | 'outsider';
const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(), outsider: uuidv7(),
  cust: uuidv7(), seven: uuidv7(), maker: uuidv7(), cust2: uuidv7(), seven2: uuidv7(), maker2: uuidv7(),
  project: uuidv7(), capProject: uuidv7(), goneProject: uuidv7(), sevenPo: uuidv7(), capSevenPo: uuidv7()
};
const tokens: Partial<Record<Who, string>> = {};
const ORDER_COUNT = 120;
const BIG = 60;
const EVENT_COUNT = 250;
const DECISION_COUNT = 230;
const orderCode = (n: number) => `FSO-R06-${String(n).padStart(3, '0')}`;
const cap = { quoteDoc: '', quoteVersion: '', paper: '', event: '', sevenDoc: '', fillingDoc: '' };
const closed = { order: '', paper: '', event: '' };
const big = { revision2: '', order: '', line: '', docA: '', docB: '', versionA1: '', versionA2: '', versionB: '', revision: '', approval: '', delivery: '', paper: '', events: [] as string[], newestDecisionEvent: '' };
const jar = vi.hoisted(() => ({ session: '' as string | null, project: '' as string | null }));
const seen = vi.hoisted(() => ({ urls: [] as string[] }));
vi.mock('next/headers', () => ({
  cookies: async () => ({
    get: (name: string) => {
      const value = name === 'kanei_mvp_session' ? jar.session : name === 'kanei_web_project' ? jar.project : null;
      return value ? { name, value } : undefined;
    },
    set: () => undefined
  })
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', () => ({
  redirect: () => undefined, usePathname: () => '/p/R06.MAIN/o/x',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }), useSearchParams: () => new URLSearchParams()
}));
const api = await import('../apps/web/src/lib/api.js');
const data = await import('../apps/web/src/lib/project-data.js');
const makerData = await import('../apps/web/src/lib/maker-po-data.js');
const { OrderDetailScreen } = await import('../apps/web/src/screens/OrderDetailScreen.js');
const { OrdersScreen } = await import('../apps/web/src/screens/OrdersScreen.js');
const { RecordsTruncatedNote } = await import('../apps/web/src/components/RecordsTruncatedNote.js');

async function render(node: unknown): Promise<string> {
  const { prelude } = await prerenderToNodeStream(node as Parameters<typeof prerenderToNodeStream>[0]);
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
}
const visible = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const signIn = (who: Who) => { jar.session = tokens[who]!; jar.project = ids.project; };

interface RecordEvent { id: string; action: string; entityType: string; entityId: string; occurredAt?: string; actor?: { id: string; displayName: string } | null; afterState?: Record<string, unknown> | null }
interface RecordsAnswer { projectId: string; truncated: string[]; count: number; events: RecordEvent[] }
async function records(who: Who | null, projectId: string = ids.project) {
  const response = await app.request(`/api/projects/${projectId}/records`, { headers: who ? { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } : {} });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) as RecordsAnswer & { code?: string } };
}
const ofType = (answer: RecordsAnswer, type: string) => answer.events.filter((event) => event.entityType === type);

async function insertUser(userId: string, who: Who) {
  const role = (who === 'outsider' ? 'viewer' : who) as 'admin' | 'staff' | 'viewer' | 'auditor';
  await db.insert(users).values({ id: userId, username: `r06_${who}`, passwordHash: 'not-a-login-hash', displayName: `合成R06-${who}`, role });
  const { token, tokenHash } = issueToken();
  tokens[who] = token;
  await db.insert(sessions).values({ id: uuidv7(), userId, tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3_600_000) });
}

const TRUNCATE = sql`truncate table audit_events, maker_po_events, maker_po_send_manual_verifications,
  maker_purchase_orders, artwork_revisions, artwork_approval_events, evidence_manual_verifications, documents,
  document_versions, pre_order_references, seven_purchase_orders, film_supply_orders, film_supply_order_lines,
  film_deliveries, filling_orders, filling_order_lines, filling_deliveries, commission_readiness,
  delivery_confirmations, idempotency_keys, project_assignments, projects, sessions, accounts, users cascade`;

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-r06-'));
  await db.execute(TRUNCATE);
  for (const who of ['admin', 'staff', 'viewer', 'auditor', 'outsider'] as const) await insertUser(ids[who], who);
  await db.insert(accounts).values([
    { id: ids.cust, name: '合成R06顧客', role: 'end_customer', externalCode: 'R06-C' },
    { id: ids.seven, name: '合成R06セブン', role: 'seven', externalCode: 'R06-S' },
    { id: ids.maker, name: '合成R06メーカー', role: 'maker', externalCode: 'R06-M' },
    { id: ids.cust2, name: '合成R06顧客2', role: 'end_customer', externalCode: 'R06-C2' },
    { id: ids.seven2, name: '合成R06セブン2', role: 'seven', externalCode: 'R06-S2' },
    { id: ids.maker2, name: '合成R06メーカー2', role: 'maker', externalCode: 'R06-M2' }
  ]);
  const base = { businessUnit: 'F1' as const, route: 'F1' as const, leadSource: 'KANEI', createdByUserId: ids.admin };
  await db.insert(projects).values([
    { ...base, id: ids.project, code: 'R06.MAIN', name: '合成R06案件', status: 'ACTIVE', endCustomerAccountId: ids.cust, sevenAccountId: ids.seven, makerAccountId: ids.maker },
    { ...base, id: ids.capProject, code: 'R06.CAP', name: '合成R06上限', status: 'ACTIVE', endCustomerAccountId: ids.cust2, sevenAccountId: ids.seven2, makerAccountId: ids.maker2 }
  ]);
  await db.insert(projectAssignments).values(
    [ids.staff, ids.viewer, ids.auditor].flatMap((userId) => [ids.project, ids.capProject].map((projectId) => ({ id: uuidv7(), userId, projectId })))
  );
  await db.execute(sql`insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id, official_registered_at, verification_status, verified_at, verified_by_user_id)
    values (${ids.sevenPo}, ${ids.project}, 'SEVEN-R06', ${ids.staff}, '2026-10-01T00:00:00Z', 'verified', '2026-10-01T00:00:00Z', ${ids.admin}),
           (${ids.capSevenPo}, ${ids.capProject}, 'SEVEN-R06-CAP', ${ids.staff}, null, 'unverified', null, null)`);
  // 120 orders one minute apart, one 10-sheet line each; the newest is on hold with a reason.
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, hold_reason, created_by_user_id, created_at, updated_at)
    select gen_random_uuid(), ${ids.project}::uuid, 'FSO-R06-' || lpad(n::text, 3, '0'),
      (case when n = ${ORDER_COUNT} then 'ON_HOLD' else 'DRAFT' end)::film_supply_order_status, ${ids.sevenPo}::uuid, 'on_delivery',
      case when n = ${ORDER_COUNT} then '合成の保留理由' else null end, ${ids.staff}::uuid,
      timestamptz '2026-11-01 00:00:00+00' + n * interval '1 minute', timestamptz '2026-11-01 00:00:00+00' + n * interval '1 minute'
    from generate_series(1, ${ORDER_COUNT}) as n`);
  await db.execute(sql`insert into film_supply_order_lines (id, film_supply_order_id, line_number, description, ordered_quantity, unit, created_at, updated_at)
    select gen_random_uuid(), o.id, 1, '合成明細-' || o.code, 10, 'sheets', o.created_at, o.created_at from film_supply_orders o where o.project_id = ${ids.project}`);
  const { rows: bigRows } = await db.execute(sql`select o.id as oid, l.id as lid from film_supply_orders o join film_supply_order_lines l on l.film_supply_order_id = o.id where o.code = ${orderCode(BIG)}`);
  big.order = String(bigRows[0]!.oid); big.line = String(bigRows[0]!.lid);
  big.docA = uuidv7(); big.docB = uuidv7(); big.versionA1 = uuidv7(); big.versionA2 = uuidv7(); big.versionB = uuidv7();
  big.revision = uuidv7(); big.approval = uuidv7(); big.delivery = uuidv7(); big.paper = uuidv7();
  const at = new Date('2026-11-02T00:00:00Z');
  await db.insert(documents).values([
    { id: big.docA, projectId: ids.project, documentType: 'proof', issuerEntity: 'kanei', originalFilename: '校正ゲラR06.pdf', sevenPurchaseOrderId: ids.sevenPo, filmSupplyOrderId: big.order, designKey: 'D1', createdByUserId: ids.staff, createdAt: at, updatedAt: at },
    { id: big.docB, projectId: ids.project, documentType: 'approval_evidence', issuerEntity: 'customer_generated', originalFilename: '承認メールR06.eml', sevenPurchaseOrderId: ids.sevenPo, filmSupplyOrderId: big.order, designKey: 'D1', createdByUserId: ids.staff, createdAt: at, updatedAt: at }
  ]);
  const hex = (digit: string) => digit.repeat(64);
  await db.insert(documentVersions).values([
    { id: big.versionA1, documentId: big.docA, versionNumber: 1, sha256: hex('a'), byteSize: 10, storagePath: 'r06/a1', originalFilename: '校正ゲラR06.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: at },
    { id: big.versionA2, documentId: big.docA, versionNumber: 2, sha256: hex('b'), byteSize: 11, storagePath: 'r06/a2', originalFilename: '校正ゲラR06-v2.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: new Date(at.getTime() + 60_000) },
    { id: big.versionB, documentId: big.docB, versionNumber: 1, sha256: hex('c'), byteSize: 12, storagePath: 'r06/b1', originalFilename: '承認メールR06.eml', declaredMimeType: 'message/rfc822', detectedMimeType: 'message/rfc822', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: at }
  ]);
  await db.insert(artworkRevisions).values({ id: big.revision, filmSupplyOrderId: big.order, designKey: 'D1', revisionNo: 1, fileDocumentVersionId: big.versionA2, createdByUserId: ids.staff, createdAt: new Date(at.getTime() + 120_000) });
  big.revision2 = uuidv7();
  await db.insert(artworkRevisions).values({ id: big.revision2, filmSupplyOrderId: big.order, designKey: 'D1', revisionNo: 2, fileDocumentVersionId: big.versionA2, createdByUserId: ids.staff, createdAt: new Date(at.getTime() + 400_000) });
  await db.insert(artworkApprovalEvents).values({
    id: big.approval, artworkRevisionId: big.revision, organization: 'customer', decision: 'APPROVE', recordedByUserId: ids.staff,
    evidenceDocumentVersionId: big.versionB, evidenceSource: 'email', eventTime: new Date(at.getTime() + 180_000), recordedAt: new Date(at.getTime() + 180_000),
    approvedFileSha256: hex('b')
  });
  await db.insert(filmDeliveries).values({ id: big.delivery, filmSupplyOrderId: big.order, filmSupplyOrderLineId: big.line, unit: 'sheets', deliveredQuantity: '4', deliverySequence: 1, deliveredAt: new Date(at.getTime() + 240_000), note: '合成納品', createdAt: new Date(at.getTime() + 240_000) });
  await db.insert(deliveryConfirmations).values({ id: uuidv7(), deliveryKind: 'film', filmDeliveryId: big.delivery, evidenceDocumentVersionId: big.versionB, confirmedByUserId: ids.admin, confirmedAt: new Date(at.getTime() + 300_000) });
  await db.insert(makerPurchaseOrders).values({
    id: big.paper, filmSupplyOrderId: big.order, snapshot: {}, snapshotSha256: hex('d'), status: 'MAKER_PO_SENT_MANUALLY',
    ceoApprovedByUserId: ids.admin, ceoApprovedAt: at, createdByUserId: ids.staff, createdAt: at, updatedAt: at
  } as typeof makerPurchaseOrders.$inferInsert);
  // Who held the newest order, and when: one audit row (history), the reason is the order row's own column.
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
    select gen_random_uuid(), ${ids.project}::uuid, ${ids.admin}::uuid, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', o.id::text,
      '{"status":"DRAFT"}'::jsonb, '{"status":"ON_HOLD"}'::jsonb, timestamptz '2026-11-05 03:00:00+00' from film_supply_orders o where o.code = ${orderCode(ORDER_COUNT)}`);
  // an OLDER hold of the same order by another person: the newest one (the representative's) is the answer
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
    select gen_random_uuid(), ${ids.project}::uuid, ${ids.staff}::uuid, 'FILM_SUPPLY_ORDER_TRANSITIONED', 'film_supply_order', o.id::text,
      '{"status":"DRAFT"}'::jsonb, '{"status":"ON_HOLD"}'::jsonb, timestamptz '2026-11-04 03:00:00+00' from film_supply_orders o where o.code = ${orderCode(ORDER_COUNT)}`);
  // Order 61: a cancelled maker paper whose one send was confirmed by the representative (a decision row, no audit row).
  const { rows: closedRows } = await db.execute(sql`select id from film_supply_orders where code = ${orderCode(BIG + 1)}`);
  closed.order = String(closedRows[0]!.id); closed.paper = uuidv7(); closed.event = uuidv7(new Date(at.getTime() + 500));
  await db.insert(makerPurchaseOrders).values({ id: closed.paper, filmSupplyOrderId: closed.order, snapshot: {}, snapshotSha256: hex('e'), status: 'CANCELLED', createdByUserId: ids.staff, createdAt: at, updatedAt: at } as typeof makerPurchaseOrders.$inferInsert);
  await db.insert(makerPoEvents).values({ id: closed.event, makerPurchaseOrderId: closed.paper, eventType: 'SEND_EVIDENCE_REGISTERED', verificationStatus: 'PENDING_MANUAL_VERIFICATION', recordedByUserId: ids.staff, recordedAt: at });
  await db.insert(makerPoSendManualVerifications).values({ id: uuidv7(), makerPoEventId: closed.event, makerPurchaseOrderId: closed.paper, result: 'confirmed', verifierName: '合成確認者', verifiedAt: at, reasonNote: '合成の根拠', recordedByUserId: ids.admin, recordedAt: at });
  // 250 maker-paper events, 230 of them settled by a recorded decision: more than the old 200-row window held.
  for (let index = 1; index <= EVENT_COUNT; index += 1) big.events.push(uuidv7(new Date(at.getTime() + index * 1000)));
  await db.insert(makerPoEvents).values(big.events.map((eventId, index) => ({
    id: eventId, makerPurchaseOrderId: big.paper, eventType: 'SEND_EVIDENCE_REGISTERED' as const,
    verificationStatus: 'PENDING_MANUAL_VERIFICATION' as const, recordedByUserId: ids.staff, recordedAt: new Date(at.getTime() + (index + 1) * 1000)
  })));
  await db.insert(makerPoSendManualVerifications).values(big.events.slice(0, DECISION_COUNT).map((eventId, index) => ({
    id: uuidv7(), makerPoEventId: eventId, makerPurchaseOrderId: big.paper, result: 'confirmed', verifierName: '合成確認者', verifiedAt: at,
    reasonNote: `合成の根拠${index + 1}`, recordedByUserId: ids.admin, recordedAt: new Date(at.getTime() + (index + 1) * 1000)
  })));
  big.newestDecisionEvent = big.events[DECISION_COUNT - 1]!;
  // 650 audit rows of every entity type, all OLDER than the real rows: an oldest-first 500-row window is only these.
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at)
    select gen_random_uuid(), ${ids.project}::uuid, ${ids.admin}::uuid, 'JUNK_' || t, t, gen_random_uuid()::text, '{}'::jsonb,
      timestamptz '2025-01-01 00:00:00+00' + n * interval '1 second'
    from unnest(array['film_supply_order','film_supply_order_line','filling_order','seven_purchase_order','document','document_version',
      'artwork_revision','artwork_approval_event','film_delivery','delivery_confirmation','commission_readiness','maker_po_event']) as t,
      generate_series(1, 650) as n`);
  // A second project: one order with more lines than the per-type cap.
  const capOrder = uuidv7();
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, created_by_user_id)
    values (${capOrder}, ${ids.capProject}, 'FSO-R06-CAP', 'DRAFT', ${ids.capSevenPo}, 'on_delivery', ${ids.staff})`);
  await db.execute(sql`insert into film_supply_order_lines (id, film_supply_order_id, line_number, description, ordered_quantity, unit)
    select gen_random_uuid(), ${capOrder}::uuid, n, 'cap', 1, 'sheets' from generate_series(1, 2001) as n`);
  // Rows of EVERY kind in the second project too (and none of them may show in the main project's answer):
  // a quote document with a price in its file name, a settled send, a readiness evaluation, a cancellation flag.
  cap.quoteDoc = uuidv7(); cap.quoteVersion = uuidv7(); cap.paper = uuidv7(); cap.event = uuidv7();
  const capAt = new Date('2026-11-03T00:00:00Z');
  await db.insert(documents).values({ id: cap.quoteDoc, projectId: ids.capProject, documentType: 'film_quote_kanei', issuerEntity: 'kanei', originalFilename: '見積_単価4321円.pdf', createdByUserId: ids.staff, createdAt: capAt, updatedAt: capAt });
  await db.insert(documentVersions).values({ id: cap.quoteVersion, documentId: cap.quoteDoc, versionNumber: 1, sha256: 'f'.repeat(64), byteSize: 9, storagePath: 'r06/q1', originalFilename: '見積_単価4321円.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: capAt });
  // The other two document types whose file name the auditor must not read (a seven PO, a filling quote).
  cap.sevenDoc = uuidv7(); cap.fillingDoc = uuidv7();
  await db.insert(documents).values([
    { id: cap.sevenDoc, projectId: ids.capProject, documentType: 'seven_po', issuerEntity: 'seven', originalFilename: 'セブン発注書_7777円.pdf', createdByUserId: ids.staff, createdAt: capAt, updatedAt: capAt },
    { id: cap.fillingDoc, projectId: ids.capProject, documentType: 'filling_quote_seven', issuerEntity: 'seven', originalFilename: '充填見積_8888円.pdf', createdByUserId: ids.staff, createdAt: capAt, updatedAt: capAt }
  ]);
  await db.insert(documentVersions).values([
    { id: uuidv7(), documentId: cap.sevenDoc, versionNumber: 1, sha256: '1'.repeat(64), byteSize: 9, storagePath: 'r06/s1', originalFilename: 'セブン発注書_7777円.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: capAt },
    { id: uuidv7(), documentId: cap.fillingDoc, versionNumber: 1, sha256: '2'.repeat(64), byteSize: 9, storagePath: 'r06/f1', originalFilename: '充填見積_8888円.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: capAt }
  ]);
  // a SECOND version of the quote (its own file name with a price): the auditor must not read this name either
  await db.insert(documentVersions).values({ id: uuidv7(), documentId: cap.quoteDoc, versionNumber: 2, sha256: '3'.repeat(64), byteSize: 9, storagePath: 'r06/q2', originalFilename: '見積_改訂_単価5432円.pdf', declaredMimeType: 'application/pdf', detectedMimeType: 'application/pdf', sizeCheckPassed: true, typeCheckPassed: true, createdByUserId: ids.staff, createdAt: new Date(capAt.getTime() + 60_000) });
  await db.insert(makerPurchaseOrders).values({ id: cap.paper, filmSupplyOrderId: capOrder, snapshot: {}, snapshotSha256: 'e'.repeat(64), status: 'CANCELLED', createdByUserId: ids.staff, createdAt: capAt, updatedAt: capAt } as typeof makerPurchaseOrders.$inferInsert);
  await db.insert(makerPoEvents).values({ id: cap.event, makerPurchaseOrderId: cap.paper, eventType: 'SEND_EVIDENCE_REGISTERED', verificationStatus: 'PENDING_MANUAL_VERIFICATION', recordedByUserId: ids.staff, recordedAt: capAt });
  await db.insert(makerPoSendManualVerifications).values({ id: uuidv7(), makerPoEventId: cap.event, makerPurchaseOrderId: cap.paper, result: 'confirmed', verifierName: '合成確認者CAP', verifiedAt: capAt, reasonNote: 'cap の根拠', recordedByUserId: ids.admin, recordedAt: capAt });
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at) values
    (${uuidv7()}, ${ids.capProject}, ${ids.admin}, 'COMMISSION_READINESS_EVALUATED', 'commission_readiness', ${ids.capProject}::text, '{"readinessState":"MISSING_DATA","isReady":false,"blocking":["FILM_DELIVERY_NOT_RECORDED"]}'::jsonb, '2026-11-03T01:00:00Z'),
    (${uuidv7()}, ${ids.capProject}, ${ids.admin}, 'MAKER_PO_CANCELLED', 'maker_po_event', ${cap.event}::text, '{"newMakerPoRequiresCancellationAcknowledgement":true}'::jsonb, '2026-11-03T02:00:00Z')`);
  // A deleted order (with a line) in the MAIN project: it must not show.
  await db.execute(sql`with o as (insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, created_by_user_id, deleted_at)
      values (gen_random_uuid(), ${ids.project}, 'FSO-R06-DELETED', 'DRAFT', ${ids.sevenPo}, 'on_delivery', ${ids.staff}, now()) returning id)
    insert into film_supply_order_lines (id, film_supply_order_id, line_number, description, ordered_quantity, unit) select gen_random_uuid(), o.id, 1, 'deleted', 1, 'sheets' from o`);
  // A deleted project the staff user is still assigned to.
  await db.insert(projects).values({ ...base, id: ids.goneProject, code: 'R06.GONE', name: '合成削除', status: 'ACTIVE', endCustomerAccountId: ids.cust, sevenAccountId: ids.seven, makerAccountId: ids.maker, deletedAt: new Date() });
  await db.insert(projectAssignments).values({ id: uuidv7(), userId: ids.staff, projectId: ids.goneProject });
  // The web's callApi fetches API_BASE + path: answer it from the in-process app (restored in afterAll).
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith(api.apiBaseUrl)) seen.urls.push(url.slice(api.apiBaseUrl.length));
    return url.startsWith(api.apiBaseUrl) ? app.request(url.slice(api.apiBaseUrl.length), init) : realFetch(input, init);
  }) as typeof fetch);
});

afterAll(async () => {
  vi.unstubAllGlobals();
  await db.execute(TRUNCATE);
  await pool.end();
});

describe('records read: every row, from the tables', () => {
  it('lists all 120 orders and their lines although 600+ audit rows of every type are older', async () => {
    const answer = await records('admin');
    expect(answer.status).toBe(200);
    expect(answer.body.truncated).toEqual([]);
    const orders = ofType(answer.body, 'film_supply_order').filter((event) => event.action === 'FILM_SUPPLY_ORDER_CREATED');
    expect(orders).toHaveLength(ORDER_COUNT);
    expect(orders.map((event) => event.afterState?.code)).toContain(orderCode(ORDER_COUNT));
    const lines = ofType(answer.body, 'film_supply_order_line');
    expect(lines).toHaveLength(ORDER_COUNT);
    expect(lines.every((event) => event.afterState?.orderedQuantity === '10.000' || event.afterState?.orderedQuantity === '10')).toBe(true);
  });

  it('carries the hold reason for the held order and the deliveries, documents and approvals of the big order', async () => {
    const answer = (await records('admin')).body;
    const hold = answer.events.find((event) => event.action === 'FILM_SUPPLY_ORDER_TRANSITIONED');
    expect(hold?.afterState).toEqual({ status: 'ON_HOLD', holdReason: '合成の保留理由' });
    // who held it and when comes from the one audit row of the hold, not from a window
    expect(hold?.actor?.displayName).toBe('合成R06-admin');
    expect(hold?.occurredAt).toBe('2026-11-05T03:00:00.000Z');
    expect(ofType(answer, 'document').filter((event) => event.action === 'DOCUMENT_CREATED').map((event) => event.afterState?.originalFilename).sort())
      .toEqual(['承認メールR06.eml', '校正ゲラR06.pdf']);
    expect(ofType(answer, 'document_version')).toHaveLength(3);
    expect(ofType(answer, 'artwork_approval_event')[0]?.afterState).toMatchObject({ artworkRevisionId: big.revision, organization: 'customer', decision: 'APPROVE', designKey: 'D1', revisionNo: 1 });
    expect(ofType(answer, 'film_delivery')[0]?.afterState).toMatchObject({ filmSupplyOrderLineId: big.line, deliveredQuantity: '4.000' });
    expect(ofType(answer, 'delivery_confirmation')[0]?.afterState).toMatchObject({ deliveryId: big.delivery, evidenceDocumentVersionId: big.versionB });
  });

  it('returns every maker-paper decision, including the newest past the old 200-row window', async () => {
    const decisions = ofType((await records('admin')).body, 'maker_po_event').filter((event) => event.action === 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED');
    // the big paper's decisions plus the cancelled paper's one
    expect(decisions).toHaveLength(DECISION_COUNT + 1);
    expect(decisions.map((event) => event.entityId)).toContain(big.newestDecisionEvent);
    expect(decisions.map((event) => event.entityId)).toContain(closed.event);
    expect(decisions.every((event) => event.afterState?.result === 'confirmed' && event.afterState?.verifierName === '合成確認者')).toBe(true);
  });

  it('says so when a type is cut at the cap, and never cuts silently', async () => {
    const answer = await records('admin', ids.capProject);
    expect(answer.status).toBe(200);
    expect(answer.body.truncated).toEqual(['film_supply_order_line']);
    // the cap is 2000 rows per type (far above the 500 / 200 of the audit windows), pinned as a number
    expect(ofType(answer.body, 'film_supply_order_line')).toHaveLength(2000);
    expect((answer.body as unknown as { limitPerType: number }).limitPerType).toBe(2000);
    const note = visible(await render(RecordsTruncatedNote({ workspace: { recordsTruncated: answer.body.truncated } })));
    expect(note).toContain('発注の明細');
    expect(note).toContain('続きがあります');
    expect(await render(RecordsTruncatedNote({ workspace: { recordsTruncated: [] } }))).toBe('');
  });
});

describe('records read: who may ask, and what each role reads', () => {
  it('answers 401, 400, 404 and 403 as the audit history does', async () => {
    expect((await records(null)).status).toBe(401);
    expect((await records('admin', 'not-a-uuid')).status).toBe(400);
    expect((await records('admin', uuidv7())).status).toBe(404);
    expect((await records('admin', ids.goneProject)).status).toBe(404);
    expect((await records('staff', ids.goneProject)).status).toBe(404);
    expect((await records('outsider')).status).toBe(403);
    expect((await records('outsider', ids.capProject)).status).toBe(403);
  });

  it('shapes staff rows with the staff allowlist: no hold reason, no verification note, no decision body', async () => {
    const answer = (await records('staff')).body;
    const keys = new Set(answer.events.flatMap((event) => Object.keys(event.afterState ?? {})));
    for (const key of keys) expect(STAFF_VISIBLE_STATE_KEYS, key).toContain(key);
    expect(keys.has('holdReason')).toBe(false);
    expect(keys.has('verifierName')).toBe(false);
    expect(keys.has('result')).toBe(false);
    // the decision exists (so the screen can tell "settled"), its content does not
    const decisions = ofType(answer, 'maker_po_event').filter((event) => event.action === 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED');
    expect(decisions).toHaveLength(DECISION_COUNT + 1);
    expect(decisions.every((event) => !('result' in (event.afterState ?? {})))).toBe(true);
  });

  it('shapes viewer rows with the viewer allowlist: lines, documents, approvals and deliveries carry no state', async () => {
    const answer = (await records('viewer')).body;
    const keys = new Set(answer.events.flatMap((event) => Object.keys(event.afterState ?? {})));
    for (const key of keys) expect([...VIEWER_VISIBLE_STATE_KEYS, 'code'], key).toContain(key);
    for (const type of ['film_supply_order_line', 'document', 'document_version', 'artwork_revision', 'artwork_approval_event', 'film_delivery', 'delivery_confirmation']) {
      expect(ofType(answer, type).every((event) => event.afterState === undefined || event.afterState === null), type).toBe(true);
    }
    expect(JSON.stringify(answer)).not.toContain('合成の保留理由');
    expect(JSON.stringify(answer)).not.toContain('校正ゲラR06');
  });

  it('shapes auditor rows without amounts, hold reasons or decision notes, and never shows a customer name to any non-admin', async () => {
    for (const who of ['auditor', 'staff', 'viewer'] as const) {
      const text = (await records(who)).text;
      for (const secret of ['合成R06顧客', '合成の保留理由', '合成の根拠', '"orderedQuantity"', '"deliveredQuantity"']) {
        if (who === 'staff' && (secret === '"orderedQuantity"' || secret === '"deliveredQuantity"')) continue;
        expect(text, `${who}: ${secret}`).not.toContain(secret);
      }
    }
    const admin = (await records('admin')).text;
    expect(admin).toContain('合成の保留理由');
    expect(admin).not.toContain('合成R06顧客');
  });
});

describe('web screens on the records read (real API, in-process)', () => {
  it('loadWorkspace shows all 120 orders with their lines, the newest included, with 650 older audit rows per type', async () => {
    signIn('admin');
    const workspace = await data.loadWorkspace(ids.project);
    expect(workspace.error).toBeNull();
    expect(workspace.filmOrders).toHaveLength(ORDER_COUNT);
    const newest = workspace.filmOrders.find((order) => order.code === orderCode(ORDER_COUNT))!;
    expect(newest.status).toBe('ON_HOLD');
    expect(newest.lines).toHaveLength(1);
    expect(newest.lines[0]).toMatchObject({ orderedQuantity: '10.000', unit: 'sheets' });
    expect(newest.hold?.reason).toBe('合成の保留理由');
    expect(workspace.filmOrders.every((order) => order.lines.length === 1)).toBe(true);
    expect(workspace.recordsTruncated).toEqual([]);
  });

  it('the big order has its documents (with versions), revision, approval and delivery', async () => {
    signIn('admin');
    const workspace = await data.loadWorkspace(ids.project);
    expect(workspace.documents.map((doc) => doc.filename).sort()).toEqual(['承認メールR06.eml', '校正ゲラR06.pdf']);
    const proof = workspace.documents.find((doc) => doc.id === big.docA)!;
    expect(proof.versions.map((version) => version.versionNumber)).toEqual([1, 2]);
    expect(proof.filmSupplyOrderId).toBe(big.order);
    // revision 2 was registered after revision 1 had been approved: it invalidated that approval
    expect(workspace.revisions).toHaveLength(2);
    expect(workspace.revisions.find((revision) => revision.id === big.revision)).toMatchObject({ designKey: 'D1', revisionNo: 1, invalidatedApprovals: false });
    expect(workspace.revisions.find((revision) => revision.id === big.revision2)).toMatchObject({ revisionNo: 2, invalidatedApprovals: true });
    expect(workspace.approvalEvents).toHaveLength(1);
    expect(workspace.approvalEvents[0]).toMatchObject({ organization: 'customer', decision: 'APPROVE' });
    expect(workspace.deliveries).toHaveLength(1);
    expect(workspace.deliveries[0]).toMatchObject({ kind: 'film', orderId: big.order, confirmed: true });
    expect(workspace.sevenPurchaseOrders[0]).toMatchObject({ poNumber: 'SEVEN-R06', officiallyRegistered: true, verificationStatus: 'verified' });
  });

  it('pages the project list newest first without a duplicate or a gap', async () => {
    signIn('admin');
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const workspace = await data.loadWorkspace(ids.project, { filmOrderCursor: cursor });
      seen.push(...workspace.filmOrderPage.map((order) => order.code));
      cursor = workspace.filmOrderPagination.nextCursor;
      if (!cursor) break;
    }
    expect(seen).toHaveLength(ORDER_COUNT);
    expect(new Set(seen).size).toBe(ORDER_COUNT);
    expect(seen).toEqual(Array.from({ length: ORDER_COUNT }, (_, index) => orderCode(ORDER_COUNT - index)));
  });

  it('draws the order list with the newest order (not only the first 70)', async () => {
    signIn('admin');
    const html = await render(await OrdersScreen({ projectId: ids.project, projectCode: 'R06.MAIN' }));
    expect(html).toContain(orderCode(ORDER_COUNT));
    expect(html).toContain(orderCode(1));
  });

  it('the order screen of the big order reads its settled sends, documents and approval from the tables', async () => {
    signIn('admin');
    seen.urls = [];
    const html = await render(await OrderDetailScreen({ projectId: ids.project, projectCode: 'R06.MAIN', orderCode: orderCode(BIG), started: false }));
    expect(html).toContain(orderCode(BIG));
    expect(html).not.toContain('この発注は見つかりません');
    const text = visible(html);
    expect(text).not.toContain('記録が多いため');
    expect(seen.urls.filter((url) => url.includes('audit-history') && url.includes('maker_po_event'))).toEqual([]);
    const read = await makerData.loadMakerPoDetail(big.paper);
    expect(read.events).toHaveLength(EVENT_COUNT);
    const records = await data.loadRecords(ids.project);
    const settled = makerData.sendManualVerificationsFromAuditEvents(records.byType.get('maker_po_event') ?? []);
    expect(settled).toHaveLength(DECISION_COUNT + 1);
    expect(settled.map((decision) => decision.makerPoEventId)).toContain(big.newestDecisionEvent);
    expect(settled.map((decision) => decision.makerPoEventId)).not.toContain(big.events[EVENT_COUNT - 1]);
  });

  it('reads the cleanup of a cancelled maker paper from the decision table, with no audit-history window', async () => {
    signIn('admin');
    seen.urls = [];
    const out = await makerData.loadMakerPaperCleanup(ids.project, [closed.order]);
    // the confirmed send is read from the decision table: the cancelled paper owes an acknowledgement
    expect(out[closed.order]).toEqual({ livePapers: 0, cancellablePapers: 0, acknowledgementPapers: 1, state: 'cleanup' });
    expect(seen.urls.some((url) => url.includes('/records'))).toBe(true);
    expect(seen.urls.filter((url) => url.includes('audit-history'))).toEqual([]);
  });

  it('shows the staff role the same orders and lines, and still hides the hold reason', async () => {
    signIn('staff');
    const workspace = await data.loadWorkspace(ids.project);
    expect(workspace.filmOrders).toHaveLength(ORDER_COUNT);
    expect(workspace.filmOrders.every((order) => order.lines.length === 1)).toBe(true);
    const held = workspace.filmOrders.find((order) => order.code === orderCode(ORDER_COUNT))!;
    expect(held.hold?.reasonHidden).toBe(true);
    expect(held.hold?.reason).toBeNull();
  });

  it('shows the viewer the orders but no lines or documents (as the audit replay did)', async () => {
    signIn('viewer');
    const workspace = await data.loadWorkspace(ids.project);
    expect(workspace.filmOrders).toHaveLength(ORDER_COUNT);
    expect(workspace.filmOrders.every((order) => order.lines.length === 0 && order.detailsHidden)).toBe(true);
    expect(workspace.documents.every((doc) => doc.detailsHidden)).toBe(true);
  });
});


describe('second project: nothing of it shows in the first, and its own answer has every kind of row (fix 2)', () => {
  it('keeps the other project\'s documents, decisions, readiness evaluation and cancellation flags out of this answer', async () => {
    const main = (await records('admin')).body;
    const text = JSON.stringify(main);
    expect(text).not.toContain('見積_単価4321円');
    expect(text).not.toContain('セブン発注書_7777円');
    expect(text).not.toContain('充填見積_8888円');
    expect(text).not.toContain(cap.event);
    expect(text).not.toContain('合成確認者CAP');
    expect(ofType(main, 'commission_readiness')).toEqual([]);
    expect(main.events.some((event) => event.action === 'MAKER_PO_CANCELLED')).toBe(false);
    expect(ofType(main, 'document').map((event) => event.entityId)).not.toContain(cap.quoteDoc);
    // a deleted order (and its line) of this project is not listed either
    expect(JSON.stringify(main)).not.toContain('FSO-R06-DELETED');
    expect(ofType(main, 'film_supply_order_line')).toHaveLength(ORDER_COUNT);
  });

  it('answers the second project with its own rows of every kind', async () => {
    const own = (await records('admin', ids.capProject)).body;
    expect(ofType(own, 'document').map((event) => event.entityId).sort()).toEqual([cap.quoteDoc, cap.sevenDoc, cap.fillingDoc].sort());
    expect(ofType(own, 'document_version')).toHaveLength(4);
    expect(own.events.filter((event) => event.action === 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED').map((event) => event.entityId)).toEqual([cap.event]);
    expect(ofType(own, 'commission_readiness')[0]?.afterState).toMatchObject({ readinessState: 'MISSING_DATA', blocking: ['FILM_DELIVERY_NOT_RECORDED'] });
    expect(own.events.find((event) => event.action === 'MAKER_PO_CANCELLED')?.afterState).toEqual({ newMakerPoRequiresCancellationAcknowledgement: true });
  });

  it('answers who held the order from the NEWEST hold, not the oldest', async () => {
    const hold = (await records('admin')).body.events.find((event) => event.action === 'FILM_SUPPLY_ORDER_TRANSITIONED');
    expect(hold?.actor?.displayName).toBe('合成R06-admin');
    expect(hold?.occurredAt).toBe('2026-11-05T03:00:00.000Z');
  });
});

describe('a quote\'s file name (it may carry the price) is the representative\'s and the operators\' only (fix 2 M-1, fix 3 X2)', () => {
  // all three document types the auditor must not read the name of
  const NAMES = ['見積_単価4321円', '見積_改訂_単価5432円', 'セブン発注書_7777円', '充填見積_8888円'];
  it('shows them to admin and staff, never to the auditor or the viewer', async () => {
    const answer = async (who: Who) => (await records(who, ids.capProject)).text;
    for (const name of NAMES) {
      expect(await answer('admin'), `admin ${name}`).toContain(name);
      expect(await answer('staff'), `staff ${name}`).toContain(name);
      expect(await answer('auditor'), `auditor ${name}`).not.toContain(name);
      expect(await answer('viewer'), `viewer ${name}`).not.toContain(name);
    }
    // the same rows' other facts stay readable to the auditor (it is the file NAME that is hidden)
    const versions = ofType((await records('auditor', ids.capProject)).body, 'document_version');
    // every version keeps its OWN facts (type, number, sha256) for the auditor; only the file NAME is hidden
    const expected: Record<string, { documentType: string; versionNumber: number; sha256: string }> = {
      'film_quote_kanei#1': { documentType: 'film_quote_kanei', versionNumber: 1, sha256: 'f'.repeat(64) },
      'film_quote_kanei#2': { documentType: 'film_quote_kanei', versionNumber: 2, sha256: '3'.repeat(64) },
      'seven_po#1': { documentType: 'seven_po', versionNumber: 1, sha256: '1'.repeat(64) },
      'filling_quote_seven#1': { documentType: 'filling_quote_seven', versionNumber: 1, sha256: '2'.repeat(64) }
    };
    expect(versions.map((version) => `${version.afterState?.documentType}#${version.afterState?.versionNumber}`).sort()).toEqual(Object.keys(expected).sort());
    for (const version of versions) {
      expect(version.afterState, String(version.afterState?.documentType)).toMatchObject(expected[`${version.afterState?.documentType}#${version.afterState?.versionNumber}`]!);
      expect(version.afterState).not.toHaveProperty('originalFilename');
    }
  });
});

describe('refusals read like the audit history\'s (fix 2, L-2)', () => {
  it('uses the same words for 401, 403 and 400 as GET /audit-history', async () => {
    const audit = async (who: Who | null, projectId: string) => {
      const response = await app.request(`/api/projects/${projectId}/audit-history`, { headers: who ? { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } : {} });
      return { status: response.status, body: await response.json() as { error: string; code: string } };
    };
    for (const [who, projectId] of [[null, ids.project], ['outsider', ids.project], ['admin', 'not-a-uuid']] as const) {
      const [one, two] = [await records(who, projectId), await audit(who, projectId)];
      expect(one.status).toBe(two.status);
      expect(one.body.code).toBe(two.body.code);
      expect((one.body as unknown as { error: string }).error).toBe(two.body.error);
    }
  });
});
