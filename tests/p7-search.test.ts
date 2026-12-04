import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { createDatabase, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { escapeLikePattern, parseSearchDay } from '../apps/api/src/search-routes.js';

/**
 * p7/search: GET /api/order-search on a real database, through the real route
 * (input limits are measured there, not on the driver).
 */
const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-search tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);
const app = createApp({ db });

const id = {
  admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7(), outsider: uuidv7(),
  custA: uuidv7(), custB: uuidv7(), seven: uuidv7(), maker: uuidv7(), makerB: uuidv7(), sevenB: uuidv7(),
  alpha: uuidv7(), beta: uuidv7(), gone: uuidv7()
};
type Who = 'admin' | 'staff' | 'viewer' | 'auditor' | 'outsider';
const tokens: Partial<Record<Who, string>> = {};
const ALPHA_ORDERS = 130;
const CUSTOMER_A_NAME = '合成顧客ALPHA社';
const CUSTOMER_B_NAME = '合成顧客BETA社';

interface Row {
  id: string; code: string; status: string; createdAt: string;
  projectId: string; projectCode: string; projectName: string; projectStatus: string;
  customerId?: string; customerName?: string;
}
interface Page { orders: Row[]; count: number; pagination: { hasMore: boolean; nextCursor: string | null } }

async function search(who: Who | null, query = ''): Promise<{ status: number; text: string; body: Page & { code?: string } }> {
  const headers: Record<string, string> = who ? { cookie: `${SESSION_COOKIE}=${tokens[who]!}` } : {};
  const response = await app.request(`/api/order-search${query ? `?${query}` : ''}`, { method: 'GET', headers });
  const text = await response.text();
  return { status: response.status, text, body: JSON.parse(text) };
}
const q = (params: Record<string, string>) => new URLSearchParams(params).toString();

async function allPages(who: Who, params: Record<string, string>, pageSize: number, between?: (page: number) => Promise<void>) {
  const rows: Row[] = [];
  let cursor: string | null = null;
  let pages = 0;
  do {
    const result = await search(who, q({ ...params, limit: String(pageSize), ...(cursor ? { cursor } : {}) }));
    expect(result.status).toBe(200);
    rows.push(...result.body.orders);
    cursor = result.body.pagination.nextCursor;
    pages += 1;
    if (between) await between(pages);
    expect(pages).toBeLessThan(100);
  } while (cursor);
  return { rows, pages };
}

async function insertUser(userId: string, name: Who) {
  await db.execute(sql`insert into users (id, username, password_hash, display_name, role)
    values (${userId}, ${`p7s_${name}`}, 'not-a-login-hash', ${`合成P7S-${name}`}, ${name === 'outsider' ? 'viewer' : name})`);
  const { token, tokenHash } = issueToken();
  tokens[name] = token;
  const role = (name === 'outsider' ? 'viewer' : name) as 'admin' | 'staff' | 'viewer' | 'auditor';
  await db.execute(sql`insert into sessions (id, user_id, token_hash, expires_at)
    values (${uuidv7()}, ${userId}, ${sessionTokenHashForRole(tokenHash, role)}, now() + interval '1 hour')`);
}

