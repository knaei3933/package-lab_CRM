/**
 * Machine-collected route regression for malformed body inputs. The pair list
 * is the 76 field locations found by the p7/b1 sweep; every request must be
 * refused by the route (not the final database-input net) and must leave no
 * persisted row.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp, DB_INPUT_SQLSTATES } from '../apps/api/src/app.js';
import { hasUnsafePostgresText } from '../apps/api/src/input-validation.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-textguard tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);
const pairs = JSON.parse(readFileSync(new URL('./fixtures/p7-textguard-pairs.json', import.meta.url), 'utf8')) as Array<{
  route: string; field: string; payload: string; expectedCode: string | null;
}>;
expect(pairs).toHaveLength(76);

type Role = 'admin' | 'staff' | 'viewer' | 'auditor';
const roles: Role[] = ['admin', 'staff', 'viewer', 'auditor'];
let app: ReturnType<typeof createApp>;
let tokens: Record<Role, string>;
let out: Record<string, string>;
function oid(name: string): string {
  const value = out[name];
  if (typeof value !== 'string') throw new Error(`missing fixture id ${name}`);
  return value;
}
const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7()
};

let requestCount = 0;
async function send(role: Role, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  headers.cookie = `${SESSION_COOKIE}=${tokens[role]}`;
  if (method !== 'GET' && !url.startsWith('/api/users')) {
    headers['idempotency-key'] = `textguard-${Date.now().toString(36)}-${++requestCount}`;
  }
  const response = await app.request(url, { method, headers, body: JSON.stringify(body) });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

/**
 * Who sends each swept request. Staff is the default, but these 7 routes (13 of
 * the 76 pairs) are representative-only: as staff they answer 403 CEO_ONLY /
 * FORBIDDEN before any input check runs, which would let the pair "pass"
 * without proving anything. They are sent as admin.
 */
const ADMIN_ONLY_ROUTES = new Set([
  'POST /api/projects',
  'PATCH /api/projects/:projectId',
  'POST /api/seven-purchase-orders/:poId/register-official',
  'PATCH /api/maker-recipient-addresses/:addressId',
  'POST /api/partner-accounts',
  'PATCH /api/partner-accounts/:accountId/profile',
  'PATCH /api/partner-accounts/:accountId/identity'
]);
function roleFor(route: string): Role {
  return route === 'POST /api/auth/login' || route.startsWith('POST /api/maker-') || route === 'POST /api/users'
    || ADMIN_ONLY_ROUTES.has(route) ? 'admin' : 'staff';
}
/**
 * The one named exception: an unknown top-level field carrying NUL on the
 * project PATCH is ignored by the p7/projedit handler (200, never stored). It is
 * asserted separately below, not as a refusal.
 */
const IGNORED_UNKNOWN_FIELD_PAIR = { route: 'PATCH /api/projects/:projectId', field: '(raw)' };

const b64 = (value: string) => Buffer.from(value, 'utf8').toString('base64');
let serial = 0;
const tag = () => `tg${Date.now().toString(36)}${String(++serial).padStart(3, '0')}`;

