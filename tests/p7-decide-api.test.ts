/**
 * p7/decide (owner decisions 2026-11-29) on the real routes and the drizzle
 * write path against kanei_crm_mvp_test:
 *
 * 1. A project's name is changed by the representative only: staff (assigned or
 *    not) get the CEO_ONLY answer of every other representative-only write,
 *    viewer/auditor READ_ONLY_ROLE, and no row or audit record changes.
 * 2. A quantity finer than its numeric(14,3) column is refused with 422 on every
 *    quantity entry (never rounded); 12.345 and 12.3450 are still accepted.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { sql } from 'drizzle-orm';
import { accounts, createDatabase, projectAssignments, projects, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { readFileSync } from 'node:fs';
import { ERROR_MESSAGES_JA } from '../apps/api/src/error-codes.js';
import { ERROR_DICTIONARY } from '../apps/web/src/lib/error-dictionary-data.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-decide API tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

type Role = 'admin' | 'staff' | 'staffOther' | 'viewer' | 'auditor';
const roles: Role[] = ['admin', 'staff', 'staffOther', 'viewer', 'auditor'];
const ids: Record<Role | 'customer' | 'seven' | 'maker' | 'project', string> = {
  admin: uuidv7(), staff: uuidv7(), staffOther: uuidv7(), viewer: uuidv7(), auditor: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(), project: uuidv7()
};
const ORIGINAL_NAME = '決定前の案件名';
let app: ReturnType<typeof createApp>;
const tokens = {} as Record<Role, string>;
const fx: Record<string, string> = {};

let requestCount = 0;
let serial = 0;
const tag = () => `dc${Date.now().toString(36)}${String(++serial).padStart(3, '0')}`;

async function send(role: Role, method: string, url: string, body?: unknown) {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    cookie: `${SESSION_COOKIE}=${tokens[role]}`
  };
  if (method !== 'GET') headers['idempotency-key'] = `p7decide-${Date.now().toString(36)}-${++requestCount}`;
  const response = await app.request(url, body === undefined ? { method, headers } : { method, headers, body: JSON.stringify(body) });
  const text = await response.text();
  let json: any = null;
  try { json = JSON.parse(text); } catch { json = null; }
  return { status: response.status, json, text };
}

async function make(role: Role, method: string, url: string, body: unknown) {
  const response = await send(role, method, url, body);
  if (![200, 201].includes(response.status)) throw new Error(`fixture ${method} ${url}: ${response.status} ${response.text}`);
  return response.json;
}

/** Every public table except the request bookkeeping (idempotency keys, sessions), as one digest. */
async function snapshotAll(): Promise<string> {
  const tables = (await pool.query(
    "select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name not in ('idempotency_keys','sessions') order by 1"
  )).rows.map((row: any) => row.table_name as string);
  const row = (await pool.query(`select ${tables.map((table) => `(select md5(coalesce(string_agg(x::text, ',' order by x::text), '')) from ${table} x) as "${table}"`).join(', ')}`)).rows[0] as Record<string, string>;
  return tables.map((table) => `${table}:${row[table]}`).join('\n');
}

async function countAudit(action?: string): Promise<number> {
  const result = action
    ? await pool.query('select count(*)::int as n from audit_events where action = $1', [action])
    : await pool.query('select count(*)::int as n from audit_events');
  return result.rows[0].n as number;
}