async function insertOrder(projectId: string, code: string, createdAt: string, status = 'DRAFT') {
  const orderId = uuidv7();
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, status, created_by_user_id, created_at, updated_at)
    values (${orderId}, ${projectId}, ${code}, ${status}::film_supply_order_status, ${id.staff}, ${createdAt}::timestamptz, ${createdAt}::timestamptz)`);
  return orderId;
}

const TRUNCATE = sql`truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
  film_supply_order_lines, film_supply_orders, filling_order_lines, filling_orders,
  artwork_revisions, artwork_approval_events, documents, document_versions,
  maker_po_send_manual_verifications, maker_po_events, maker_purchase_orders,
  maker_po_display_numbers, seven_purchase_orders, pre_order_references,
  commission_readiness, idempotency_keys, sessions, project_assignments,
  projects, accounts, users cascade`;

beforeAll(async () => {
  await db.execute(TRUNCATE);
  for (const who of ['admin', 'staff', 'viewer', 'auditor', 'outsider'] as const) await insertUser(id[who], who);
  await db.execute(sql`insert into accounts (id, name, role, external_code) values
    (${id.custA}, ${CUSTOMER_A_NAME}, 'end_customer', 'P7S-CA'), (${id.custB}, ${CUSTOMER_B_NAME}, 'end_customer', 'P7S-CB'),
    (${id.seven}, '合成セブンP7S', 'seven', 'P7S-S'), (${id.maker}, '合成メーカーP7S', 'maker', 'P7S-M'),
    (${id.sevenB}, '合成セブンP7S-B', 'seven', 'P7S-SB'), (${id.makerB}, '合成メーカーP7S-B', 'maker', 'P7S-MB')`);
  await db.execute(sql`insert into projects (id, code, name, business_unit, route, lead_source,
      end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id, status) values
    (${id.alpha}, 'P7S.ALPHA', '合成案件ALPHA', 'F1', 'F1', 'KANEI', ${id.custA}, ${id.seven}, ${id.maker}, ${id.admin}, 'ACTIVE'),
    (${id.beta}, 'P7S.BETA', '合成案件BETA', 'F1', 'F1', 'KANEI', ${id.custB}, ${id.sevenB}, ${id.makerB}, ${id.admin}, 'ACTIVE'),
    (${id.gone}, 'P7S.GONE', '合成削除案件', 'F1', 'F1', 'KANEI', ${id.custA}, ${id.seven}, ${id.maker}, ${id.admin}, 'ACTIVE')`);
  await db.execute(sql`update projects set deleted_at = now() where id = ${id.gone}`);
  for (const userId of [id.staff, id.viewer, id.auditor]) {
    await db.execute(sql`insert into project_assignments (id, user_id, project_id) values (${uuidv7()}, ${userId}, ${id.alpha})`);
    // also members of the deleted project: its orders must still not appear
    await db.execute(sql`insert into project_assignments (id, user_id, project_id) values (${uuidv7()}, ${userId}, ${id.gone})`);
  }
  // 130 ALPHA orders, one per minute from 2026-11-01 00:00 UTC; 70 of them share two timestamps (ties).
  await db.execute(sql`insert into film_supply_orders (id, project_id, code, created_by_user_id, created_at, updated_at)
    select gen_random_uuid(), ${id.alpha}::uuid, 'FSO-P7S-A-' || lpad(n::text, 3, '0'), ${id.staff}::uuid,
      timestamptz '2026-11-01 00:00:00+00' + (case when n > 60 then 60 else n end) * interval '1 minute',
      timestamptz '2026-11-01 00:00:00+00' + (case when n > 60 then 60 else n end) * interval '1 minute'
    from generate_series(1, ${ALPHA_ORDERS}) as n`);
  await insertOrder(id.beta, 'FSO-P7S-B-001', '2026-11-01T00:10:00.123456Z');
  await insertOrder(id.beta, 'FSO-P7S-B-002', '2026-11-01T00:11:00Z', 'ON_HOLD');
  await insertOrder(id.gone, 'FSO-P7S-GONE-1', '2026-11-01T00:12:00Z');
  const deleted = await insertOrder(id.alpha, 'FSO-P7S-DELETED', '2026-11-01T00:13:00Z');
  await db.execute(sql`update film_supply_orders set deleted_at = now() where id = ${deleted}`);
  // literal wildcard characters, kept out of the A series
  await insertOrder(id.alpha, 'LIT-10%OFF', '2026-10-01T00:00:00Z');
  await insertOrder(id.alpha, 'LIT-10XOFF', '2026-10-01T00:01:00Z');
  await insertOrder(id.alpha, 'LIT_UND', '2026-10-01T00:02:00Z');
  await insertOrder(id.alpha, 'LITXUND', '2026-10-01T00:03:00Z');
  await insertOrder(id.alpha, 'LIT\\BACK', '2026-10-01T00:04:00Z');
  await insertOrder(id.alpha, 'LITXBACK', '2026-10-01T00:05:00Z');
  // Japan-day boundary: 23:59:59 JST on 10-31 and 00:00:00 JST on 11-01 (UTC 14:59:59 / 15:00:00)
  await insertOrder(id.alpha, 'JST-LAST', '2026-10-31T14:59:59Z', 'CANCELLED');
  await insertOrder(id.alpha, 'JST-FIRST', '2026-10-31T15:00:00Z', 'CANCELLED');
  await insertOrder(id.alpha, 'JST-EDGE9999', '9999-12-31T14:59:59Z');
  // D18: one code stored full-width and one half-width; one NFD and one NFC spelling of the same word
  await insertOrder(id.alpha, 'NFK-\uFF21\uFF22\uFF23-1', '2026-09-01T00:00:00Z');
  await insertOrder(id.alpha, 'NFK-ABC-2', '2026-09-01T00:01:00Z');
  await insertOrder(id.alpha, 'NFK-Cafe\u0301-3', '2026-09-01T00:02:00Z');
  await insertOrder(id.alpha, 'NFK-Caf\u00e9-4', '2026-09-01T00:03:00Z');
});

afterAll(async () => {
  await db.execute(TRUNCATE);
  await pool.end();
});

describe('p7/search visibility', () => {
  it('answers 401 without a session', async () => {
    expect((await search(null)).status).toBe(401);
  });

  it('shows the representative every live project, with the customer id and name', async () => {
    const { rows } = await allPages('admin', {}, 100);
    const projects = new Set(rows.map((row) => row.projectCode));
    expect(projects).toEqual(new Set(['P7S.ALPHA', 'P7S.BETA']));
    const beta = rows.find((row) => row.code === 'FSO-P7S-B-001')!;
    expect(beta.customerName).toBe(CUSTOMER_B_NAME);
    expect(beta.customerId).toBe(id.custB);
    expect(rows.some((row) => row.code === 'FSO-P7S-DELETED' || row.code === 'FSO-P7S-GONE-1')).toBe(false);
  });

  for (const who of ['staff', 'viewer', 'auditor'] as const) {
    it(`shows the ${who} only member projects, with no customer fact anywhere in the answer`, async () => {
      const all = await allPages(who, {}, 100);
      expect(new Set(all.rows.map((row) => row.projectCode))).toEqual(new Set(['P7S.ALPHA']));
      expect(all.rows.some((row) => row.code.startsWith('FSO-P7S-B-'))).toBe(false);
      for (const row of all.rows) {
        expect(Object.keys(row).sort()).toEqual(['code', 'createdAt', 'id', 'projectCode', 'projectId', 'projectName', 'projectStatus', 'status']);
      }
      const raw = (await search(who, q({ limit: '100' }))).text;
      for (const secret of [CUSTOMER_A_NAME, CUSTOMER_B_NAME, id.custA, id.custB, '合成案件BETA', 'P7S.BETA']) expect(raw).not.toContain(secret);
    });
  }

  for (const who of ['staff', 'viewer', 'auditor'] as const) {
    it(`keeps customer facts out of every ${who} answer whatever the filters or page`, async () => {
      const queries = [
        q({ status: 'DRAFT', limit: '100' }),
        q({ q: 'FSO', limit: '100' }),
        q({ q: 'P7S.ALPHA', status: 'DRAFT', limit: '100' }),
        q({ from: '2026-10-01', to: '2026-12-31', limit: '100' }),
        q({ status: 'CANCELLED', from: '2026-01-01', limit: '100' }),
        q({ q: 'FSO-P7S-A-', status: 'DRAFT', from: '2026-01-01', to: '2026-12-31', limit: '100' })
      ];
      const first = await search(who, q({ q: 'FSO-P7S-A-', limit: '5' }));
      const cursor = first.body.pagination.nextCursor!;
      const checked: Array<{ name: string; text: string; rows: Row[] }> = [{ name: 'first page', text: first.text, rows: first.body.orders }];
      for (const query of queries) {
        const result = await search(who, query);
        expect(result.status, query).toBe(200);
        checked.push({ name: query, text: result.text, rows: result.body.orders });
      }
      const second = await search(who, q({ q: 'FSO-P7S-A-', limit: '5', cursor }));
      expect(second.status).toBe(200);
      checked.push({ name: 'second page', text: second.text, rows: second.body.orders });
      const filteredSecond = await search(who, q({ status: 'DRAFT', limit: '5' }));
      const filteredCursor = filteredSecond.body.pagination.nextCursor!;
      const filteredNext = await search(who, q({ status: 'DRAFT', limit: '5', cursor: filteredCursor }));
      expect(filteredNext.status).toBe(200);
      checked.push({ name: 'filtered second page', text: filteredNext.text, rows: filteredNext.body.orders });
      for (const { name, text, rows } of checked) {
        expect(rows.length, name).toBeGreaterThan(0);
        for (const row of rows) {
          expect(Object.keys(row).sort(), name).toEqual(['code', 'createdAt', 'id', 'projectCode', 'projectId', 'projectName', 'projectStatus', 'status']);
        }
        for (const secret of [CUSTOMER_A_NAME, CUSTOMER_B_NAME, id.custA, id.custB, 'customerId', 'customerName']) {
          expect(text, `${name}: ${secret}`).not.toContain(secret);
        }
      }
    });

    it(`never shows the ${who} an order of a deleted project it is still assigned to`, async () => {
      for (const query of [q({ q: 'GONE', limit: '100' }), q({ q: 'P7S.GONE', limit: '100' })]) {
        const result = await search(who, query);
        expect(result.status).toBe(200);
        expect(result.body.orders).toEqual([]);
      }
      const all = await allPages(who, {}, 100);
      expect(all.rows.some((row) => row.projectCode === 'P7S.GONE' || row.code === 'FSO-P7S-GONE-1')).toBe(false);
    });
  }

  it('shows a signed-in non-member an empty page, not an error', async () => {
    const result = await search('outsider');
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ orders: [], count: 0, pagination: { hasMore: false, nextCursor: null } });
  });

  it('does not reach other projects even when the query names them', async () => {
    const result = await search('staff', q({ q: 'P7S.BETA' }));
    expect(result.body.orders).toEqual([]);
    expect((await search('staff', q({ q: 'FSO-P7S-B-001' }))).body.orders).toEqual([]);
  });

  it('writes no audit row', async () => {
    const before = await db.execute(sql`select count(*)::int as n from audit_events`);
    await search('admin', q({ q: 'FSO' }));
    await search('staff', q({ q: 'FSO' }));
    const after = await db.execute(sql`select count(*)::int as n from audit_events`);
    expect(after.rows[0]!.n).toBe(before.rows[0]!.n);
  });
});

describe('p7/search customer filter', () => {
  it('filters the representative by customer id', async () => {
    const result = await search('admin', q({ customerId: id.custB, limit: '100' }));
    expect(result.body.orders.map((row) => row.code).sort()).toEqual(['FSO-P7S-B-001', 'FSO-P7S-B-002']);
    expect((await search('admin', q({ customerId: id.custB.toUpperCase() }))).body.orders).toHaveLength(2);
    expect((await search('admin', q({ customerId: uuidv7() }))).body.orders).toEqual([]);
    expect((await search('admin', q({ customerId: 'not-a-uuid' }))).status).toBe(422);
    expect((await search('admin', 'customerId=')).status).toBe(422);
  });

  for (const who of ['staff', 'viewer', 'auditor', 'outsider'] as const) {
    it(`refuses ${who} any customer filter with the same answer whatever the value`, async () => {
      const answers = [];
      for (const value of [id.custA, id.custB, uuidv7(), 'not-a-uuid', '']) {
        const result = await search(who, `customerId=${encodeURIComponent(value)}`);
        expect(result.status).toBe(403);
        answers.push(result.text);
      }
      expect(new Set(answers).size).toBe(1);
    });
  }
});

describe('p7/search filters', () => {
  it('matches part of a project code or an order code, case-insensitively', async () => {
    expect((await search('admin', q({ q: 'p7s.beta' }))).body.orders).toHaveLength(2);
    expect((await search('admin', q({ q: 'fso-p7s-b-002' }))).body.orders.map((row) => row.code)).toEqual(['FSO-P7S-B-002']);
    expect((await search('admin', q({ q: 'A-130' }))).body.orders.map((row) => row.code)).toEqual(['FSO-P7S-A-130']);
    expect((await search('admin', q({ q: 'NO-SUCH-CODE' }))).body.orders).toEqual([]);
  });

  it('treats % _ and \\ as characters', async () => {
    const codes = async (value: string) => (await search('admin', q({ q: value }))).body.orders.map((row) => row.code).sort();
    expect(await codes('10%OFF')).toEqual(['LIT-10%OFF']);
    expect(await codes('%')).toEqual(['LIT-10%OFF']);
    expect(await codes('LIT_UND')).toEqual(['LIT_UND']);
    expect(await codes('_')).toEqual(expect.arrayContaining(['LIT_UND']));
    expect((await codes('_')).includes('LITXUND')).toBe(false);
    expect(await codes('LIT\\BACK')).toEqual(['LIT\\BACK']);
    expect(await codes('\\')).toEqual(['LIT\\BACK']);
  });

  it('D18: reads q and the codes in one Unicode form (NFKC): full-width and half-width, NFC and NFD match alike', async () => {
    const codes = async (value: string) => (await search('admin', q({ q: value }))).body.orders.map((row) => row.code).sort();
    const abc = ['NFK-ABC-2', 'NFK-\uFF21\uFF22\uFF23-1'].sort();
    expect(await codes('ABC')).toEqual(abc);
    expect(await codes('\uFF21\uFF22\uFF23')).toEqual(abc);
    expect(await codes('abc')).toEqual(abc);
    expect(await codes('\uFF41\uFF42\uFF43')).toEqual(abc);
    const cafe = ['NFK-Cafe\u0301-3', 'NFK-Caf\u00e9-4'].sort();
    expect(await codes('Caf\u00e9')).toEqual(cafe);
    expect(await codes('Cafe\u0301')).toEqual(cafe);
    expect(await codes('\uFF2E\uFF26\uFF2B-')).toHaveLength(4);
    // a full-width ％ ＿ ＼ becomes the ASCII character and is still a character, never a wildcard
    expect(await codes('10\uFF05OFF')).toEqual(['LIT-10%OFF']);
    expect(await codes('\uFF05')).toEqual(['LIT-10%OFF']);
    expect((await codes('\uFF3F')).includes('LITXUND')).toBe(false);
  });

  it('D18: the page cursor of a full-width query continues the same walk as the half-width one', async () => {
    const first = await search('admin', q({ q: '\uFF2E\uFF26\uFF2B-', limit: '2' }));
    expect(first.status).toBe(200);
    const cursor = first.body.pagination.nextCursor!;
    expect(cursor).toBeTruthy();
    const next = await search('admin', q({ q: 'NFK-', limit: '2', cursor }));
    expect(next.status).toBe(200);
    expect([...first.body.orders, ...next.body.orders].map((row) => row.code).sort()).toHaveLength(4);
  });

  it('D18 (polish review L-4): a project code stored full-width is found by the half-width word, through the project code column', async () => {
    // The project and its order live only inside this test, so the counts of the other tests stay as they are.
    // Neither the order code nor the project name holds the word: only the project code column can match.
    const wideProject = uuidv7();
    const WIDE_CODE = 'ＮＦＫ－ＰＪ'; // ＮＦＫ－ＰＪ
    await db.execute(sql`insert into projects (id, code, name, business_unit, route, lead_source,
        end_customer_account_id, seven_account_id, maker_account_id, created_by_user_id, status) values
      (${wideProject}, ${WIDE_CODE}, '合成全角案件', 'F1', 'F1', 'KANEI', ${id.custA}, ${id.seven}, ${id.maker}, ${id.admin}, 'ACTIVE')`);
    try {
      const orderId = await insertOrder(wideProject, 'WIDE-ONLY-ORDER', '2026-08-01T00:00:00Z');
      const found = async (value: string) => (await search('admin', q({ q: value }))).body.orders.map((row) => [row.code, row.projectCode]);
      expect(await found('NFK-PJ')).toEqual([['WIDE-ONLY-ORDER', WIDE_CODE]]);
      expect(await found('nfk-pj')).toEqual([['WIDE-ONLY-ORDER', WIDE_CODE]]);
      expect(await found(WIDE_CODE)).toEqual([['WIDE-ONLY-ORDER', WIDE_CODE]]);
      expect((await search('admin', q({ q: 'NFK-PJ' }))).body.orders[0]?.id).toBe(orderId);
    } finally {
      await db.execute(sql`delete from film_supply_orders where project_id = ${wideProject}`);
      await db.execute(sql`delete from projects where id = ${wideProject}`);
    }
  });

  it('filters by status, only the known values', async () => {
    expect((await search('admin', q({ status: 'ON_HOLD' }))).body.orders.map((row) => row.code)).toEqual(['FSO-P7S-B-002']);
    expect((await search('admin', q({ status: 'CANCELLED' }))).body.orders).toHaveLength(2);
    expect((await search('staff', q({ status: 'ON_HOLD' }))).body.orders).toEqual([]);
    for (const bad of ['on_hold', 'NOPE', '', 'DRAFT,ON_HOLD']) expect((await search('admin', q({ status: bad }))).status).toBe(422);
  });

  it('reads from/to as Japan days, both ends included', async () => {
    const codes = async (params: Record<string, string>) => (await search('admin', q({ ...params, q: 'JST-' }))).body.orders.map((row) => row.code).sort();
    expect(await codes({ from: '2026-10-31', to: '2026-10-31' })).toEqual(['JST-LAST']);
    expect(await codes({ from: '2026-11-01', to: '2026-11-01' })).toEqual(['JST-FIRST']);
    expect(await codes({ from: '2026-10-31', to: '2026-11-01' })).toEqual(['JST-FIRST', 'JST-LAST']);
    expect(await codes({ from: '2026-11-02' })).toEqual(['JST-EDGE9999']);
    expect(await codes({ to: '2026-10-30' })).toEqual([]);
    expect(await codes({ to: '9999-12-31' })).toEqual(['JST-EDGE9999', 'JST-FIRST', 'JST-LAST']);
  });

  it('combines filters with AND', async () => {
    const result = await search('admin', q({ q: 'P7S.BETA', status: 'ON_HOLD', customerId: id.custB, from: '2026-11-01', to: '2026-11-01' }));
    expect(result.body.orders.map((row) => row.code)).toEqual(['FSO-P7S-B-002']);
    expect((await search('admin', q({ q: 'P7S.BETA', status: 'ON_HOLD', customerId: id.custA }))).body.orders).toEqual([]);
  });
});

describe('p7/search input limits (through the real route)', () => {
  const refused = async (query: string, who: Who = 'admin') => (await search(who, query)).status;

  it('refuses malformed and out-of-range days, including years the driver cannot write', async () => {
    for (const bad of ['2026-02-30', '2026-13-01', '2026-1-1', '10000-01-01', '+010000-01-01', '0000-01-01', '2026-11-01T00:00:00Z', ' 2026-11-01', '', '2026-11-31', '2025-02-29', '１２３４-01-01']) {
      expect(await refused(q({ from: bad })), `from=${bad}`).toBe(422);
      expect(await refused(q({ to: bad })), `to=${bad}`).toBe(422);
    }
    expect(await refused(q({ from: '2026-11-02', to: '2026-11-01' }))).toBe(422);
    expect(await refused(q({ from: '9999-12-31', to: '9999-12-31' }))).toBe(200);
    expect(await refused(q({ from: '0001-01-01', to: '0001-01-01' }))).toBe(200);
    expect(await refused(q({ from: '2024-02-29', to: '2024-02-29' }))).toBe(200);
  });

  it('bounds the page size to 1..100 decimal integers', async () => {
    for (const bad of ['0', '101', '-1', '1e2', '0x10', '5.0', ' 5', '05', '', '1000000000', '99999999999999999999']) {
      expect(await refused(q({ limit: bad })), `limit=${bad}`).toBe(422);
    }
    expect((await search('admin', q({ limit: '100' }))).body.orders).toHaveLength(100);
    expect((await search('admin', q({ limit: '1' }))).body.orders).toHaveLength(1);
    expect((await search('admin')).body.orders).toHaveLength(50);
  });

  it('bounds the query text and refuses text PostgreSQL cannot store', async () => {
    expect(await refused('q=')).toBe(422);
    expect(await refused(q({ q: 'x'.repeat(101) }))).toBe(422);
    expect(await refused(q({ q: 'x'.repeat(100) }))).toBe(200);
    expect(await refused('q=a%00b')).toBe(422);
    expect(await refused(q({ q: "'; drop table film_supply_orders; --" }))).toBe(200);
    expect((await search('admin', q({ q: '合成' }))).status).toBe(200);
    // D18: the limit counts the text that is searched (after NFKC); one U+337F becomes four characters
    expect(await refused(q({ q: '\u337F'.repeat(25) }))).toBe(200);
    expect(await refused(q({ q: '\u337F'.repeat(26) }))).toBe(422);
  });

  it('refuses unknown and repeated parameters', async () => {
    expect(await refused('projectId=' + id.alpha)).toBe(422);
    expect(await refused('status=DRAFT&status=ON_HOLD')).toBe(422);
    expect(await refused('limit=5&limit=6')).toBe(422);
  });

  it('keeps the helpers honest', () => {
    expect(escapeLikePattern('a%b_c\\d')).toBe('a\\%b\\_c\\\\d');
    expect(parseSearchDay('9999-12-31')).toBe('9999-12-31');
    expect(parseSearchDay('10000-01-01')).toBeNull();
    expect(parseSearchDay('1900-02-29')).toBeNull();
    expect(parseSearchDay('2000-02-29')).toBe('2000-02-29');
  });
});

describe('p7/search cursor', () => {
  const forge = (value: unknown) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64url');

  it('walks every row once, newest first, across tied timestamps', async () => {
    const { rows, pages } = await allPages('staff', {}, 37);
    const codes = rows.map((row) => row.code);
    expect(new Set(codes).size).toBe(codes.length);
    expect(rows).toHaveLength(ALPHA_ORDERS + 6 + 2 + 1 - 0 + 0 + 4 /* D18 NFKC rows */);
    expect(pages).toBeGreaterThan(3);
    const keys = rows.map((row) => `${row.createdAt}|${row.id}`);
    expect([...keys].sort().reverse()).toEqual(keys);
    // the same walk with another page size lists the same rows in the same order
    expect((await allPages('staff', {}, 100)).rows.map((row) => row.id)).toEqual(rows.map((row) => row.id));
  });

  it('keeps a walk intact when rows are added between pages', async () => {
    const before = (await allPages('admin', { q: 'FSO-P7S-A-' }, 100)).rows.map((row) => row.id);
    const added: string[] = [];
    const { rows } = await allPages('admin', { q: 'FSO-P7S-A-' }, 20, async (page) => {
      if (page === 2) {
        // newer than everything, older than everything, and tied with the tied group
        added.push(await insertOrder(id.alpha, 'FSO-P7S-A-NEW', '2026-12-01T00:00:00Z'));
        added.push(await insertOrder(id.alpha, 'FSO-P7S-A-OLD', '2026-01-01T00:00:00Z'));
      }
    });
    const seen = rows.map((row) => row.id);
    expect(new Set(seen).size).toBe(seen.length);
    for (const original of before) expect(seen).toContain(original);
    expect(seen).not.toContain(added[0]);
    expect(seen).toContain(added[1]);
    await db.execute(sql`delete from film_supply_orders where id in (${added[0]}, ${added[1]})`);
  });

  it('refuses a cursor issued for one customer under another customer (or none)', async () => {
    const first = await search('admin', q({ customerId: id.custA, limit: '5' }));
    const cursor = first.body.pagination.nextCursor!;
    expect(cursor).toBeTruthy();
    expect((await search('admin', q({ customerId: id.custA, limit: '5', cursor }))).status).toBe(200);
    const other = await search('admin', q({ customerId: id.custB, limit: '5', cursor }));
    expect(other.status).toBe(400);
    expect(other.body.code).toBe('INVALID_CURSOR');
    expect((await search('admin', q({ limit: '5', cursor }))).status).toBe(400);
  });

  it('answers 400 for broken, altered or foreign cursors', async () => {
    const first = await search('staff', q({ limit: '5' }));
    const cursor = first.body.pagination.nextCursor!;
    const payload = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as Record<string, unknown>;
    const bad: Record<string, string> = {
      empty: '',
      garbage: '!!!not-base64!!!',
      notJson: forge('hello'),
      jsonArray: forge([1, 2]),
      jsonNull: forge('null'),
      truncated: cursor.slice(0, cursor.length - 5),
      extraKey: forge({ ...payload, x: 1 }),
      missingKey: forge({ v: payload.v, f: payload.f, t: payload.t }),
      wrongVersion: forge({ ...payload, v: 2 }),
      idNotUuid: forge({ ...payload, i: 'abc' }),
      idNumber: forge({ ...payload, i: 5 }),
      timestampText: forge({ ...payload, t: 'yesterday' }),
      timestampYear10000: forge({ ...payload, t: '10000-01-01 00:00:00+00' }),
      timestampMonth13: forge({ ...payload, t: '2026-13-01 00:00:00+00' }),
      timestampInjection: forge({ ...payload, t: "2026-11-01 00:00:00+00'; select 1; --" }),
      otherFilters: forge({ ...payload, f: 'a'.repeat(24) }),
      tooLong: forge({ ...payload, pad: 'x'.repeat(500) })
    };
    for (const [name, value] of Object.entries(bad)) {
      const result = await search('staff', `limit=5&cursor=${encodeURIComponent(value)}`);
      expect(result.status, name).toBe(400);
      expect(result.body.code, name).toBe('INVALID_CURSOR');
    }
    // a cursor issued for one set of filters is refused under another
    const status = await search('staff', q({ limit: '5', cursor, status: 'DRAFT' }));
    expect(status.status).toBe(400);
    const sameFilters = await search('staff', q({ limit: '3', cursor }));
    expect(sameFilters.status).toBe(200);
  });

  it('never widens visibility, even for a well-formed cursor made by hand', async () => {
    const first = await search('staff', q({ limit: '5' }));
    const payload = JSON.parse(Buffer.from(first.body.pagination.nextCursor!, 'base64url').toString('utf8')) as Record<string, unknown>;
    const farFuture = forge({ ...payload, t: '9999-12-31 23:59:59+00' });
    const result = await search('staff', q({ limit: '100', cursor: farFuture }));
    expect(result.status).toBe(200);
    expect(result.body.orders.every((row) => row.projectCode === 'P7S.ALPHA')).toBe(true);
    expect(result.text).not.toContain(CUSTOMER_B_NAME);
    // and a cursor from the representative's walk gives the staff user nothing from BETA
    const adminFirst = await search('admin', q({ limit: '5' }));
    const adminPayload = JSON.parse(Buffer.from(adminFirst.body.pagination.nextCursor!, 'base64url').toString('utf8'));
    const crossed = await search('staff', q({ limit: '100', cursor: forge({ ...adminPayload, t: '9999-12-31 23:59:59+00' }) }));
    expect(crossed.body.orders.every((row) => row.projectCode === 'P7S.ALPHA')).toBe(true);
  });

  it('gives no cursor on the last page and none for an empty result', async () => {
    const result = await search('admin', q({ q: 'FSO-P7S-B-', limit: '2' }));
    expect(result.body.pagination).toEqual({ hasMore: false, nextCursor: null });
    const empty = await search('admin', q({ q: 'NO-SUCH-CODE' }));
    expect(empty.body).toEqual({ orders: [], count: 0, pagination: { hasMore: false, nextCursor: null } });
  });
});