function template(route: string): any {
  const valid = {
    nul: '有効な文字列', date: '2026-11-20', stamp: '2026-11-20T09:00:00.000Z'
  };
  switch (route) {
    case 'POST /api/auth/login': return { username: 'admin_textguard', password: 'irrelevant' };
    case 'POST /api/projects': return {
      code: tag(), name: valid.nul, route: 'F1',
      endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker
    };
    case 'PATCH /api/projects/:projectId': return { name: `${valid.nul}${tag()}` };
    case 'POST /api/projects/:projectId/seven-purchase-orders': return { poNumber: tag(), officialRegisteredAt: valid.stamp };
    case 'POST /api/seven-purchase-orders/:poId/register-official': return { officialRegisteredAt: valid.stamp };
    case 'POST /api/projects/:projectId/pre-order-references': return { referenceCode: tag(), note: valid.nul };
    case 'POST /api/pre-order-references/:preOrderId/promote': return { poNumber: tag(), originalReceivedAt: valid.stamp, officialRegisteredAt: valid.stamp };
    case 'POST /api/projects/:projectId/film-supply-orders': return {
      code: tag(), paymentTerms: 'prepaid', sevenPurchaseOrderId: oid('sevenPoId'), requestedDeliveryDate: '2027-04-30',
      lines: [{ lineNumber: 1, description: valid.nul, orderedQuantity: 10, unit: 'sheets' }]
    };
    case 'POST /api/film-supply-orders/:orderId/lines': return { lineNumber: 99, description: valid.nul, orderedQuantity: 10, unit: 'sheets' };
    case 'POST /api/film-supply-orders/:orderId/deliveries': return {
      filmSupplyOrderLineId: oid('line2Id'), deliveredQuantity: 1, unit: 'sheets',
      deliveredAt: valid.stamp, deliverySequence: 9, carrierReference: valid.nul, note: valid.nul
    };
    case 'POST /api/film-deliveries/:deliveryId/confirmation':
    case 'POST /api/filling-deliveries/:deliveryId/confirmation': return { evidenceDocumentVersionId: oid('versionId') };
    case 'POST /api/projects/:projectId/filling-orders': return { code: tag(), lines: [{ lineNumber: 1, description: valid.nul, orderedQuantity: 10, unit: 'pods' }] };
    case 'POST /api/filling-orders/:orderId/lines': return { lineNumber: 99, description: valid.nul, orderedQuantity: 10, unit: 'pods' };
    case 'POST /api/filling-orders/:orderId/deliveries': return {
      fillingOrderLineId: oid('fillingLineId'), deliveredQuantity: 1, unit: 'pods',
      deliveredAt: valid.stamp, deliverySequence: 9, carrierReference: valid.nul, note: valid.nul
    };
    case 'POST /api/projects/:projectId/documents': return {
      documentType: 'proof', issuerEntity: 'kanei', filename: `${tag()}.txt`, contentType: 'text/plain',
      contentBase64: b64('textguard\n'), sevenPurchaseOrderId: oid('sevenPoId'),
      filmSupplyOrderId: oid('orderId'), designKey: 'textguard', makerPurchaseOrderId: null
    };
    case 'POST /api/documents/:documentId/verify': return { verificationNote: valid.nul };
    case 'POST /api/seven-purchase-orders/:poId/verification-checklist': return {
      issuerNameRecorded: true, issuerName: valid.nul, documentNumberRecorded: true, documentNumber: tag(),
      issueDateRecorded: true, issueDate: '2026-11-11', sendingChannelRecorded: true, sendingChannel: valid.nul,
      pastTransactionCompared: true, pastTransactionNote: valid.nul, quoteCompared: true, quoteMatchesPo: true,
      quoteComparisonNote: valid.nul, tamperHints: '', uncertain: false,
      confirmationReplyRecorded: false, confirmationReplyNote: '', verificationNote: valid.nul
    };
    case 'POST /api/seven-purchase-orders/:poId/supply-orders': return { code: tag(), lines: [{ lineNumber: 1, description: valid.nul, orderedQuantity: 10, unit: 'sheets' }] };
    case 'POST /api/artwork-revisions/:revisionId/approvals': return {
      organization: 'customer', decision: 'APPROVE', evidenceSource: 'email', eventTime: valid.stamp,
      approverName: valid.nul, externalApproverOrg: valid.nul,
      evidenceIdentifier: tag(), evidenceDocumentVersionId: oid('approvalVersionId')
    };
    case 'POST /api/maker-purchase-orders/:poId/send-evidence': return {
      sentAt: valid.stamp, senderAddress: 'kanei@kanei.example',
      recipients: ['po@maker-sweep.example'],
      contentBase64: b64('From: kanei <kanei@kanei.example>\r\nSubject: textguard\r\n\r\nbody\r\n')
    };
    case 'POST /api/maker-accounts': return { name: valid.nul, externalCode: tag() };
    case 'POST /api/maker-accounts/:accountId/recipient-addresses': return { email: `${tag()}@maker.example`, label: valid.nul };
    case 'PATCH /api/maker-recipient-addresses/:addressId': return { label: valid.nul };
    case 'POST /api/partner-accounts': return { name: valid.nul, externalCode: tag(), postalCode: '100-0005', address: valid.nul, phone: '0312345678' };
    case 'PATCH /api/partner-accounts/:accountId/profile': return { address: valid.nul };
    case 'PATCH /api/partner-accounts/:accountId/identity': return { name: valid.nul, externalCode: tag() };
    case 'POST /api/users': return { username: tag(), displayName: valid.nul, role: 'staff' };
    default: throw new Error(`missing template for ${route}`);
  }
}

function setPath(target: any, dotted: string, value: unknown) {
  if (dotted === '(raw)') { target.zztgRaw = value; return; }
  const parts = dotted.split('.');
  let current = target;
  for (const part of parts.slice(0, -1)) current = current[part]!;
  current[parts.at(-1)!] = value;
}

