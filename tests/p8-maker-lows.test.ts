/**
 * p8/lows-ui (p7-maker-accept1 L-1, L-2): the maker rename / stop routes.
 * - L-1: a deleted maker (not in the list) still holds its name (the DB unique (name, role) counts deleted rows), so a rename
 *   to that name is refused with 409 MAKER_ACCOUNT_DUPLICATE — and the sentence now says deleted makers count, instead of
 *   sending the representative to a list where the maker is not.
 * - L-2: the 200 answers carry the customer route's fields: role, and changedFields on the rename (fields only added).
 * Real database (kanei_crm_mvp_test, tests/setup.ts); no mock stands in for the API or the database.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDatabase, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { ERROR_MESSAGES_JA } from '../apps/api/src/error-codes.js';
import { ERROR_DICTIONARY } from '../apps/web/src/lib/error-dictionary-data.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p8-maker-lows tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const adminId = uuidv7();
let adminToken = '';
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(method: string, url: string, body?: unknown) {
  const response = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json', cookie: `${SESSION_COOKIE}=${adminToken}`, ...(method === 'GET' ? {} : { 'Idempotency-Key': `p8mk-${tag()}-key` }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}
const createMaker = async (extra: Record<string, unknown> = {}) => {
  const answer = await send('POST', '/api/maker-accounts', { name: `合成P8メーカー${tag()}`, ...extra });
  expect(answer.status, answer.text).toBe(201);
  return answer.body as Record<string, any>;
};
const identityUrl = (id: string) => `/api/maker-accounts/${id}/identity`;
const activationUrl = (id: string) => `/api/maker-accounts/${id}/activation`;

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p8-maker-'));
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
  await db.insert(users).values({ id: adminId, username: 'admin_p8mk', passwordHash: 'not-a-login-hash', displayName: '合成代表者P8', role: 'admin' } as any);
  const { token, tokenHash } = issueToken();
  await db.insert(sessions).values({ id: uuidv7(), userId: adminId, tokenHash: sessionTokenHashForRole(tokenHash, 'staff'), expiresAt: new Date(Date.now() + 3600_000) });
  adminToken = token;
});

afterAll(async () => { await pool.end(); });

describe('L-1: a rename to a deleted maker\'s name says that deleted makers count', () => {
  it('the deleted maker is not in the list, the rename is refused 409 with the new sentence, and nothing changes', async () => {
    const deleted = await createMaker();
    await pool.query('update accounts set deleted_at = now() where id = $1', [deleted.id]);
    const list = (await send('GET', '/api/maker-accounts')).body.makers as any[];
    expect(list.some((maker) => maker.id === deleted.id)).toBe(false);
    const other = await createMaker();
    const refused = await send('PATCH', identityUrl(other.id), { name: deleted.name });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'MAKER_ACCOUNT_DUPLICATE', field: 'name' });
    expect(refused.body.error).toContain('削除したメーカーもふくみます');
    expect(refused.body.error).not.toContain('一覧で確認');
    expect((await pool.query('select name from accounts where id = $1', [other.id])).rows[0].name).toBe(other.name);
  });

  it('the API sentence, the API message table and the web dictionary say the same (the dictionary ends with 。)', () => {
    expect(ERROR_MESSAGES_JA.MAKER_ACCOUNT_DUPLICATE).toBe('同じ名前のメーカーがすでにあります（全角・半角の違いだけの名前、一覧に出ない削除したメーカーもふくみます）。別の名前にしてください');
    const entry = (ERROR_DICTIONARY as Record<string, { ja: string; ko: string }>).MAKER_ACCOUNT_DUPLICATE!;
    expect(entry.ja).toBe(`${ERROR_MESSAGES_JA.MAKER_ACCOUNT_DUPLICATE}。`);
    expect(entry.ko).toContain('삭제된 제조사');
  });
});

describe('L-2: the 200 answers carry the customer route\'s role and changedFields', () => {
  it('rename: role maker and changedFields [name]; the same name again: changed false and changedFields []', async () => {
    const maker = await createMaker({ externalCode: `P8MK-${tag()}` });
    const renamed = await send('PATCH', identityUrl(maker.id), { name: `合成P8改名${tag()}` });
    expect(renamed.status, renamed.text).toBe(200);
    expect(renamed.body).toMatchObject({ id: maker.id, role: 'maker', externalCode: maker.externalCode, isActive: true, changed: true, changedFields: ['name'] });
    const same = await send('PATCH', identityUrl(maker.id), { name: renamed.body.name });
    expect(same.status).toBe(200);
    expect(same.body).toMatchObject({ role: 'maker', changed: false, changedFields: [] });
  });

  it('stop and resume: role maker, externalCode kept, isActive and changed as before', async () => {
    const maker = await createMaker({ externalCode: `P8MK-${tag()}` });
    const stopped = await send('PATCH', activationUrl(maker.id), { isActive: false });
    expect(stopped.status, stopped.text).toBe(200);
    expect(stopped.body).toEqual({ id: maker.id, name: maker.name, role: 'maker', externalCode: maker.externalCode, isActive: false, changed: true });
    const again = await send('PATCH', activationUrl(maker.id), { isActive: false });
    expect(again.body).toEqual({ id: maker.id, name: maker.name, role: 'maker', externalCode: maker.externalCode, isActive: false, changed: false });
  });
});