async function projectName(): Promise<string> {
  return (await pool.query('select name from projects where id = $1', [ids.project])).rows[0].name as string;
}

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'p7decide-docstore-'));
  await db.execute(sql`truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade`);
  await db.insert(users).values(roles.map((role) => ({
    id: ids[role], username: `${role.toLowerCase()}_p7decide`, passwordHash: 'not-a-login-hash',
    displayName: `合成${role}決定`, role: role === 'staffOther' ? 'staff' : role
  })) as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '決定顧客', role: 'end_customer', externalCode: 'DC-CUST' },
    { id: ids.seven, name: '決定セブン', role: 'seven', externalCode: 'DC-SEVEN' },
    { id: ids.maker, name: '決定メーカー', role: 'maker', externalCode: 'DC-MAKER' }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.project, code: 'DC-A', name: ORIGINAL_NAME, businessUnit: 'F1', route: 'F1', leadSource: 'KANEI',
    status: 'DRAFT', endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker,
    createdByUserId: ids.admin, createdAt: now, updatedAt: now
  } as any);
  await db.insert(projectAssignments).values((['staff', 'viewer', 'auditor'] as const).map((role) => ({
    id: uuidv7(), userId: ids[role], projectId: ids.project
  })) as any);
  for (const role of roles) {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({
      id: uuidv7(), userId: ids[role],
      tokenHash: sessionTokenHashForRole(tokenHash, role === 'staffOther' ? 'staff' : role),
      expiresAt: new Date(now.getTime() + 6 * 3600_000)
    });
    tokens[role] = token;
  }
  app = createApp({ db: db as any });

  const po = await make('staff', 'POST', `/api/projects/${ids.project}/seven-purchase-orders`, { poNumber: tag(), officialRegisteredAt: '2026-11-20T09:00:00.000Z' });
  fx.sevenPoId = po.id;
  await make('staff', 'POST', `/api/seven-purchase-orders/${po.id}/verification-checklist`, {
    issuerNameRecorded: true, issuerName: '発行者', documentNumberRecorded: true, documentNumber: tag(),
    issueDateRecorded: true, issueDate: '2026-11-11', sendingChannelRecorded: true, sendingChannel: 'メール',
    pastTransactionCompared: true, pastTransactionNote: '突合', quoteCompared: true, quoteMatchesPo: true,
    quoteComparisonNote: '一致', tamperHints: '', uncertain: false,
    confirmationReplyRecorded: false, confirmationReplyNote: '', verificationNote: '照合'
  });
  const film = await make('staff', 'POST', `/api/projects/${ids.project}/film-supply-orders`, {
    code: tag(), paymentTerms: 'prepaid', sevenPurchaseOrderId: po.id,
    lines: [{ lineNumber: 1, description: 'フィルム', orderedQuantity: 100, unit: 'sheets' }]
  });
  fx.filmOrderId = film.id; fx.filmLineId = film.lines[0].id;
  const filling = await make('staff', 'POST', `/api/projects/${ids.project}/filling-orders`, {
    code: tag(), lines: [{ lineNumber: 1, description: '充填', orderedQuantity: 100, unit: 'pods' }]
  });
  fx.fillingOrderId = filling.id; fx.fillingLineId = filling.lines[0].id;
});

afterAll(async () => { await pool.end(); });

describe('1. a project name is changed by the representative only', () => {
  it.each([
    ['staff', 403, 'CEO_ONLY'],
    ['staffOther', 403, 'CEO_ONLY'],
    ['viewer', 403, 'READ_ONLY_ROLE'],
    ['auditor', 403, 'READ_ONLY_ROLE']
  ] as const)('%s: PATCH name is refused with %s %s; no row and no audit record change', async (role, status, code) => {
    const before = await snapshotAll();
    const auditBefore = await countAudit();
    const answer = await send(role, 'PATCH', `/api/projects/${ids.project}`, { name: `担当者の名前${tag()}` });
    expect(answer.status, answer.text).toBe(status);
    expect(answer.json).toMatchObject({ code, error: code === 'CEO_ONLY' ? 'この操作は代表者だけが行えます' : expect.any(String) });
    expect(await projectName()).toBe(ORIGINAL_NAME);
    expect(await countAudit()).toBe(auditBefore);
    expect(await snapshotAll()).toBe(before);
  });

  it('the staff refusal is the same answer as the other representative-only project writes', async () => {
    const rename = await send('staff', 'PATCH', `/api/projects/${ids.project}`, { name: '同じ答え' });
    const create = await send('staff', 'POST', '/api/projects', {
      code: tag(), name: '担当者の新規', route: 'F1',
      endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker
    });
    const stop = await send('staff', 'PATCH', `/api/projects/${ids.project}/activation`, { isActive: false });
    expect([rename.status, rename.json.code]).toEqual([create.status, create.json.code]);
    expect([stop.status, stop.json.code]).toEqual([rename.status, rename.json.code]);
  });

  it('staff keeps the project work it already had (adds a film order line) while the name stays', async () => {
    const line = await send('staff', 'POST', `/api/film-supply-orders/${fx.filmOrderId}/lines`, {
      lineNumber: 50, description: '担当者の追加明細', orderedQuantity: 2, unit: 'sheets'
    });
    expect(line.status, line.text).toBe(201);
    expect(await projectName()).toBe(ORIGINAL_NAME);
  });

  it('admin still renames, with exactly one PROJECT_RENAMED record', async () => {
    const renamedBefore = await countAudit('PROJECT_RENAMED');
    const answer = await send('admin', 'PATCH', `/api/projects/${ids.project}`, { name: '代表が決めた名前' });
    expect(answer.status, answer.text).toBe(200);
    expect(answer.json).toMatchObject({ name: '代表が決めた名前', changed: true });
    expect(await projectName()).toBe('代表が決めた名前');
    expect(await countAudit('PROJECT_RENAMED')).toBe(renamedBefore + 1);
  });
});