function payloadFor(name: string): unknown {
  switch (name) {
    case 'nul': return 'a\0b';
    case 'hiSurrogate': return '\ud800';
    case 'loSurrogate': return '\udc00';
    case 'splitSurrogate': return 'x\ud83d';
    case 'badUuid': return 'not-a-uuid';
    case 'emptyStr': return '';
    case 'intMax': return 2_147_483_648;
    case 'floatBig': return 1e21;
    case 'dateNeg': return '-000001-01-01';
    default: throw new Error(`unknown payload ${name}`);
  }
}

function parameterFor(route: string, name: string): string {
  switch (name) {
    case 'projectId': return oid('projectId');
    case 'poId': return route.startsWith('POST /api/maker-purchase-orders/') ? oid('makerPoId') : oid('sevenPoId');
    case 'orderId': return route.includes('/filling-orders/') ? oid('fillingId') : route.includes('/artwork-revisions') || route.includes('/maker-purchase-orders') || route.includes('/auto-advance') ? oid('orderId') : oid('order2Id');
    case 'preOrderId': return oid('preOrderId');
    case 'deliveryId': return route.includes('/filling-deliveries/') ? oid('fillingDeliveryId') : oid('deliveryId');
    case 'documentId': return oid('documentId');
    case 'revisionId': return oid('revisionId');
    case 'accountId': return route.includes('/maker-accounts/') ? oid('makerAccountId') : ids.customer;
    case 'addressId': return oid('addressId');
    default: throw new Error(`missing parameter ${name} for ${route}`);
  }
}

function fill(routeWithMethod: string): string {
  const route = routeWithMethod.slice(routeWithMethod.indexOf(' ') + 1);
  return route.replace(/:([A-Za-z]+)/g, (_, name: string) => parameterFor(routeWithMethod, name));
}

