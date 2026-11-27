import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) {
  throw new Error('p7-csv tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

// Synthetic personal data only: these strings must never reach a non-representative file or an audit row.
const PII = { name: '合成顧客CSV株式会社', postal: '100-0005', address: '東京都合成区テスト1-2-3', phone: '03-0000-0042' };
const BOM = '﻿';

const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(), outsider: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(),
  project: uuidv7(), small: uuidv7(), empty: uuidv7(), sevenPo: uuidv7()
};
const tokens: Record<string, string> = {};

async function insertUser(id: string, key: string, role: 'admin' | 'staff' | 'viewer' | 'auditor') {
  await db.execute(sql`
    insert into users (id, username, password_hash, display_name, role)
    values (${id}, ${`p7csv_${key}`}, 'not-a-login-hash', ${`合成CSV-${key}`}, ${role})
  `);
  const { token, tokenHash } = issueToken();
  tokens[key] = token;
  await db.execute(sql`
    insert into sessions (id, user_id, token_hash, expires_at)
    values (${uuidv7()}, ${id}, ${sessionTokenHashForRole(tokenHash, role)}, now() + interval '1 hour')
  `);
}

async function truncateAll() {
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, film_supply_orders, filling_order_lines, filling_orders,
      artwork_revisions, artwork_approval_events, documents, document_versions,
      maker_po_send_manual_verifications, maker_po_events, maker_purchase_orders,
      maker_po_display_numbers, seven_purchase_orders, pre_order_references,
      commission_readiness, idempotency_keys, sessions, project_assignments,
      projects, accounts, users cascade
  `);
}

async function insertOrder(projectId: string, code: string, at: string, extra: { status?: string; sevenPo?: string | null } = {}) {
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, status, seven_purchase_order_id, payment_terms, created_by_user_id, created_at, updated_at)
    values (${uuidv7()}, ${projectId}, ${code}, ${extra.status ?? 'DRAFT'}::film_supply_order_status, ${extra.sevenPo ?? null}, 'prepaid', ${ids.staff}, ${at}, ${at})
  `);
}

beforeAll(async () => {
  await truncateAll();
  await insertUser(ids.admin, 'admin', 'admin');
  await insertUser(ids.staff, 'staff', 'staff');
  await insertUser(ids.viewer, 'viewer', 'viewer');
  await insertUser(ids.auditor, 'auditor', 'auditor');
  await insertUser(ids.outsider, 'outsider', 'viewer');
  await db.execute(sql`
    insert into accounts (id, name, role, external_code, postal_code, address, phone) values
      (${ids.customer}, ${PII.name}, 'end_customer', 'P7CSV-C', ${PII.postal}, ${PII.address}, ${PII.phone}),
      (${ids.seven}, '合成セブンCSV', 'seven', 'P7CSV-S', null, null, null),
      (${ids.maker}, '合成メーカーCSV', 'maker', 'P7CSV-M', null, null, null)
  `);
  await db.execute(sql`
    insert into projects (id, code, name, business_unit, route, lead_source, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values
      (${ids.project}, 'P7CSV.MAIN', '合成案件CSV', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.small}, 'P7CSV.SMALL', '合成小案件CSV', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.empty}, 'P7CSV.EMPTY', '合成空案件CSV', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin})
  `);
  await db.execute(sql`insert into seven_purchase_orders (id, project_id, po_number, created_by_user_id) values (${ids.sevenPo}, ${ids.project}, 'SEVEN-CSV-001', ${ids.staff})`);
  for (const userId of [ids.staff, ids.viewer, ids.auditor]) {
    for (const projectId of [ids.project, ids.small]) {
      await db.execute(sql`insert into project_assignments (id, user_id, project_id) values (${uuidv7()}, ${userId}, ${projectId})`);
    }
  }
  await insertOrder(ids.project, 'FSO-CSV-001', '2026-11-01T00:00:01Z', { sevenPo: ids.sevenPo });
  await insertOrder(ids.project, 'FSO-CSV-002', '2026-11-01T00:00:02Z');
  await insertOrder(ids.project, '=cmd|\' /C calc\'!A0', '2026-11-01T00:00:03Z');
  await insertOrder(ids.project, 'FSO,"quoted"\nline', '2026-11-01T00:00:04Z', { status: 'ON_HOLD' });
  for (let index = 1; index <= 6; index += 1) await insertOrder(ids.small, `FSO-SMALL-${index}`, `2026-11-02T00:00:0${index}Z`, { status: index <= 2 ? 'ON_HOLD' : 'DRAFT' });
  // Audit rows with a formula-looking id, a comma/quote JSON state, and a JST day boundary.
  await db.execute(sql`
    insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at, request_metadata) values
      (${uuidv7()}, ${ids.project}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', '=HYPERLINK("http://x","y")', null,
       ${JSON.stringify({ note: 'a,b "q"', code: 'X' })}::jsonb, '2026-11-10T14:59:59Z', '{"operation":"film_order:create"}'::jsonb),
      (${uuidv7()}, ${ids.project}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'day-two', null,
       '{"code":"Y"}'::jsonb, '2026-11-10T15:00:00Z', null),
      (${uuidv7()}, ${ids.project}, ${ids.admin}, 'PARTNER_PROFILE_UPDATED', 'account', ${ids.customer}, null,
       ${JSON.stringify({ address: PII.address })}::jsonb, '2026-11-11T00:00:00Z', null),
      (${uuidv7()}, null, ${ids.admin}, 'PARTNER_PROFILE_UPDATED', 'account', ${ids.customer}, null,
       ${JSON.stringify({ address: PII.address })}::jsonb, '2026-11-11T00:00:01Z', null)
  `);
});

