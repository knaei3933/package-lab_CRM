/**
 * p8/login-ci (owner decisions Q4 and Q5, "as recommended"), real-DB API tests:
 * - Q4: a login name is one name whatever its letter case. Creating "Tanaka"
 *   next to "tanaka" is refused 409 USER_LOGIN_NAME_EXISTS (a soft-deleted
 *   row counts too), signing in folds case, and the database itself refuses
 *   a case-only twin (users_username_lower_unique).
 * - Q5: a partner name is one name per role whatever its full-width /
 *   half-width form (NFKC). Customer, maker and セブン化学 create and rename
 *   refuse a width-only twin with their 409; other roles and other letters
 *   are not affected; the database refuses it too (accounts_role_name_nfkc_unique).
 * Runs only on an isolated kanei_crm_mvp_test* database.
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
import { LOGIN_NAME_EXISTS_MESSAGE } from '../apps/api/src/user-routes.js';
import { ERROR_DICTIONARY } from '../apps/web/src/lib/error-dictionary-data.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) throw new Error('p8-login-ci tests require an isolated kanei_crm_mvp_test database');
const { db, pool } = createDatabase(databaseUrl);

const adminId = uuidv7();
let adminToken = '';
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(method: string, url: string, body?: unknown, options: { key?: boolean } = {}) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      cookie: `${SESSION_COOKIE}=${adminToken}`,
      ...(method !== 'GET' && options.key !== false ? { 'Idempotency-Key': `p8ci-${tag()}-key` } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text };
}

async function login(username: string, password: string) {
  const response = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  const token = response.headers.get('set-cookie')?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1] ?? null;
  return { status: response.status, body: parsed, token };
}

const createUser = (username: string) => send('POST', '/api/users', { username, displayName: '合成利用者P8CI', role: 'staff' }, { key: false });

async function pgError(promise: Promise<unknown>): Promise<{ code?: string | undefined; constraint?: string | undefined }> {
  try {
    await promise;
  } catch (error) {
    const own = error as { code?: string; constraint?: string; cause?: { code?: string; constraint?: string } };
    return { code: own.code ?? own.cause?.code, constraint: own.constraint ?? own.cause?.constraint };
  }
  return {};
}

const count = async (query: string, values: unknown[]) => (await pool.query(query, values)).rows[0].n as number;

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p8-login-ci-'));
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
  await db.insert(users).values({ id: adminId, username: 'admin_p8ci', passwordHash: 'not-a-login-hash', displayName: '合成代表者P8CI', role: 'admin' } as any);
  const { token, tokenHash } = issueToken();
  await db.insert(sessions).values({ id: uuidv7(), userId: adminId, tokenHash: sessionTokenHashForRole(tokenHash, 'staff'), expiresAt: new Date(Date.now() + 3600_000) });
  adminToken = token;
});

afterAll(async () => { await pool.end(); });

describe('Q4: a login name is one name whatever its letter case', () => {
  it('refuses a second user whose name differs only in case (409 USER_LOGIN_NAME_EXISTS) and writes nothing', async () => {
    const base = `Tanaka_${tag()}`;
    const first = await createUser(base);
    expect(first.status, first.text).toBe(201);
    for (const twin of [base.toLowerCase(), base.toUpperCase(), `  ${base.toLowerCase()}  `]) {
      const refused = await createUser(twin);
      expect(refused.status, `${twin}: ${refused.text}`).toBe(409);
      expect(refused.body).toEqual({ error: LOGIN_NAME_EXISTS_MESSAGE, code: 'USER_LOGIN_NAME_EXISTS' });
      expect(refused.body).not.toHaveProperty('initialPassword');
    }
    expect(await count('select count(*)::int as n from users where lower(username) = lower($1)', [base])).toBe(1);
    expect(await count(`select count(*)::int as n from audit_events where action = 'USER_CREATED' and after_state->>'username' ilike $1`, [base])).toBe(1);
  });

  it('a soft-deleted user still holds the name in every case (the index covers every row)', async () => {
    const base = `deleted_${tag()}`;
    const first = await createUser(base);
    expect(first.status, first.text).toBe(201);
    await pool.query('update users set deleted_at = now() where id = $1', [first.body.user.id]);
    const refused = await createUser(base.toUpperCase());
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe('USER_LOGIN_NAME_EXISTS');
  });

  it('names that differ in more than case are still separate users', async () => {
    const base = `sato_${tag()}`;
    expect((await createUser(base)).status).toBe(201);
    expect((await createUser(`${base}2`)).status).toBe(201);
  });

  it('signs in with any letter case of the stored name, as that one user; a wrong password still fails', async () => {
    const stored = `Suzuki_${tag()}`;
    const created = await createUser(stored);
    expect(created.status, created.text).toBe(201);
    const password = created.body.initialPassword as string;
    for (const typed of [stored, stored.toLowerCase(), stored.toUpperCase()]) {
      const answer = await login(typed, password);
      expect(answer.status, `${typed}: ${JSON.stringify(answer.body)}`).toBe(201);
      const { rows } = await pool.query('select s.user_id from sessions s where s.revoked_at is null and s.user_id = $1', [created.body.user.id]);
      expect(rows.length).toBeGreaterThan(0);
    }
    const wrong = await login(stored.toLowerCase(), 'deliberately-wrong-password');
    expect(wrong.status).toBe(401);
    expect(wrong.body.code).toBe('INVALID_CREDENTIALS');
  });

  it('the database refuses a case-only twin written past the API (users_username_lower_unique)', async () => {
    const base = `Direct_${tag()}`;
    await db.insert(users).values({ id: uuidv7(), username: base, passwordHash: 'not-a-login-hash', displayName: '合成直接P8CI', role: 'viewer' } as any);
    const error = await pgError(db.insert(users).values({ id: uuidv7(), username: base.toLowerCase(), passwordHash: 'not-a-login-hash', displayName: '合成直接P8CI', role: 'viewer' } as any));
    expect(error).toEqual({ code: '23505', constraint: 'users_username_lower_unique' });
  });

  it('the API message, the message table and the screen dictionary say that case does not count', () => {
    expect(ERROR_MESSAGES_JA.USER_LOGIN_NAME_EXISTS).toBe('このログイン名はすでに使われています（大文字・小文字の違いだけのログイン名も同じとみなします）。別のログイン名を入力してください');
    const entry = (ERROR_DICTIONARY as Record<string, { ja: string; ko: string }>).USER_LOGIN_NAME_EXISTS!;
    expect(entry.ja).toBe(`${ERROR_MESSAGES_JA.USER_LOGIN_NAME_EXISTS}。`);
    expect(entry.ko).toContain('대문자·소문자');
  });
});

describe('Q5: a partner name is one name per role whatever its full-width / half-width form', () => {
  const customer = (name: string, extra: Record<string, unknown> = {}) => send('POST', '/api/partner-accounts', { name, ...extra });
  const maker = (name: string) => send('POST', '/api/maker-accounts', { name });

  it('customer create: 合成顧客Ａ (full-width) after 合成顧客A (half-width) is 409 PARTNER_ACCOUNT_DUPLICATE on name, nothing written', async () => {
    const t = tag();
    const first = await customer(`合成顧客A${t}`);
    expect(first.status, first.text).toBe(201);
    const fullWidthTag = [...t].map((c) => String.fromCodePoint(c.codePointAt(0)! + 0xfee0)).join('');
    const refused = await customer(`合成顧客Ａ${fullWidthTag}`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
    expect(refused.body.error).toContain('全角・半角の違いだけの名前も同じとみなします');
    expect(await count(`select count(*)::int as n from accounts where role = 'end_customer' and normalize(name, NFKC) = $1`, [`合成顧客A${t}`])).toBe(1);
  });

  it('half-width katakana and a full-width digit fold too (NFKC), and a soft-deleted customer still holds the name', async () => {
    const t = tag();
    const first = await customer(`ｺﾞｳｾｲ商事1-${t}`);
    expect(first.status, first.text).toBe(201);
    expect((await customer(`ゴウセイ商事１-${t}`)).status).toBe(409);
    await pool.query('update accounts set deleted_at = now() where id = $1', [first.body.id]);
    expect((await customer(`ゴウセイ商事1-${t}`)).status).toBe(409);
  });

  it('letter case and other letters are not folded; the same name under another role is allowed', async () => {
    const t = tag();
    expect((await customer(`ABC商事${t}`)).status).toBe(201);
    expect((await customer(`abc商事${t}`)).status).toBe(201);
    expect((await customer(`ABD商事${t}`)).status).toBe(201);
    const asMaker = await maker(`ＡＢＣ商事${t}`);
    expect(asMaker.status, asMaker.text).toBe(201);
  });

  it('customer rename to a width-only twin of another customer is 409 and leaves the name unchanged', async () => {
    const t = tag();
    const a = await customer(`合成改名A${t}`);
    const b = await customer(`合成改名B${t}`);
    expect([a.status, b.status]).toEqual([201, 201]);
    const refused = await send('PATCH', `/api/partner-accounts/${b.body.id}/identity`, { name: `合成改名Ａ${t}`, externalCode: null });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
    expect((await pool.query('select name from accounts where id = $1', [b.body.id])).rows[0].name).toBe(`合成改名B${t}`);
    // The customer's own name in the other width is its own name, not a clash.
    const own = await send('PATCH', `/api/partner-accounts/${a.body.id}/identity`, { name: `合成改名Ａ${t}`, externalCode: null });
    expect(own.status, own.text).toBe(200);
  });

  it('maker create refuses a width-only twin with 409 DUPLICATE on name (the create code) and rename with 409 MAKER_ACCOUNT_DUPLICATE', async () => {
    const t = tag();
    const first = await maker(`合成メーカーK${t}`);
    expect(first.status, first.text).toBe(201);
    const refused = await maker(`合成メーカーＫ${t}`);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toEqual({ error: ERROR_MESSAGES_JA.MAKER_ACCOUNT_DUPLICATE, code: 'DUPLICATE', field: 'name' });
    const other = await maker(`合成メーカーL${t}`);
    expect(other.status).toBe(201);
    const rename = await send('PATCH', `/api/maker-accounts/${other.body.id}/identity`, { name: `合成メーカーＫ${t}` });
    expect(rename.status, rename.text).toBe(409);
    expect(rename.body.code).toBe('MAKER_ACCOUNT_DUPLICATE');
    expect(await count(`select count(*)::int as n from accounts where role = 'maker' and normalize(name, NFKC) = $1`, [`合成メーカーK${t}`])).toBe(1);
  });

  it('セブン化学: a deleted one whose name differs only in width still blocks the name (409 on name)', async () => {
    const t = tag();
    await pool.query(`insert into accounts (id, name, role, deleted_at) values ($1, $2, 'seven', now())`, [uuidv7(), `合成セブンS${t}`]);
    const refused = await send('POST', '/api/partner-accounts/seven', { name: `合成セブンＳ${t}` });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
  });

  it('the database refuses a width-only twin written past the API (accounts_role_name_nfkc_unique)', async () => {
    const t = tag();
    await pool.query(`insert into accounts (id, name, role) values ($1, $2, 'end_customer')`, [uuidv7(), `合成直接A${t}`]);
    const error = await pgError(pool.query(`insert into accounts (id, name, role) values ($1, $2, 'end_customer')`, [uuidv7(), `合成直接Ａ${t}`]));
    expect(error).toEqual({ code: '23505', constraint: 'accounts_role_name_nfkc_unique' });
  });

  it('the screen dictionary says width does not count for customers and makers', () => {
    const dictionary = ERROR_DICTIONARY as Record<string, { ja: string; ko: string }>;
    for (const code of ['PARTNER_ACCOUNT_DUPLICATE', 'MAKER_ACCOUNT_DUPLICATE'] as const) {
      expect(dictionary[code]!.ja).toBe(`${ERROR_MESSAGES_JA[code]}。`);
      expect(dictionary[code]!.ja).toContain('全角・半角の違いだけの名前');
      expect(dictionary[code]!.ko).toContain('전각·반각');
    }
  });
});