type Entry = { name: string; method: string; url: () => string; role: Role; body: (quantity: unknown) => any; read: (json: any) => string };
const ENTRIES: Entry[] = [
  {
    name: 'film order create (lines)', method: 'POST', role: 'staff', url: () => `/api/projects/${ids.project}/film-supply-orders`,
    body: (q) => ({ code: tag(), paymentTerms: 'prepaid', sevenPurchaseOrderId: fx.sevenPoId, lines: [{ lineNumber: 1, description: '数量', orderedQuantity: q, unit: 'sheets' }] }),
    read: (json) => json.lines[0].orderedQuantity
  },
  {
    name: 'film order line add', method: 'POST', role: 'staff', url: () => `/api/film-supply-orders/${fx.filmOrderId}/lines`,
    body: (q) => ({ lineNumber: 100 + (++serial), description: '数量', orderedQuantity: q, unit: 'sheets' }),
    read: (json) => json.orderedQuantity
  },
  {
    name: 'film delivery', method: 'POST', role: 'staff', url: () => `/api/film-supply-orders/${fx.filmOrderId}/deliveries`,
    body: (q) => ({ filmSupplyOrderLineId: fx.filmLineId, deliveredQuantity: q, unit: 'sheets', deliverySequence: 100 + (++serial) }),
    read: (json) => json.deliveredQuantity
  },
  {
    name: 'filling order create (lines)', method: 'POST', role: 'staff', url: () => `/api/projects/${ids.project}/filling-orders`,
    body: (q) => ({ code: tag(), lines: [{ lineNumber: 1, description: '数量', orderedQuantity: q, unit: 'pods' }] }),
    read: (json) => json.lines[0].orderedQuantity
  },
  {
    name: 'filling order line add', method: 'POST', role: 'staff', url: () => `/api/filling-orders/${fx.fillingOrderId}/lines`,
    body: (q) => ({ lineNumber: 100 + (++serial), description: '数量', orderedQuantity: q, unit: 'pods' }),
    read: (json) => json.orderedQuantity
  },
  {
    name: 'filling delivery', method: 'POST', role: 'staff', url: () => `/api/filling-orders/${fx.fillingOrderId}/deliveries`,
    body: (q) => ({ fillingOrderLineId: fx.fillingLineId, deliveredQuantity: q, unit: 'pods', deliverySequence: 100 + (++serial) }),
    read: (json) => json.deliveredQuantity
  },
  {
    name: 'seven PO supply order (lines)', method: 'POST', role: 'staff', url: () => `/api/seven-purchase-orders/${fx.sevenPoId}/supply-orders`,
    body: (q) => ({ code: tag(), paymentTerms: 'prepaid', lines: [{ lineNumber: 1, description: '数量', orderedQuantity: q, unit: 'sheets' }] }),
    read: (json) => json.lines[0].orderedQuantity
  }
];