afterAll(async () => {
  await truncateAll();
  await pool.end();
});

afterEach(() => {
  delete process.env.KANEI_EXPORT_MAX_ROWS;
});

const app = createApp({ db });
function call(key: string | null, path: string) {
  return app.request(path, { method: 'GET', headers: key ? { cookie: `${SESSION_COOKIE}=${tokens[key]}` } : {} });
}
const ordersPath = (projectId: string, query = '') => `/api/projects/${projectId}/exports/film-supply-orders.csv${query}`;
const auditPath = (projectId: string, query = '') => `/api/projects/${projectId}/exports/audit-events.csv${query}`;

/** RFC 4180 reader: quoted cells, doubled quotes, CR/LF inside quotes. */
function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let quoted = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]!;
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') { cell += '"'; index += 1; }
      else if (char === '"') quoted = false;
      else cell += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') { row.push(cell); cell = ''; }
    else if (char === '\r' && text[index + 1] === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; index += 1; }
    else cell += char;
  }
  return rows;
}

async function body(response: Response): Promise<string> {
  return new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer());
}

describe('p7 csv: order ledger rows and columns follow the role', () => {
  it('admin gets the file with BOM, safe name, no-store, and the customer block', async () => {
    const response = await call('admin', ordersPath(ids.project));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="film-supply-orders_P7CSV_MAIN_\d{8}\.csv"$/);
    const text = await body(response);
    expect(text.startsWith(BOM)).toBe(true);
    const rows = parseCsv(text.slice(1));
    expect(rows[0]).toEqual(expect.arrayContaining(['顧客名', '顧客郵便番号', '顧客住所', '顧客電話', 'セブン化学発注書番号']));
    expect(rows).toHaveLength(5);
    const header = rows[0]!;
    const first = rows[1]!;
    expect(first[header.indexOf('顧客名')]).toBe(PII.name);
    expect(first[header.indexOf('顧客郵便番号')]).toBe(PII.postal);
    expect(first[header.indexOf('顧客住所')]).toBe(PII.address);
    expect(first[header.indexOf('顧客電話')]).toBe(PII.phone);
    expect(first[header.indexOf('セブン化学発注書番号')]).toBe('SEVEN-CSV-001');
  });

  it.each(['staff', 'viewer', 'auditor'])('%s gets the same rows with no customer columns at all and no personal value anywhere in the file', async (key) => {
    const response = await call(key, ordersPath(ids.project));
    expect(response.status).toBe(200);
    const text = await body(response);
    const rows = parseCsv(text.slice(1));
    const header = rows[0]!;
    expect(header.some((name) => name.startsWith('顧客'))).toBe(false);
    for (const value of Object.values(PII)) expect(text).not.toContain(value);
    expect(rows).toHaveLength(5);
    const adminRows = parseCsv((await body(await call('admin', ordersPath(ids.project)))).slice(1));
    expect(rows.slice(1).map((row) => row[1])).toEqual(adminRows.slice(1).map((row) => row[1]));
    if (key === 'viewer') {
      expect(header).not.toContain('セブン化学発注書番号');
      expect(text).not.toContain('SEVEN-CSV-001');
    } else {
      expect(header).toContain('セブン化学発注書番号');
    }
  });

  it('lists the same orders as the order list API for the same role', async () => {
    const list = await call('viewer', `/api/projects/${ids.project}/film-supply-orders`);
    const listed = ((await list.json()) as { orders: Array<{ code: string }> }).orders.map((order) => order.code).sort();
    const exported = parseCsv((await body(await call('viewer', ordersPath(ids.project)))).slice(1)).slice(1).map((row) => row[1]!.replace(/^'/, '')).sort();
    expect(exported).toEqual(listed);
  });

  it('refuses a user who cannot open the project, a missing session, a bad id and an unknown project', async () => {
    expect((await call('outsider', ordersPath(ids.project))).status).toBe(403);
    expect((await call(null, ordersPath(ids.project))).status).toBe(401);
    expect((await call('admin', ordersPath('not-a-uuid'))).status).toBe(400);
    expect((await call('admin', ordersPath(uuidv7()))).status).toBe(404);
  });

  it('filters by status and refuses unknown statuses and unknown parameters', async () => {
    const held = parseCsv((await body(await call('admin', ordersPath(ids.project, '?status=ON_HOLD')))).slice(1));
    expect(held).toHaveLength(2);
    expect(held[1]![2]).toBe('ON_HOLD');
    expect((await call('admin', ordersPath(ids.project, '?status=NOPE'))).status).toBe(422);
    expect((await call('admin', ordersPath(ids.project, '?cursor=x'))).status).toBe(422);
  });
});

describe('p7 csv: audit record is the representative only', () => {
  it.each(['staff', 'viewer', 'auditor', 'outsider'])('%s is refused with 403 and no body of rows', async (key) => {
    const response = await call(key, auditPath(ids.project));
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe('FORBIDDEN');
  });

  it('refuses a missing session with 401', async () => {
    expect((await call(null, auditPath(ids.project))).status).toBe(401);
  });

  it('admin gets BOM, header, role-bearing actor columns, the partner rows, and the safe name', async () => {
    const response = await call('admin', auditPath(ids.project));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toMatch(/^attachment; filename="audit-events_P7CSV_MAIN_\d{8}\.csv"$/);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await body(response);
    expect(text.startsWith(BOM)).toBe(true);
    const rows = parseCsv(text.slice(1));
    expect(rows[0]).toEqual(['発生日時', '操作者', '操作者の役割', '操作', '対象の種類', '対象ID', '変更前', '変更後', '要求の記録']);
    // 2 creations + 1 project-bound profile row + 1 company-wide profile row of this project's customer.
    expect(rows.slice(1).filter((row) => row[3] === 'PARTNER_PROFILE_UPDATED')).toHaveLength(2);
    const created = rows.slice(1).find((row) => row[3] === 'FILM_SUPPLY_ORDER_CREATED')!;
    expect(created[1]).toBe('合成CSV-staff');
    expect(created[2]).toBe('staff');
    expect(created[4]).toBe('film_supply_order');
  });

  it('applies the action, entity and Japan-day filters', async () => {
    const byAction = parseCsv((await body(await call('admin', auditPath(ids.project, '?action=FILM_SUPPLY_ORDER_CREATED')))).slice(1));
    expect(byAction.slice(1).every((row) => row[3] === 'FILM_SUPPLY_ORDER_CREATED')).toBe(true);
    expect(byAction).toHaveLength(3);
    // 2026-11-10T14:59:59Z is Nov 10 23:59:59 JST; 15:00:00Z is Nov 11 00:00:00 JST.
    const tenth = parseCsv((await body(await call('admin', auditPath(ids.project, '?from=2026-11-10&to=2026-11-10')))).slice(1));
    expect(tenth).toHaveLength(2);
    expect(tenth[1]![5]).toBe("'=HYPERLINK(\"http://x\",\"y\")");
    const eleventh = parseCsv((await body(await call('admin', auditPath(ids.project, '?entityId=day-two&from=2026-11-11&to=2026-11-11')))).slice(1));
    expect(eleventh).toHaveLength(2);
    expect(eleventh[1]![5]).toBe('day-two');
  });

  it('refuses malformed filters with 422', async () => {
    for (const query of ['?from=2026-02-30', '?from=11/10', '?from=2026-11-12&to=2026-11-10', '?action=lower', '?action=A%27%3B--', '?entityId=a%20b', '?order=desc']) {
      expect((await call('admin', auditPath(ids.project, query))).status, query).toBe(422);
    }
  });
});

describe('p7 csv: injection and quoting inside real files', () => {
  it('neutralises a formula-looking order code and a formula-looking audit target id', async () => {
    const orders = parseCsv((await body(await call('admin', ordersPath(ids.project)))).slice(1));
    expect(orders.map((row) => row[1])).toContain("'=cmd|' /C calc'!A0");
    expect(orders.slice(1).every((row) => !/^[=+\-@\t\r]/.test(row[1]!))).toBe(true);
    const audit = parseCsv((await body(await call('admin', auditPath(ids.project)))).slice(1));
    expect(audit.slice(1).every((row) => row.every((cell) => !/^[=+@\t\r]/.test(cell)))).toBe(true);
    expect(audit.map((row) => row[5])).toContain("'=HYPERLINK(\"http://x\",\"y\")");
  });

  it('quotes a comma, quotes and a line break so the file reads back to the same values', async () => {
    const text = await body(await call('admin', ordersPath(ids.project)));
    const rows = parseCsv(text.slice(1));
    expect(rows.map((row) => row[1])).toContain('FSO,"quoted"\nline');
    expect(text).toContain('"FSO,""quoted""\nline"');
    expect(new Set(rows.map((row) => row.length)).size).toBe(1);
    const audit = parseCsv((await body(await call('admin', auditPath(ids.project)))).slice(1));
    const state = audit.find((row) => row[5]!.includes('HYPERLINK'))![7]!;
    expect(JSON.parse(state)).toEqual({ note: 'a,b "q"', code: 'X' });
  });
});

describe('p7 csv: the upper limit', () => {
  it('answers 422 EXPORT_TOO_LARGE with limit and count, no file, and no export record, when the rows exceed the limit', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '5';
    const before = await exportRecords(ids.small);
    const response = await call('admin', ordersPath(ids.small));
    expect(response.status).toBe(422);
    expect(response.headers.get('content-type')).toContain('application/json');
    expect(response.headers.get('content-disposition')).toBeNull();
    const answer = (await response.json()) as { code: string; limit: number; rowCount: number; error: string };
    expect(answer).toMatchObject({ code: 'EXPORT_TOO_LARGE', limit: 5, rowCount: 6 });
    expect(answer.error).toContain('絞りこんで');
    expect(await exportRecords(ids.small)).toBe(before);
  });

  it('writes a file exactly at the limit, and a narrowing filter brings an oversized table under it', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '6';
    expect(parseCsv((await body(await call('admin', ordersPath(ids.small)))).slice(1))).toHaveLength(7);
    process.env.KANEI_EXPORT_MAX_ROWS = '5';
    expect((await call('admin', ordersPath(ids.small))).status).toBe(422);
    const held = await call('admin', ordersPath(ids.small, '?status=ON_HOLD'));
    expect(held.status).toBe(200);
    expect(parseCsv((await body(held)).slice(1))).toHaveLength(3);
  });

  it('applies the same limit to the audit record', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '2';
    const response = await call('admin', auditPath(ids.project));
    expect(response.status).toBe(422);
    expect(((await response.json()) as { code: string }).code).toBe('EXPORT_TOO_LARGE');
  });

  it('streams more rows than one batch (500) in order without gaps', async () => {
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      select gen_random_uuid(), ${ids.empty}, 'FSO-BULK-' || lpad(n::text, 4, '0'), 'prepaid', ${ids.staff},
             timestamptz '2026-11-20 00:00:00+00' + (n / 3) * interval '1 second', timestamptz '2026-11-20 00:00:00+00'
      from generate_series(1, 1203) as n
    `);
    const response = await call('admin', ordersPath(ids.empty));
    const text = await body(response);
    expect(response.status, text.slice(0, 200)).toBe(200);
    const rows = parseCsv(text.slice(1)).slice(1);
    expect(rows).toHaveLength(1203);
    expect(new Set(rows.map((row) => row[1])).size).toBe(1203);
  });
});

async function exportRecords(projectId: string): Promise<number> {
  const result = await db.execute(sql`select count(*)::int as n from audit_events where project_id = ${projectId} and action = 'CSV_EXPORTED'`);
  return Number((result.rows[0] as { n: number }).n);
}

describe('p7 csv: the export itself is audited', () => {
  it('writes one CSV_EXPORTED row with who, which table, which filters and how many rows, and no personal value', async () => {
    const before = await exportRecords(ids.project);
    expect((await call('admin', ordersPath(ids.project, '?status=ON_HOLD'))).status).toBe(200);
    expect((await call('admin', auditPath(ids.project, '?action=FILM_SUPPLY_ORDER_CREATED&from=2026-11-10&to=2026-11-10&entityType=film_supply_order'))).status).toBe(200);
    expect((await call('staff', ordersPath(ids.project))).status).toBe(200);
    expect(await exportRecords(ids.project)).toBe(before + 3);
    const result = await db.execute(sql`
      select actor_user_id, entity_id, after_state, request_metadata from audit_events
      where project_id = ${ids.project} and action = 'CSV_EXPORTED' order by occurred_at, id
    `);
    const rows = result.rows as Array<{ actor_user_id: string; entity_id: string; after_state: Record<string, unknown>; request_metadata: unknown }>;
    const last = rows.slice(-3);
    expect(last[0]).toMatchObject({ actor_user_id: ids.admin, entity_id: 'film_supply_orders', after_state: { table: 'film_supply_orders', rowCount: 1, filters: { status: 'ON_HOLD' } } });
    expect(last[1]).toMatchObject({
      actor_user_id: ids.admin,
      entity_id: 'audit_events',
      after_state: { table: 'audit_events', filters: { action: ['FILM_SUPPLY_ORDER_CREATED'], entityType: 'film_supply_order', from: '2026-11-10', to: '2026-11-10' } }
    });
    expect(last[1]!.after_state.rowCount).toBe(1);
    expect(last[2]).toMatchObject({ actor_user_id: ids.staff, after_state: { table: 'film_supply_orders', rowCount: 4, filters: {} } });
    const serialized = JSON.stringify(rows);
    for (const value of Object.values(PII)) expect(serialized).not.toContain(value);
  });

  it('shows the export record in the next audit-record file, and the append-only audit view of the project', async () => {
    const audit = parseCsv((await body(await call('admin', auditPath(ids.project, '?action=CSV_EXPORTED')))).slice(1));
    expect(audit.length).toBeGreaterThan(1);
    expect(audit[1]![3]).toBe('CSV_EXPORTED');
    expect(audit[1]![4]).toBe('csv_export');
  });
});