function routeKeys(): Set<string> {
  const seen = new Set<string>();
  for (const route of app.routes) {
    if (route.method === 'ALL') continue;
    seen.add(`${route.method} ${route.path}`);
  }
  return seen;
}

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'textguard-docstore-'));
  await db.execute(sql`truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade`);
  await db.insert(users).values(roles.map((role) => ({
    id: ids[role], username: `${role}_textguard`, passwordHash: 'not-a-login-hash',
    displayName: `textguard${role}`, role
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: 'textguard顧客', role: 'end_customer', externalCode: 'TG-CUST', contactEmail: 'customer@textguard.example' },
    { id: ids.seven, name: 'textguardセブン', role: 'seven', externalCode: 'TG-SEVEN', contactEmail: 'seven@textguard.example' },
    { id: ids.maker, name: 'textguardメーカー', role: 'maker', externalCode: 'TG-MAKER' }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.project, code: 'TG-A', name: 'textguardA', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI',
    status: 'DRAFT', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker,
    createdByUserId: ids.admin, createdAt: now, updatedAt: now
  } as any);
  await db.insert(projectAssignments).values(['staff', 'viewer', 'auditor'].map((role) => ({
    id: uuidv7(), userId: ids[role as Role], projectId: ids.project
  })) as any);
  tokens = { admin: '', staff: '', viewer: '', auditor: '' };
  for (const role of roles) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({
      id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role),
      expiresAt: new Date(now.getTime() + 6 * 3600_000)
    });
    tokens[role] = token;
  }
  app = createApp({ db: db as any });
  // Injects a database-shaped error with a chosen SQLSTATE (optionally wrapped as
  // a driver `cause`) so the answer given to each class can be asserted directly.
  app.post('/api/__test__/db-error/:code', (context) => {
    const code = context.req.param('code');
    const base = Object.assign(new Error('hidden database detail SECRETSQL'), {
      code, query: 'insert into secrettable values ($1) SECRETSQL', parameters: ['SECRETVALUE'], detail: 'Key (x)=(SECRETVALUE)'
    });
    throw context.req.query('wrapped') === '1' ? Object.assign(new Error('query failed'), { cause: base }) : base;
  });

  const make = async (role: Role, route: string, body: any) => {
    const url = fill(route);
    const response = await send(role, route.slice(0, route.indexOf(' ')), url, body);
    if (![200, 201].includes(response.status)) throw new Error(`fixture ${route} url=${url}: ${response.status} ${response.text}`);
    return response.json;
  };
  out = { projectId: ids.project };
  const po = await make('staff', 'POST /api/projects/:projectId/seven-purchase-orders', template('POST /api/projects/:projectId/seven-purchase-orders'));
  out = { projectId: ids.project, sevenPoId: po.id };
  await make('staff', 'POST /api/seven-purchase-orders/:poId/verification-checklist', template('POST /api/seven-purchase-orders/:poId/verification-checklist'));
  const order = await make('staff', 'POST /api/projects/:projectId/film-supply-orders', template('POST /api/projects/:projectId/film-supply-orders'));
  out.orderId = order.id; out.lineId = order.lines[0].id;
  const emptyOrder = await make('staff', 'POST /api/projects/:projectId/film-supply-orders', {
    ...template('POST /api/projects/:projectId/film-supply-orders'), code: tag()
  });
  out.order2Id = emptyOrder.id; out.line2Id = emptyOrder.lines[0].id;
  await make('staff', 'POST /api/film-supply-orders/:orderId/transitions', { to: 'ARTWORK_RECEIVED' });
  const proof = await make('staff', 'POST /api/projects/:projectId/documents', template('POST /api/projects/:projectId/documents'));
  out.documentId = proof.document.id; out.versionId = proof.version.id;
  const revision = await make('staff', 'POST /api/film-supply-orders/:orderId/artwork-revisions', { designKey: 'textguard', fileDocumentVersionId: oid('versionId') });
  out.revisionId = revision.id;
  for (const organization of ['customer', 'seven'] as const) {
    const approvalIdentifier = `TG-ID-${organization}-${tag()}`;
    const issuerEntity = organization === 'customer' ? 'customer_generated' : 'seven';
    const from = organization === 'customer' ? 'customer@textguard.example' : 'seven@textguard.example';
    const approvalEml = ['From: approver <' + from + '>', 'To: KANEI <staff@kanei.example>', `Subject: approval ${tag()}`, 'MIME-Version: 1.0', 'Content-Type: text/plain; charset=UTF-8', '', `identifier: ${approvalIdentifier}`, ''].join('\r\n');
    const approvalDoc = await make('staff', 'POST /api/projects/:projectId/documents', {
      documentType: 'approval_evidence', issuerEntity, filename: `${organization}-${tag()}.eml`,
      contentType: 'text/plain', contentBase64: b64(approvalEml), sevenPurchaseOrderId: oid('sevenPoId'),
      filmSupplyOrderId: oid('orderId'), designKey: 'textguard'
    });
    out.approvalVersionId = approvalDoc.version.id;
    await make('staff', 'POST /api/artwork-revisions/:revisionId/approvals', {
      ...template('POST /api/artwork-revisions/:revisionId/approvals'),
      organization, evidenceIdentifier: approvalIdentifier
    });
  }
  await pool.query("update film_supply_orders set status='MAKER_PO_READY' where id=$1", [oid('orderId')]);
  const maker = await make('admin', 'POST /api/maker-accounts', { name: 'textguardメーカーB', externalCode: tag() });
  out.makerAccountId = maker.id;
  const address = await make('admin', 'POST /api/maker-accounts/:accountId/recipient-addresses', { email: 'po@maker-sweep.example' });
  out.addressId = address.id ?? address.address?.id;
  const paper = await make('admin', 'POST /api/film-supply-orders/:orderId/maker-purchase-orders', { recipientAddress: 'po@maker-sweep.example', amounts: { currency: 'JPY', totalAmount: '1000' } });
  out.makerPoId = paper.id;
  const card = await send('admin', 'GET', `/api/maker-purchase-orders/${oid('makerPoId')}/approval-card`);
  await make('admin', 'POST /api/maker-purchase-orders/:poId/ceo-approval', { expectedPaymentTerms: 'prepaid', expectedSnapshotSha256: card.json.makerPurchaseOrder.approvalSnapshotSha256 });
  const delivery = await make('staff', 'POST /api/film-supply-orders/:orderId/deliveries', {
    filmSupplyOrderLineId: oid('line2Id'), deliveredQuantity: 1, unit: 'sheets'
  });
  out.deliveryId = delivery.id;
  const filling = await make('staff', 'POST /api/projects/:projectId/filling-orders', template('POST /api/projects/:projectId/filling-orders'));
  out.fillingId = filling.id; out.fillingLineId = filling.lines[0].id;
  const fillingDelivery = await make('staff', 'POST /api/filling-orders/:orderId/deliveries', {
    fillingOrderLineId: oid('fillingLineId'), deliveredQuantity: 1, unit: 'pods'
  });
  out.fillingDeliveryId = fillingDelivery.id;
  const reference = await make('staff', 'POST /api/projects/:projectId/pre-order-references', { referenceCode: tag(), note: 'textguard' });
  out.preOrderId = reference.id;
});

afterAll(async () => { await pool.end(); });

async function snapshotAll(): Promise<string> {
  const tables = (await pool.query(
    "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name not in ('idempotency_keys','sessions') order by 1"
  )).rows.map((row: any) => row.table_name);
  const row = (await pool.query(`select ${tables.map((table) => `(select md5(coalesce(string_agg(x::text, ',' order by x::text), '')) from ${table} x) as "${table}"`).join(', ')}`)).rows[0] as Record<string, string>;
  return tables.map((table) => `${table}:${row[table]}`).join('\n');
}