const REFUSED_NUMBERS: unknown[] = [12.3456, 0.0004, 1e-7, 0.0004999999, 0, -0.01, -1];

describe('2. a quantity finer than 3 decimal places is refused, never rounded', () => {
  it.each(ENTRIES.map((entry) => [entry.name, entry] as const))('%s: 12.3456 / 0.0004 / 1e-7 / 0 / -0.01 / -1 → 422 INVALID_QUANTITY, nothing stored', async (_name, entry) => {
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const quantity of REFUSED_NUMBERS) {
      const answer = await send(entry.role, entry.method, entry.url(), entry.body(quantity));
      if (answer.status !== 422 || answer.json?.code !== 'INVALID_QUANTITY') failures.push(`${quantity}: ${answer.status} ${answer.text}`);
      else if (answer.json.error !== '数量は0より大きい数で、小数は3桁まで入力してください（例 1000 / 12.5）。') failures.push(`${quantity}: text ${answer.json.error}`);
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
  });

  it.each(ENTRIES.map((entry) => [entry.name, entry] as const))('%s: exactly 3 places (12.345, JSON 12.3450, 0.001) is stored as written', async (_name, entry) => {
    for (const [quantity, stored] of [[12.345, '12.345'], [0.001, '0.001']] as const) {
      const answer = await send(entry.role, entry.method, entry.url(), entry.body(quantity));
      expect([quantity, answer.status], answer.text).toEqual([quantity, 201]);
      expect(entry.read(answer.json)).toBe(stored);
    }
    // A JSON number keeps no trailing zeros: the text 12.3450 is the value 12.345.
    const raw = JSON.stringify(entry.body(12.345)).replace('12.345', '12.3450');
    expect(raw).toContain('12.3450');
    const response = await app.request(entry.url(), {
      method: entry.method,
      headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${tokens[entry.role]}`, 'idempotency-key': `p7decide-raw-${++requestCount}` },
      body: raw
    });
    const json = await response.json() as any;
    expect(response.status, JSON.stringify(json)).toBe(201);
    expect(entry.read(json)).toBe('12.345');
  });

  it('seven PO order facts (text quantity): 12.3456 / 0.0004 / 1e-7 / 0 / -0.01 / -1 → 422, nothing stored', async () => {
    const before = await snapshotAll();
    const failures: string[] = [];
    for (const quantity of ['12.3456', '0.0004', '1e-7', '0.000', '0', '-0.01', '-1', '12.3450001']) {
      const answer = await send('staff', 'PUT', `/api/seven-purchase-orders/${fx.sevenPoId}/order-facts`, { orderedQuantity: quantity, orderedUnit: 'sheets' });
      if (answer.status !== 422 || answer.json?.code !== 'SEVEN_PO_ORDER_FACTS_INVALID') failures.push(`${quantity}: ${answer.status} ${answer.text}`);
      else if (answer.json.error !== ERROR_MESSAGES_JA.SEVEN_PO_ORDER_FACTS_INVALID) failures.push(`${quantity}: text ${answer.json.error}`);
    }
    expect(failures).toEqual([]);
    expect(await snapshotAll()).toBe(before);
  });

  it.each([
    ['12.345', '12.345'],
    ['12.3450', '12.345'],
    ['1000', '1000.000'],
    ['1e3', '1000.000']
  ])('seven PO order facts: %s is accepted and stored as %s', async (typed, stored) => {
    const answer = await send('staff', 'PUT', `/api/seven-purchase-orders/${fx.sevenPoId}/order-facts`, { orderedQuantity: typed, orderedUnit: 'sheets' });
    expect(answer.status, answer.text).toBe(200);
    const row = (await pool.query('select ordered_quantity::text as q from seven_po_order_facts where seven_purchase_order_id = $1', [fx.sevenPoId])).rows[0];
    expect(row.q).toBe(stored);
  });
});

describe('2b. p7/decide L-1 / L-6: the largest quantity is the column\'s 11 integer digits', () => {
  it.each(ENTRIES.map((entry) => [entry.name, entry] as const))('%s: 100000000000 and 999999999999.999 → 422 INVALID_QUANTITY (not the DB net), nothing stored', async (_name, entry) => {
    const before = await snapshotAll();
    for (const quantity of [100_000_000_000, 999_999_999_999.999]) {
      const answer = await send(entry.role, entry.method, entry.url(), entry.body(quantity));
      expect([quantity, answer.status, answer.json?.code], answer.text).toEqual([quantity, 422, 'INVALID_QUANTITY']);
      expect(answer.json.error).toBe('数量は0より大きい数で、小数は3桁まで入力してください（例 1000 / 12.5）。');
    }
    expect(await snapshotAll()).toBe(before);
  });

  it.each(ENTRIES.map((entry) => [entry.name, entry] as const))('%s: 99999999999.999 (the column maximum) is stored as written', async (_name, entry) => {
    const answer = await send(entry.role, entry.method, entry.url(), entry.body(99_999_999_999.999));
    expect(answer.status, answer.text).toBe(201);
    expect(entry.read(answer.json)).toBe('99999999999.999');
  });

  it('seven PO order facts: "100000000000" → 422 and nothing stored; "99999999999.999" is stored', async () => {
    const before = await snapshotAll();
    for (const typed of ['100000000000', '999999999999.999', '1e11']) {
      const refused = await send('staff', 'PUT', `/api/seven-purchase-orders/${fx.sevenPoId}/order-facts`, { orderedQuantity: typed, orderedUnit: 'sheets' });
      expect([typed, refused.status, refused.json?.code], refused.text).toEqual([typed, 422, 'SEVEN_PO_ORDER_FACTS_INVALID']);
    }
    expect(await snapshotAll()).toBe(before);
    const saved = await send('staff', 'PUT', `/api/seven-purchase-orders/${fx.sevenPoId}/order-facts`, { orderedQuantity: '99999999999.999', orderedUnit: 'sheets' });
    expect(saved.status, saved.text).toBe(200);
    const row = (await pool.query('select ordered_quantity::text as q from seven_po_order_facts where seven_purchase_order_id = $1', [fx.sevenPoId])).rows[0];
    expect(row.q).toBe('99999999999.999');
  });
});

describe('p7/decide L-3: the seven PO order-facts refusal has one sentence (API, ERROR_CODES.md, screen dictionary)', () => {
  const sentence = ERROR_MESSAGES_JA.SEVEN_PO_ORDER_FACTS_INVALID!;

  it('the document and the screen dictionary carry the same sentence as the API list', () => {
    const documented = readFileSync(path.resolve('docs/api/ERROR_CODES.md'), 'utf8')
      .split('\n').find((line) => line.startsWith('| \`SEVEN_PO_ORDER_FACTS_INVALID\` |'));
    expect(documented?.split(' | ')[2]).toBe(sentence);
    expect(ERROR_DICTIONARY.SEVEN_PO_ORDER_FACTS_INVALID!.ja).toBe(`${sentence}。`);
  });

  it.each([
    ['a too-fine quantity', { orderedQuantity: '12.3456', orderedUnit: 'sheets' }],
    ['a quantity without its unit', { orderedQuantity: '12', orderedUnit: null }],
    ['an amount with 3 decimals', { totalAmount: '1.005', currency: 'JPY' }],
    ['a lower-case currency', { totalAmount: '5', currency: 'jpy' }]
  ])('the route answers %s with exactly that sentence', async (_name, body) => {
    const answer = await send('admin', 'PUT', `/api/seven-purchase-orders/${fx.sevenPoId}/order-facts`, body);
    expect([answer.status, answer.json?.code], answer.text).toEqual([422, 'SEVEN_PO_ORDER_FACTS_INVALID']);
    expect(answer.json.error).toBe(sentence);
  });
});
