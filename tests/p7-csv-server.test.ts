import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { openSnapshot, takeSlot } from '../apps/api/src/export-routes.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-csv tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

// Synthetic personal data only: these strings must never reach a non-representative file or an audit row.
const PII = { name: '合成顧客CSV株式会社', postal: '100-0005', address: '東京都合成区テスト1-2-3', phone: '03-0000-0042' };
const BOM = '﻿';

const ids = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(), outsider: uuidv7(),
  customer: uuidv7(), seven: uuidv7(), maker: uuidv7(),
  project: uuidv7(), small: uuidv7(), empty: uuidv7(), sevenPo: uuidv7(),
  otherCustomer: uuidv7(), quiet: uuidv7(), bigAudit: uuidv7(), bigOrders: uuidv7(), raceAudit: uuidv7(), raceOrders: uuidv7(), l5: uuidv7(), slots: uuidv7()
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
  // A3: another customer's company-wide account change must never reach this project's audit file.
  await db.execute(sql`insert into accounts (id, name, role, external_code, postal_code, address, phone)
    values (${ids.otherCustomer}, '合成別顧客CSV', 'end_customer', 'P7CSV-OTHER', '530-0001', '大阪府別顧客テスト9-9-9', '06-0000-0099')`);
  await db.execute(sql`insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, before_state, after_state, occurred_at)
    values (${uuidv7()}, null, ${ids.admin}, 'PARTNER_PROFILE_UPDATED', 'account', ${ids.otherCustomer}, null,
            ${JSON.stringify({ address: '大阪府別顧客テスト9-9-9' })}::jsonb, '2026-11-11T00:00:02Z')`);
  // A customer with no company-wide audit rows, so a project's audit count is exactly its own rows.
  await db.execute(sql`insert into accounts (id, name, role, external_code) values (${ids.quiet}, '合成静かな顧客CSV', 'end_customer', 'P7CSV-QUIET')`);
  // A1: a soft-deleted order of the exported project.
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at, deleted_at)
    values (${uuidv7()}, ${ids.project}, 'FSO-CSV-DELETED', 'prepaid', ${ids.staff}, '2026-11-01T00:00:05Z', '2026-11-01T00:00:05Z', '2026-11-02T00:00:00Z')`);
  // Projects for the snapshot, record-count and slot tests.
  await db.execute(sql`
    insert into projects (id, code, name, business_unit, route, lead_source, end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id)
    values
      (${ids.raceAudit}, 'P7CSV.RACEA', '合成競合監査', 'F1', 'F1', 'KANEI', ${ids.quiet}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.raceOrders}, 'P7CSV.RACEO', '合成競合発注', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.l5}, 'P7CSV.L5', '合成記録数', 'F1', 'F1', 'KANEI', ${ids.quiet}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.slots}, 'P7CSV.SLOTS', '合成枠', 'F1', 'F1', 'KANEI', ${ids.customer}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.bigAudit}, 'P7CSV.BIGA', '合成大きい監査', 'F1', 'F1', 'KANEI', ${ids.quiet}, ${ids.seven}, ${ids.maker}, ${ids.admin}),
      (${ids.bigOrders}, 'P7CSV.BIGO', '合成大きい台帳', 'F1', 'F1', 'KANEI', ${ids.quiet}, ${ids.seven}, ${ids.maker}, ${ids.admin})
  `);
  // Bodies of ~10 MB, larger than the socket buffers, so a client that stops reading really backs the server up.
  await db.execute(sql`
    insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at)
    select gen_random_uuid(), ${ids.bigAudit}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'B-' || lpad(n::text, 4, '0'),
           jsonb_build_object('pad', repeat('x', 12000)), timestamptz '2026-11-05 00:00:00+00' + n * interval '1 second'
    from generate_series(1, 1500) as n`);
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
    select gen_random_uuid(), ${ids.bigOrders}, 'BO-' || lpad(n::text, 4, '0') || repeat('y', 2500), 'prepaid', ${ids.staff},
           timestamptz '2026-11-05 00:00:00+00' + n * interval '1 second', timestamptz '2026-11-05 00:00:00+00'
    from generate_series(1, 4000) as n`);
  await db.execute(sql`
    insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at)
    select gen_random_uuid(), ${ids.raceAudit}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'E-' || lpad(n::text, 4, '0'),
           '{}'::jsonb, timestamptz '2026-11-05 00:00:00+00' + n * interval '1 second'
    from generate_series(1, 1203) as n`);
  await db.execute(sql`
    insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
    select gen_random_uuid(), ${ids.raceOrders}, 'O-' || lpad(n::text, 4, '0'), 'prepaid', ${ids.staff},
           timestamptz '2026-11-05 00:00:00+00' + n * interval '1 second', timestamptz '2026-11-05 00:00:00+00'
    from generate_series(1, 1203) as n`);
  await db.execute(sql`
    insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at)
    values (${uuidv7()}, ${ids.l5}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'L5-1', '{}'::jsonb, '2026-11-05T00:00:01Z'),
           (${uuidv7()}, ${ids.l5}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'L5-2', '{}'::jsonb, '2026-11-05T00:00:02Z')`);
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
/** A file's status, with its body read to the end: an unread export would keep its snapshot open. */
async function statusOf(pending: Response | Promise<Response>): Promise<number> {
  const response = await pending;
  await response.arrayBuffer();
  return response.status;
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
    expect((await statusOf(call('outsider', ordersPath(ids.project))))).toBe(403);
    expect((await statusOf(call(null, ordersPath(ids.project))))).toBe(401);
    expect((await statusOf(call('admin', ordersPath('not-a-uuid'))))).toBe(400);
    expect((await statusOf(call('admin', ordersPath(uuidv7()))))).toBe(404);
  });

  it('filters by status and refuses unknown statuses and unknown parameters', async () => {
    const held = parseCsv((await body(await call('admin', ordersPath(ids.project, '?status=ON_HOLD')))).slice(1));
    expect(held).toHaveLength(2);
    expect(held[1]![2]).toBe('ON_HOLD');
    expect((await statusOf(call('admin', ordersPath(ids.project, '?status=NOPE'))))).toBe(422);
    expect((await statusOf(call('admin', ordersPath(ids.project, '?cursor=x'))))).toBe(422);
  });
});