describe('p7 textguard malformed API inputs', () => {
  it('finds every swept entry on the live route table', () => {
    const live = routeKeys();
    const missing = [...new Set(pairs.map((pair) => pair.route))].filter((route) => !live.has(route));
    expect(missing).toEqual([]);
    expect(pairs).toHaveLength(76);
  });

  it('refuses all 76 swept fields before the net and changes no rows', async () => {
    const tables = (await pool.query(
      "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name not in ('idempotency_keys','sessions') order by 1"
    )).rows.map((row: any) => row.table_name);
    const hashes = (snapshot: Record<string, string>) => tables.map((table) => `${table}:${snapshot[table]}`).join('\n');
    const snapshotSql = `select ${tables.map((table) => `(select md5(coalesce(string_agg(x::text, ',' order by x::text), '')) from ${table} x) as "${table}"`).join(', ')}`;
    const before = (await pool.query(snapshotSql)).rows[0] as Record<string, string>;
    const failures: string[] = [];

    for (const pair of pairs) {
      const body = template(pair.route);
      setPath(body, pair.field, payloadFor(pair.payload));
      if (pair.route === IGNORED_UNKNOWN_FIELD_PAIR.route && pair.field === IGNORED_UNKNOWN_FIELD_PAIR.field) continue;
      const response = await send(roleFor(pair.route), pair.route.slice(0, pair.route.indexOf(' ')), fill(pair.route), body);
      // 403 means a role refusal came first: the input check never ran for this pair.
      // The exact entry code is pinned: a refusal for another reason (404, 409, a
      // different 422) would not prove the malformed value was what stopped it.
      const entry = response.status >= 400 && response.status < 500 && response.status !== 403
        && response.json?.code !== 'DB_INPUT_REJECTED' && response.json?.code === pair.expectedCode;
      if (!entry) failures.push(`${pair.route} ${pair.field}: expected ${pair.expectedCode}, got ${response.status} ${response.json?.code ?? response.text.slice(0, 120)}`);
    }

    const after = (await pool.query(snapshotSql)).rows[0] as Record<string, string>;
    const changed = tables.filter((table) => before[table] !== after[table]);
    expect(failures).toEqual([]);
    expect(hashes(after)).toBe(hashes(before));
    expect(changed).toEqual([]);
  });

  it('refuses a date one millisecond outside the persistable range and accepts the first instant inside it', async () => {
    const route = 'POST /api/projects/:projectId/seven-purchase-orders';
    const tryDate = async (value: string) => {
      const body = template(route);
      setPath(body, 'originalReceivedAt', value);
      const response = await send(roleFor(route), 'POST', fill(route), body);
      return response.json?.code as string | undefined;
    };
    // 0001-01-01T00:00:00.000Z is the lower bound, 9999-12-31T23:59:59.999Z the upper bound.
    expect(await tryDate('0000-12-31T23:59:59.999Z')).toBe('INVALID_DATE');
    expect(await tryDate('+010000-01-01T00:00:00.000Z')).toBe('INVALID_DATE');
    expect(await tryDate('0001-01-01T00:00:00.000Z')).not.toBe('INVALID_DATE');
    expect(await tryDate('9999-12-31T23:59:59.999Z')).not.toBe('INVALID_DATE');
  });

  it('ignores a NUL in an unknown project PATCH field: 200, the field is dropped and no NUL is stored', async () => {
    const pair = pairs.find((p) => p.route === IGNORED_UNKNOWN_FIELD_PAIR.route && p.field === IGNORED_UNKNOWN_FIELD_PAIR.field);
    expect(pair).toBeDefined();
    const body = template(pair!.route);
    setPath(body, pair!.field, payloadFor(pair!.payload));
    const response = await send('admin', 'PATCH', fill(pair!.route), body);
    expect(response.status).toBe(200);
    expect(response.text).not.toContain('zztgRaw');
    for (const table of ['projects', 'audit_events']) {
      const rows = (await pool.query(`select count(*)::int n from ${table} x where x::text like $1 or x::text like $2`, ['%zztgRaw%', '%\\u0000%'])).rows[0].n;
      expect(rows, table).toBe(0);
    }
  });

  it('maps exactly the input-caused SQLSTATEs to the dedicated net code', () => {
    expect([...DB_INPUT_SQLSTATES].sort()).toEqual(['22003', '22007', '22008', '22009', '22021', '22P02', '54000']);
  });

  it.each(['22003', '22007', '22008', '22009', '22021', '22P02', '54000'])('answers SQLSTATE %s with 422 DB_INPUT_REJECTED and leaks nothing', async (code) => {
    for (const wrapped of ['0', '1']) {
      const response = await send('admin', 'POST', `/api/__test__/db-error/${code}?wrapped=${wrapped}`, {});
      expect(response.status, `${code} wrapped=${wrapped}`).toBe(422);
      expect(response.json.code).toBe('DB_INPUT_REJECTED');
      expect(response.text).not.toContain('SECRETSQL');
      expect(response.text).not.toContain('hidden database detail');
    }
  });

  it('does not turn constraint, state or business errors into DB_INPUT_REJECTED', async () => {
    const expected: Array<[string, number, string]> = [
      ['23505', 409, 'DUPLICATE'],
      ['23503', 500, 'INTERNAL_ERROR'],
      ['23502', 500, 'INTERNAL_ERROR'],
      ['23514', 500, 'INTERNAL_ERROR'],
      ['42P01', 500, 'INTERNAL_ERROR'],
      ['40001', 500, 'INTERNAL_ERROR'],
      ['22001', 500, 'INTERNAL_ERROR'],
      ['40P01', 409, 'FILM_ORDER_LOCK_CONFLICT'],
      ['57014', 503, 'DB_TIMEOUT'],
      ['08006', 503, 'DB_UNAVAILABLE'],
      ['not-a-sqlstate', 500, 'INTERNAL_ERROR']
    ];
    for (const [code, status, apiCode] of expected) {
      const response = await send('admin', 'POST', `/api/__test__/db-error/${code}`, {});
      expect([response.status, response.json?.code], code).toEqual([status, apiCode]);
      expect(response.text).not.toContain('SECRETSQL');
    }
  });

  it('also rejects the other transport-invalid variants in representative fields', async () => {
    const samples: Array<{ route: string; field: string; payload: string }> = [
      { route: 'POST /api/projects', field: 'name', payload: 'hiSurrogate' },
      { route: 'POST /api/projects', field: 'name', payload: 'splitSurrogate' },
      { route: 'POST /api/projects', field: 'endCustomerAccountId', payload: 'nul' },
      { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'preOrderReferenceId', payload: 'badUuid' },
      { route: 'POST /api/film-supply-orders/:orderId/lines', field: 'lineNumber', payload: 'intMax' },
      { route: 'POST /api/film-supply-orders/:orderId/lines', field: 'lineNumber', payload: 'floatBig' },
      { route: 'POST /api/film-supply-orders/:orderId/deliveries', field: 'deliverySequence', payload: 'intMax' },
      { route: 'POST /api/filling-orders/:orderId/deliveries', field: 'deliverySequence', payload: 'floatBig' },
      { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'preOrderReferenceId', payload: 'emptyStr' },
      { route: 'POST /api/projects/:projectId/film-supply-orders', field: 'sevenPurchaseOrderId', payload: 'emptyStr' },
      { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'originalReceivedAt', payload: 'dateNeg' },
      { route: 'POST /api/maker-purchase-orders/:poId/send-evidence', field: 'sentAt', payload: 'dateNeg' }
    ];
    for (const sample of samples) {
      const body = template(sample.route);
      setPath(body, sample.field, payloadFor(sample.payload));
      const role = roleFor(sample.route);
      const response = await send(role, sample.route.slice(0, sample.route.indexOf(' ')), fill(sample.route), body);
      expect(response.status, `${sample.route} ${sample.field}`).toBeGreaterThanOrEqual(400);
      expect(response.status, `${sample.route} ${sample.field}`).toBeLessThan(500);
      expect(response.json.code, `${sample.route} ${sample.field}`).not.toBe('DB_INPUT_REJECTED');
    }
  });

  it('treats object keys like values: NUL and lone-surrogate keys are refused, ordinary keys are not', async () => {
    expect(hasUnsafePostgresText({ 'a\0b': 1 })).toBe(true);
    expect(hasUnsafePostgresText({ '\ud800': 1 })).toBe(true);
    expect(hasUnsafePostgresText({ outer: { 'x\udc00': [1] } })).toBe(true);
    expect(hasUnsafePostgresText({ '案件名': 'a', 'a-b.c': 'b', '😀': 'c', 'with space': 'd', note: 'line\nbreak\ttab' })).toBe(false);
    const before = await snapshotAll();
    for (const key of ['a\0b', '\ud800']) {
      const response = await send('admin', 'POST', '/api/maker-accounts', { name: 'textguardキー', externalCode: tag(), [key]: 1 });
      expect([response.status, response.json?.code], JSON.stringify(key)).toEqual([422, 'MAKER_ACCOUNT_INVALID']);
    }
    expect(await snapshotAll()).toBe(before);
  });

  it('refuses very long text on the indexed, uncapped fields with 422, never 500 (2800, 4000, 10000 incompressible chars)', async () => {
    const { randomBytes } = await import('node:crypto');
    const rnd = (n: number) => randomBytes(Math.ceil((n * 3) / 4)).toString('base64').replace(/[+/=]/g, 'x').slice(0, n);
    const targets: Array<{ route: string; field: string }> = [
      { route: 'POST /api/projects/:projectId/pre-order-references', field: 'referenceCode' },
      { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'poNumber' },
      { route: 'POST /api/projects/:projectId/film-supply-orders', field: 'code' },
      { route: 'POST /api/projects/:projectId/filling-orders', field: 'code' },
      { route: 'POST /api/projects/:projectId/documents', field: 'filename' }
    ];
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const target of targets) {
      for (const length of [2800, 4000, 10000]) {
        const body = template(target.route);
        setPath(body, target.field, rnd(length));
        const response = await send(roleFor(target.route), 'POST', fill(target.route), body);
        // No per-field length cap exists yet (owner decision); the net answers 422.
        if (response.status !== 422 || response.json?.code !== 'DB_INPUT_REJECTED') {
          failures.push(`${target.route} ${target.field} ${length}: ${response.status} ${response.json?.code ?? ''}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
  });

  // Every route that reads a date through parseOptionalDate / parseRequiredDate and
  // is reachable with the shared fixture. `refusal` is the route's own code for a
  // date that cannot be saved; `creates` routes must also accept the largest date.
  let dateSequence = 700000;
  const DATE_ROUTES: Array<{ route: string; field: string; role: Role; refusal: string; creates: boolean; prepare?: () => Record<string, unknown> }> = [
    { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'originalReceivedAt', role: 'staff', refusal: 'INVALID_DATE', creates: true },
    { route: 'POST /api/projects/:projectId/seven-purchase-orders', field: 'officialRegisteredAt', role: 'staff', refusal: 'INVALID_DATE', creates: true },
    { route: 'POST /api/seven-purchase-orders/:poId/register-official', field: 'officialRegisteredAt', role: 'admin', refusal: 'OFFICIAL_REGISTRATION_REQUIRED', creates: false },
    { route: 'POST /api/projects/:projectId/pre-order-references', field: 'originalReceivedAt', role: 'staff', refusal: 'INVALID_DATE', creates: true },
    { route: 'POST /api/film-supply-orders/:orderId/deliveries', field: 'deliveredAt', role: 'staff', refusal: 'INVALID_DATE', creates: true, prepare: () => ({ deliverySequence: ++dateSequence }) },
    { route: 'POST /api/filling-orders/:orderId/deliveries', field: 'deliveredAt', role: 'staff', refusal: 'INVALID_DATE', creates: true, prepare: () => ({ deliverySequence: ++dateSequence }) },
    { route: 'POST /api/projects/:projectId/documents', field: 'originalReceivedAt', role: 'staff', refusal: 'INVALID_DATE', creates: true },
    { route: 'POST /api/artwork-revisions/:revisionId/approvals', field: 'eventTime', role: 'staff', refusal: 'EVENT_TIME_REQUIRED', creates: false },
    { route: 'POST /api/maker-purchase-orders/:poId/send-evidence', field: 'sentAt', role: 'admin', refusal: 'INVALID_DATE', creates: false },
    { route: 'POST /api/maker-purchase-orders/:poId/accept-evidence', field: 'acceptedAt', role: 'admin', refusal: 'INVALID_DATE', creates: false },
    { route: 'POST /api/maker-purchase-orders/:poId/provisional-acceptance', field: 'acceptedAt', role: 'admin', refusal: 'INVALID_DATE', creates: false },
    { route: 'POST /api/film-supply-orders/:orderId/receipt-assumption', field: 'assumedAt', role: 'staff', refusal: 'INVALID_RECEIPT_ASSUMED_AT', creates: false }
  ];

  it('refuses dates the database cannot store on every date-reading route (year 10000+, JS max) with the route code', async () => {
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const target of DATE_ROUTES) {
      for (const value of ['+010000-01-01T00:00:00.000Z', '10000-01-01T00:00:00Z', '+275760-09-13T00:00:00.000Z']) {
        let body: Record<string, unknown> = {};
        try { body = template(target.route); } catch { body = {}; }
        setPath(body, target.field, value);
        const response = await send(target.role, 'POST', fill(target.route), body);
        const ok = response.status === 422 && response.json?.code === target.refusal;
        if (!ok) failures.push(`${target.route} ${target.field} ${value}: ${response.status} ${response.json?.code ?? ''}`);
      }
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
  });

  it('still accepts the largest storable date (9999-12-31T23:59:59.999Z) where the route creates a row', async () => {
    const failures: string[] = [];
    for (const target of DATE_ROUTES.filter((item) => item.creates)) {
      let body: Record<string, unknown> = template(target.route);
      if (target.prepare) body = { ...body, ...target.prepare() };
      setPath(body, target.field, '9999-12-31T23:59:59.999Z');
      if (body.poNumber !== undefined) body.poNumber = tag();
      const response = await send(target.role, 'POST', fill(target.route), body);
      if (![200, 201].includes(response.status)) failures.push(`${target.route} ${target.field}: ${response.status} ${response.json?.code ?? ''}`);
    }
    expect(failures).toEqual([]);
  });

  it('keeps the lower date boundary exact on the real routes: 0000-12-31T23:59:59.999Z is refused, 0001-01-01T00:00:00.000Z is accepted', async () => {
    const creating = DATE_ROUTES.filter((item) => item.creates);
    expect(creating.length).toBeGreaterThanOrEqual(2);
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const target of creating) {
      let body: Record<string, unknown> = { ...template(target.route), ...(target.prepare?.() ?? {}) };
      setPath(body, target.field, '0000-12-31T23:59:59.999Z');
      const refused = await send(target.role, 'POST', fill(target.route), body);
      if (refused.status !== 422 || refused.json?.code !== target.refusal) failures.push(`below ${target.route} ${target.field}: ${refused.status} ${refused.json?.code ?? ''}`);
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
    for (const target of creating) {
      const body: Record<string, unknown> = { ...template(target.route), ...(target.prepare?.() ?? {}) };
      setPath(body, target.field, '0001-01-01T00:00:00.000Z');
      if (body.poNumber !== undefined) body.poNumber = tag();
      const accepted = await send(target.role, 'POST', fill(target.route), body);
      if (![200, 201].includes(accepted.status)) failures.push(`at ${target.route} ${target.field}: ${accepted.status} ${accepted.json?.code ?? ''}`);
    }
    expect(failures).toEqual([]);
  });

  it('refuses quantities that round to zero at numeric(14,3) with INVALID_QUANTITY (422), never a 500 from the CHECK', async () => {
    let sequence = 800000;
    const entries: Array<{ route: string; field: string; key: 'lineNumber' | 'deliverySequence' }> = [
      { route: 'POST /api/film-supply-orders/:orderId/lines', field: 'orderedQuantity', key: 'lineNumber' },
      { route: 'POST /api/film-supply-orders/:orderId/deliveries', field: 'deliveredQuantity', key: 'deliverySequence' },
      { route: 'POST /api/filling-orders/:orderId/lines', field: 'orderedQuantity', key: 'lineNumber' },
      { route: 'POST /api/filling-orders/:orderId/deliveries', field: 'deliveredQuantity', key: 'deliverySequence' }
    ];
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const entry of entries) {
      for (const value of [0.00049, 1e-7, 0.0004999999]) {
        const body = template(entry.route);
        setPath(body, entry.field, value);
        body[entry.key] = ++sequence;
        const response = await send('staff', 'POST', fill(entry.route), body);
        if (response.status !== 422 || response.json?.code !== 'INVALID_QUANTITY') failures.push(`${entry.route} ${value}: ${response.status} ${response.json?.code ?? ''}`);
      }
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
    // The smallest storable quantity still goes through on every one of those entries.
    for (const entry of entries) {
      const body = template(entry.route);
      setPath(body, entry.field, 0.001);
      body[entry.key] = ++sequence;
      const response = await send('staff', 'POST', fill(entry.route), body);
      expect([entry.route, response.status]).toEqual([entry.route, 201]);
    }
  });

  it('logs the net with the SQLSTATE and path only: no SQL text, value, message or whole error object', async () => {
    for (const code of ['22003', '22007', '22008', '22009', '22021', '22P02', '54000']) {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        const response = await send('admin', 'POST', `/api/__test__/db-error/${code}`, {});
        expect(response.status).toBe(422);
        const calls = spy.mock.calls;
        expect(calls, code).toHaveLength(1);
        expect(calls[0], code).toHaveLength(1);
        expect(calls[0]![0], code).toBe(`[api] DB_INPUT_REJECTED sqlstate=${code} path=/api/__test__/db-error/${code}`);
        const logged = JSON.stringify(calls);
        for (const secret of ['SECRETSQL', 'SECRETVALUE', 'secrettable', 'hidden database detail']) expect(logged, `${code} ${secret}`).not.toContain(secret);
      } finally {
        spy.mockRestore();
      }
    }
  });
});