describe('p7 csv: audit record is the representative only', () => {
  it.each(['staff', 'viewer', 'auditor', 'outsider'])('%s is refused with 403 and no body of rows', async (key) => {
    const response = await call(key, auditPath(ids.project));
    expect(response.status).toBe(403);
    expect(((await response.json()) as { code: string }).code).toBe('FORBIDDEN');
  });

  it('refuses a missing session with 401', async () => {
    expect((await statusOf(call(null, auditPath(ids.project))))).toBe(401);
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
      expect((await statusOf(call('admin', auditPath(ids.project, query)))), query).toBe(422);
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
    expect((await statusOf(call('admin', ordersPath(ids.small))))).toBe(422);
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
    expect((await statusOf(call('admin', ordersPath(ids.project, '?status=ON_HOLD'))))).toBe(200);
    expect((await statusOf(call('admin', auditPath(ids.project, '?action=FILM_SUPPLY_ORDER_CREATED&from=2026-11-10&to=2026-11-10&entityType=film_supply_order'))))).toBe(200);
    expect((await statusOf(call('staff', ordersPath(ids.project))))).toBe(200);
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

describe('p7 csv: the file is one snapshot (M-2) — a concurrent commit changes neither the rows nor the count', () => {
  it('audit record at exactly the limit: rows committed while the file streams neither enter it nor push an existing row out', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '1203';
    const response = await call('admin', auditPath(ids.raceAudit));
    expect(response.status).toBe(200);
    // The count has been taken; the body has not been read. Commit rows that old code would have read:
    // one dated in the past (sorts into the stream), one dated after this request.
    await db.execute(sql`
      insert into audit_events (id, project_id, actor_user_id, action, entity_type, entity_id, after_state, occurred_at) values
        (${uuidv7()}, ${ids.raceAudit}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'LATE-PAST', '{}'::jsonb, '2026-11-04T00:00:00Z'),
        (${uuidv7()}, ${ids.raceAudit}, ${ids.staff}, 'FILM_SUPPLY_ORDER_CREATED', 'film_supply_order', 'LATE-FUTURE', '{}'::jsonb, '2099-01-01T00:00:00Z')`);
    const rows = parseCsv((await body(response)).slice(1)).slice(1);
    const targets = rows.map((row) => row[5]);
    expect(rows).toHaveLength(1203);
    expect(targets).not.toContain('LATE-PAST');
    expect(targets).not.toContain('LATE-FUTURE');
    expect(new Set(targets)).toEqual(new Set(Array.from({ length: 1203 }, (_, i) => `E-${String(i + 1).padStart(4, '0')}`)));
    const record = await db.execute(sql`select after_state from audit_events where project_id = ${ids.raceAudit} and action = 'CSV_EXPORTED' order by occurred_at desc limit 1`);
    expect((record.rows[0] as { after_state: { rowCount: number } }).after_state.rowCount).toBe(1203);
  });

  it('order ledger at exactly the limit: a late committed order neither enters nor pushes one out', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '1203';
    const response = await call('admin', ordersPath(ids.raceOrders));
    expect(response.status).toBe(200);
    await db.execute(sql`
      insert into film_supply_orders (id, project_id, code, payment_terms, created_by_user_id, created_at, updated_at)
      values (${uuidv7()}, ${ids.raceOrders}, 'O-LATE', 'prepaid', ${ids.staff}, '2026-11-04T00:00:00Z', '2026-11-04T00:00:00Z')`);
    await db.execute(sql`update film_supply_orders set code = 'O-RENAMED' where project_id = ${ids.raceOrders} and code = 'O-1203'`);
    const rows = parseCsv((await body(response)).slice(1)).slice(1);
    const codes = rows.map((row) => row[1]);
    expect(rows).toHaveLength(1203);
    expect(codes).not.toContain('O-LATE');
    expect(codes).not.toContain('O-RENAMED');
    expect(codes).toContain('O-1203');
  });

  it('a stream that is cancelled gives its connection back (the next exports still run)', async () => {
    for (let round = 0; round < 6; round += 1) {
      const response = await call('admin', ordersPath(ids.raceOrders));
      expect(response.status).toBe(200);
      await response.body!.cancel();
    }
    expect((await statusOf(call('admin', ordersPath(ids.project))))).toBe(200);
  });
});

describe('p7 csv: the number of exports at once (a held snapshot is a pooled connection)', () => {
  it('M-4: one person has one open export (a second is 429), the others are not held up; three in all, then 429 for anyone', async () => {
    const open: Response[] = [];
    try {
      const first = await call('admin', ordersPath(ids.project));
      expect(first.status).toBe(200);
      open.push(first);
      // The same person: 429 with the own-export wording, and nothing taken.
      const own = await call('admin', ordersPath(ids.project));
      expect(own.status).toBe(429);
      const ownAnswer = (await own.json()) as { code: string; error: string };
      expect(ownAnswer.code).toBe('EXPORT_ALREADY_RUNNING');
      expect(ownAnswer.error).toContain('すでに書き出し中');
      expect(own.headers.get('retry-after')).toBe('5');
      // Other people are not held up by the admin's open export.
      for (const key of ['staff', 'viewer']) {
        const response = await call(key, ordersPath(ids.project));
        expect(response.status, key).toBe(200);
        open.push(response);
      }
      // Three are open: a fourth person is refused on the total.
      const crowded = await call('auditor', ordersPath(ids.project));
      expect(crowded.status).toBe(429);
      const crowdedAnswer = (await crowded.json()) as { error: string; code: string };
      expect(crowdedAnswer.error).toContain('混み合って');
      expect(crowdedAnswer.code).toBe('TOO_MANY_REQUESTS');
    } finally {
      for (const response of open) await response.body!.cancel();
    }
    // Everything given back: admin and auditor can export again.
    for (const key of ['admin', 'auditor']) {
      let status = 0;
      for (let attempt = 0; attempt < 40 && status !== 200; attempt += 1) {
        const response = await call(key, ordersPath(ids.project));
        status = response.status;
        if (status === 200) await response.arrayBuffer();
        else await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(status, key).toBe(200);
    }
  });

  it('a refused (422) or invalid export releases its slots at once', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '1';
    for (let i = 0; i < 8; i += 1) expect((await call('admin', ordersPath(ids.project))).status).toBe(422);
    delete process.env.KANEI_EXPORT_MAX_ROWS;
    expect((await statusOf(call('admin', ordersPath(ids.project))))).toBe(200);
  });
});

/** Backends the CSV export snapshots hold right now (their application_name is set inside the snapshot). */
async function exportBackends(): Promise<number> {
  const result = await db.execute(sql`select count(*)::int as n from pg_stat_activity where application_name = 'kanei-csv-export' and datname = current_database()`);
  return Number((result.rows[0] as { n: number }).n);
}
async function waitFor(check: () => Promise<boolean>, ms = 8000): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return false;
}

describe('p7 csv: a snapshot connection that the database closes ends that export only (H-1)', () => {
  /** Opens an export, never reads it, and lets the server close its connection by `cut`. */
  async function lostSnapshot(target: ReturnType<typeof createApp>, path: string, cut: () => Promise<void>) {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    // `target` (maybe built with a short idle timeout) serves only the stalled export; every other request goes
    // to a default app, so the short timeout can never cut a healthy export that a loaded machine delays a little.
    const normal = createApp({ db });
    const as = (key: string, p: string) => normal.request(p, { method: 'GET', headers: { cookie: `${SESSION_COOKIE}=${tokens[key]}` } });
    try {
      const response = await target.request(path, { method: 'GET', headers: { cookie: `${SESSION_COOKIE}=${tokens.admin}` } });
      expect(response.status).toBe(200);
      expect(await exportBackends()).toBe(1);
      await cut();
      // (d) the connection is gone and the process is still here (an unhandled 'error' would end the test run)
      expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
      expect(await waitFor(async () => error.mock.calls.some((call) => String(call[0]).includes('[export] snapshot connection lost')))).toBe(true);
      // p7/sigterm4 item 8: the line names the SQLSTATE and the error names only, not the driver's message
      const lostLines = error.mock.calls.filter((call) => String(call[0]).includes('[export] snapshot connection lost'));
      // p7/sigterm5 item 7: a socket error's code (ECONNRESET) is written as code=, a SQLSTATE only for the server's own error
      expect(lostLines.every((call) => call.length === 1 && /^\[export\] snapshot connection lost: sqlstate=(none|[0-9A-Z]{5})( code=[0-9A-Z_]+)? error=[A-Za-z][A-Za-z0-9_]*(<-[A-Za-z][A-Za-z0-9_]*)*$/.test(String(call[0]))),
        `export log lines: ${lostLines.map((call) => call.length).join(',')}`).toBe(true);
      // (d') the slots are back BEFORE the stalled client reads anything: onError itself must release,
      // not the later failed read. The same person can export again at once.
      const nextOwn = await as('admin', ordersPath(ids.project));
      expect(nextOwn.status).toBe(200);
      await nextOwn.arrayBuffer();
      // (b) other requests are answered
      const other = await as('staff', ordersPath(ids.project));
      expect(other.status).toBe(200);
      await other.arrayBuffer();
      expect((await as('admin', '/api/me')).status).toBe(200);
      // (c) the interrupted download ends as a failure, never as a short file
      await expect(response.arrayBuffer()).rejects.toThrow();
      // (d) three people at once still fit
      const again: Response[] = [];
      try {
        for (const key of ['admin', 'staff', 'viewer']) {
          const next = await as(key, ordersPath(ids.project));
          expect(next.status, key).toBe(200);
          again.push(next);
        }
      } finally {
        for (const next of again) await next.body!.cancel();
      }
      expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
    } finally {
      error.mockRestore();
    }
  }
  const terminateExportBackends = async () => {
    await db.execute(sql`select pg_terminate_backend(pid) from pg_stat_activity where application_name = 'kanei-csv-export' and datname = current_database()`);
  };

  it('idle in transaction: the server closes a reader that stopped (timeout injected short; the default stays 300 s)', async () => {
    const fast = createApp({ db, exportSnapshotIdleTimeoutMs: 1000 });
    await lostSnapshot(fast, ordersPath(ids.raceOrders), async () => undefined);
  });

  it('pg_terminate_backend: an operator or failover cutting the connection ends that export only', async () => {
    const plain = createApp({ db });
    await lostSnapshot(plain, ordersPath(ids.raceOrders), terminateExportBackends);
  });

  it('the audit-record route survives a lost connection the same way (Low-2: its own batch path)', async () => {
    const plain = createApp({ db });
    await lostSnapshot(plain, auditPath(ids.raceAudit), terminateExportBackends);
  });

  it('the audit-record route: idle in transaction (timeout injected short)', async () => {
    const fast = createApp({ db, exportSnapshotIdleTimeoutMs: 1000 });
    await lostSnapshot(fast, auditPath(ids.raceAudit), async () => undefined);
  });

  /**
   * Low-4: the server side of a failed export must close its HTTP connection by itself. A real HTTP server,
   * a client that sends the request and then stops reading (its socket is paused, so the ~10 MB body backs up),
   * the database cutting the snapshot — and the server must tear the connection down within a few seconds,
   * without the client ever reading. (Before: the failure was only noticed at the next read, so the connection
   * and the buffered batch stayed until the client came back.)
   */
  async function serverClosesStalledConnection(path: string, cut: () => Promise<void>, appOptions: Parameters<typeof createApp>[0]) {
    const { serve } = await import('@hono/node-server');
    const net = await import('node:net');
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sockets: import('node:net').Socket[] = [];
    const server = serve({ fetch: createApp(appOptions).fetch, port: 0, hostname: '127.0.0.1' });
    server.on('connection', (socket) => sockets.push(socket));
    await new Promise<void>((resolve) => server.once('listening', () => resolve()));
    const port = (server.address() as import('node:net').AddressInfo).port;
    const client = net.connect(port, '127.0.0.1');
    try {
      await new Promise<void>((resolve) => client.once('connect', () => resolve()));
      client.pause();
      client.write(`GET ${path} HTTP/1.1\r\nHost: x\r\nCookie: ${SESSION_COOKIE}=${tokens.admin}\r\n\r\n`);
      const serverSide = (): import('node:net').Socket => sockets[0]!;
      // the server has started writing and is backed up on the client that does not read
      expect(await waitFor(async () => sockets.length === 1 && serverSide().bytesWritten > 100_000 && serverSide().writableLength > 0, 15000)).toBe(true);
      // ...and the stream is idle (its queue is full, no batch is being read): the bytes written stop growing.
      let last = -1;
      expect(await waitFor(async () => {
        const now = serverSide().bytesWritten;
        const steady = now === last;
        last = now;
        if (!steady) await new Promise((resolve) => setTimeout(resolve, 400));
        return steady;
      }, 15000)).toBe(true);
      expect(serverSide().destroyed).toBe(false);
      const cutAt = Date.now();
      await cut();
      const closed = await waitFor(async () => serverSide().destroyed, 6000);
      expect(closed, 'the server closed the HTTP connection of the failed export without the client reading').toBe(true);
      expect(Date.now() - cutAt).toBeLessThan(6000);
      expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
    } finally {
      client.destroy();
      server.close();
      quiet.mockRestore();
    }
  }

  it('Low-4: the audit-record export whose snapshot is cut is closed by the server although the client never reads', async () => {
    await serverClosesStalledConnection(auditPath(ids.bigAudit), terminateExportBackends, { db });
  });

  it('Low-4: the same for the order ledger (and for the idle timeout)', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '30000';
    await serverClosesStalledConnection(ordersPath(ids.bigOrders), async () => undefined, { db, exportSnapshotIdleTimeoutMs: 1500 });
  });

  it('a lost connection that reports its error twice (as pg does) cannot end the process, and a healthy release leaves no listener behind', async () => {
    const { EventEmitter } = await import('node:events');
    const fake = (): { client: InstanceType<typeof EventEmitter> & { query: ReturnType<typeof vi.fn>; release: ReturnType<typeof vi.fn> }; db: Parameters<typeof openSnapshot>[0] } => {
      const client = Object.assign(new EventEmitter(), {
        query: vi.fn(async () => ({ rows: [] })),
        release: vi.fn()
      });
      return { client, db: { $client: { connect: async () => client } } as unknown as Parameters<typeof openSnapshot>[0] };
    };
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      // failed connection: two 'error' events, the second must have a listener
      const failed = fake();
      expect(takeSlot('double-error-probe')).toBeNull();
      const snapshot = await openSnapshot(failed.db, 'double-error-probe', { idleTimeoutMs: 60_000, maxLifetimeMs: 60_000 });
      failed.client.emit('error', new Error('terminating connection due to administrator command'));
      expect(() => failed.client.emit('error', new Error('Connection terminated unexpectedly'))).not.toThrow();
      expect(failed.client.release).toHaveBeenCalledTimes(1);
      expect(failed.client.release.mock.calls[0]![0]).toBeInstanceOf(Error);
      expect(() => snapshot.assertOpen()).toThrow('terminating connection');
      // its slots are back: the same person can take one again (taking and returning one with a healthy fake)
      expect(takeSlot('double-error-probe')).toBeNull();
      const retry = fake();
      (await openSnapshot(retry.db, 'double-error-probe', { idleTimeoutMs: 60_000, maxLifetimeMs: 60_000 })).release();
      await waitFor(async () => retry.client.release.mock.calls.length === 1, 2000);
      // healthy release: ROLLBACK, then no listener is left on a connection that goes back to the pool
      expect(takeSlot('double-error-probe-4')).toBeNull();
      const healthy = fake();
      const second = await openSnapshot(healthy.db, 'double-error-probe-4', { idleTimeoutMs: 60_000, maxLifetimeMs: 60_000 });
      second.release();
      expect(await waitFor(async () => healthy.client.release.mock.calls.length === 1, 2000)).toBe(true);
      expect(healthy.client.query).toHaveBeenCalledWith('ROLLBACK');
      expect(healthy.client.listenerCount('error')).toBe(0);
      expect(healthy.client.release.mock.calls[0]![0]).toBeUndefined();
    } finally {
      quiet.mockRestore();
    }
  });

  it('the 15-minute lifetime (injected short) ends a snapshot that is still held, the same way', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const short = createApp({ db, exportSnapshotMaxLifetimeMs: 300 });
      const response = await short.request(ordersPath(ids.raceOrders), { method: 'GET', headers: { cookie: `${SESSION_COOKIE}=${tokens.admin}` } });
      expect(response.status).toBe(200);
      expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
      await expect(response.arrayBuffer()).rejects.toThrow('lifetime');
      const next = await short.request(ordersPath(ids.project), { method: 'GET', headers: { cookie: `${SESSION_COOKIE}=${tokens.admin}` } });
      expect(next.status).toBe(200);
      await next.arrayBuffer();
    } finally {
      error.mockRestore();
    }
  });

  it('a connection that cannot be leased (pool exhausted, database down) gives the taken slots back', async () => {
    const broken = { $client: { connect: async () => { throw new Error('no connection'); } } } as unknown as Parameters<typeof openSnapshot>[0];
    for (let i = 0; i < 5; i += 1) {
      expect(takeSlot('no-connection-probe')).toBeNull();
      await expect(openSnapshot(broken, 'no-connection-probe')).rejects.toThrow('no connection');
    }
    // Had the slots leaked, the per-person cap (1) or the total (3) would now refuse.
    expect(takeSlot('no-connection-probe')).toBeNull();
    const healthy = await openSnapshot(db, 'no-connection-probe', { idleTimeoutMs: 60_000, maxLifetimeMs: 60_000 });
    healthy.release();
    expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
  });

  it('L-6: the snapshot is read-only (a write inside it is refused by the database)', async () => {
    expect(takeSlot('read-only-probe')).toBeNull();
    const snapshot = await openSnapshot(db, 'read-only-probe', { idleTimeoutMs: 60_000, maxLifetimeMs: 60_000 });
    try {
      await expect(snapshot.tx.execute(sql`create temp table p7csv_readonly_probe (a int)`)).rejects.toMatchObject({ cause: { message: expect.stringMatching(/read-only/i) } });
    } finally {
      snapshot.release();
    }
    expect(await waitFor(async () => (await exportBackends()) === 0)).toBe(true);
  });
});

describe('p7 csv: what the files and the export record must not contain or must not lose', () => {
  it('A1: an order that is deleted (deleted_at set) is not in the ledger and not counted', async () => {
    const text = await body(await call('admin', ordersPath(ids.project)));
    expect(text).not.toContain('FSO-CSV-DELETED');
    process.env.KANEI_EXPORT_MAX_ROWS = '4';
    expect((await statusOf(call('admin', ordersPath(ids.project))))).toBe(200);
  });

  it("A3: another customer's account change (company-wide row) is not in this project's audit file", async () => {
    const text = await body(await call('admin', auditPath(ids.project)));
    expect(text).not.toContain(ids.otherCustomer);
    expect(text).not.toContain('大阪府別顧客テスト9-9-9');
    expect(text).toContain(ids.customer);
  });

  it('L-1: a filter value that is not an id (a telephone number) is not written to the export record; an id is', async () => {
    expect((await statusOf(call('admin', auditPath(ids.project, '?entityId=03-1234-5678'))))).toBe(200);
    expect((await statusOf(call('admin', auditPath(ids.project, `?entityId=${ids.customer}`))))).toBe(200);
    const result = await db.execute(sql`
      select after_state from audit_events where project_id = ${ids.project} and action = 'CSV_EXPORTED' and entity_id = 'audit_events' order by occurred_at desc limit 2`);
    const [byId, byValue] = (result.rows as Array<{ after_state: { filters: Record<string, unknown> } }>).map((row) => row.after_state.filters);
    expect(byValue).toEqual({ entityIdGiven: true });
    expect(byId).toEqual({ entityId: ids.customer });
    const everything = await db.execute(sql`select count(*)::int as n from audit_events where after_state::text like '%03-1234-5678%'`);
    expect((everything.rows[0] as { n: number }).n).toBe(0);
  });

  it('L-1b: entityType must be a known audit entity type; a phone-number-like value is refused like any other bad filter and never recorded', async () => {
    const refused = await call('admin', auditPath(ids.project, '?entityType=03-1234-5678'));
    expect(refused.status).toBe(422);
    expect(((await refused.json()) as { code: string }).code).toBe('VALIDATION_FAILED');
    expect(await statusOf(call('admin', auditPath(ids.project, '?entityType=film_supply_order')))).toBe(200);
    const everything = await db.execute(sql`select count(*)::int as n from audit_events where after_state::text like '%03-1234-5678%'`);
    expect((everything.rows[0] as { n: number }).n).toBe(0);
    const record = await db.execute(sql`select after_state from audit_events where project_id = ${ids.project} and action = 'CSV_EXPORTED' and entity_id = 'audit_events' order by occurred_at desc limit 1`);
    expect((record.rows[0] as { after_state: { filters: unknown } }).after_state.filters).toEqual({ entityType: 'film_supply_order' });
  });

  it('L-5 (intent): the export records count as audit rows, so a file at the limit makes the next unfiltered one too big — a filter still works', async () => {
    process.env.KANEI_EXPORT_MAX_ROWS = '2';
    expect((await statusOf(call('admin', auditPath(ids.l5))))).toBe(200);
    const next = await call('admin', auditPath(ids.l5));
    expect(next.status).toBe(422);
    expect(((await next.json()) as { rowCount: number }).rowCount).toBe(3);
    const narrowed = await call('admin', auditPath(ids.l5, '?action=FILM_SUPPLY_ORDER_CREATED'));
    expect(narrowed.status).toBe(200);
    expect(parseCsv((await body(narrowed)).slice(1))).toHaveLength(3);
  });
});

describe('p7 csv: a bad limit is announced at start-up (L-4)', () => {
  it('logs a warning with the value when the app is created, and stays silent for a good one', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      process.env.KANEI_EXPORT_MAX_ROWS = '1e5';
      createApp({ db });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0]![0])).toContain('"1e5"');
      warn.mockClear();
      process.env.KANEI_EXPORT_MAX_ROWS = '500';
      createApp({ db });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});
