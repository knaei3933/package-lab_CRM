/**
 * p7/seven (go-live rehearsal F1 and 「本番の日に人が決めること」2), real database, no mock of the API or the DB:
 * - POST /api/partner-accounts/seven: the representative registers THE セブン化学 account once
 *   (role matrix, input checks, one audit row, a second and three parallel attempts give one row);
 * - POST /api/me/password: the signed-in person changes their own password
 *   (current password checked and counted by the login lock, other sessions cut, old password dead,
 *   no value or hash in the audit row, all four roles, no way to change another person's).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// fix2 N-5: the real hashPassword, counted (the API and this file share the module), so a test can see
// whether step 2 ran scrypt for a ticket that does not pass.
vi.mock('../apps/api/src/password.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../apps/api/src/password.js')>();
  return { ...real, hashPassword: vi.fn(real.hashPassword) };
});
import { sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { accounts, createDatabase, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { loginGuardIdentity, LOGIN_FAILURE_LIMIT } from '../apps/api/src/login-guard.js';
import { hashPassword } from '../apps/api/src/password.js';
import { checkOwnPasswordTicket, issueOwnPasswordTicket } from '../apps/api/src/own-password.js';

const databaseUrl = process.env.DATABASE_URL!;
// The shared test database, or this batch's own scratch database (same schema, ledger 35).
if (!/@127\.0\.0\.1:5434\/(kanei_crm_mvp_test|kanei_crm_p7seven_20261128)($|\?)/.test(databaseUrl)) {
  throw new Error('p7-seven tests require kanei_crm_mvp_test (or the p7seven scratch database)');
}
const { db, pool } = createDatabase(databaseUrl);

const ROLES = ['admin', 'staff', 'viewer', 'auditor'] as const;
type Role = (typeof ROLES)[number];
const ids: Record<Role, string> = { admin: uuidv7(), staff: uuidv7(), viewer: uuidv7(), auditor: uuidv7() };
const usernames: Record<Role, string> = { admin: 'seven_admin', staff: 'seven_staff', viewer: 'seven_viewer', auditor: 'seven_auditor' };
// Synthetic test passwords (not secrets): each role's starting password.
const startPassword = (role: Role) => `p7seven-start-${role}-pass`;
const tokens: Record<Role, string> = { admin: '', staff: '', viewer: '', auditor: '' };
let app: ReturnType<typeof createApp>;
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function request(cookie: string | null, method: string, url: string, body?: unknown, key: string | null = `p7seven-${tag()}`) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(cookie ? { cookie: `${SESSION_COOKIE}=${cookie}` } : {}),
      ...(method !== 'GET' && key ? { 'Idempotency-Key': key } : {})
    },
    ...(body === undefined ? {} : { body: typeof body === 'string' ? body : JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const as = (role: Role | null) => (role ? tokens[role] : null);
const createSeven = (role: Role | null, body: unknown, key?: string) => request(as(role), 'POST', '/api/partner-accounts/seven', body, key);
const changePassword = (cookie: string | null, body: unknown) => request(cookie, 'POST', '/api/me/password', body, null);
const confirmPassword = (cookie: string | null, body: unknown) => request(cookie, 'POST', '/api/me/password/confirm', body, null);
/** Both steps: step 1 with the current password, step 2 typing back the shown password. */
async function changeOwnPassword(cookie: string | null, currentPassword: string) {
  const prepared = await changePassword(cookie, { currentPassword });
  expect(prepared.status, prepared.text).toBe(200);
  const confirmed = await confirmPassword(cookie, { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword });
  return { prepared, confirmed, password: prepared.body.pendingPassword as string };
}
const login = (role: Role, password: string) => request(null, 'POST', '/api/auth/login', { username: usernames[role], password }, null);

async function newSession(role: Role): Promise<string> {
  const { token, tokenHash } = issueToken();
  await db.insert(sessions).values({ id: uuidv7(), userId: ids[role], tokenHash: sessionTokenHashForRole(tokenHash, role), expiresAt: new Date(Date.now() + 3600_000) });
  return token;
}
const sessionCookieOf = (headers: Headers) => headers.getSetCookie().find((cookie) => cookie.startsWith(`${SESSION_COOKIE}=`))?.split(';')[0]!.slice(SESSION_COOKIE.length + 1) ?? null;
const sevenRows = async () => (await pool.query("select id, name, role::text as role, external_code, postal_code, address, phone, is_active, contact_email from accounts where role = 'seven' order by created_at")).rows;
const sevenAudits = async () => (await pool.query("select action, entity_type, entity_id, project_id, actor_user_id, before_state, after_state, request_metadata from audit_events where action = 'SEVEN_ACCOUNT_CREATED' order by occurred_at, id")).rows;
const auditCount = async () => Number((await pool.query('select count(*)::int as n from audit_events')).rows[0].n);
const storedHash = async (role: Role) => (await pool.query('select password_hash from users where id = $1', [ids[role]])).rows[0].password_hash as string;

async function resetDatabase() {
  await db.execute(sql`
    truncate table audit_events, delivery_confirmations, film_deliveries, filling_deliveries,
      film_supply_order_lines, filling_order_lines, film_supply_orders, filling_orders,
      seven_purchase_orders, pre_order_references, document_versions, documents,
      artwork_revisions, artwork_approval_events, evidence_manual_verifications,
      maker_po_events, maker_po_send_manual_verifications, maker_purchase_orders, commission_readiness,
      seven_po_order_facts, maker_recipient_addresses, idempotency_keys, maker_po_display_numbers,
      project_assignments, projects, sessions, accounts, users cascade
  `);
  for (const role of ROLES) {
    await db.insert(users).values({
      id: ids[role], username: usernames[role], passwordHash: await hashPassword(startPassword(role)), displayName: `合成${role}P7S`, role
    } as any);
    tokens[role] = await newSession(role);
  }
}

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR = await mkdtemp(path.join(os.tmpdir(), 'kanei-p7seven-'));
  app = createApp({ db });
});
afterAll(async () => { await pool.end(); });

const SEVEN = { name: '  合成セブン化学   株式会社 ', externalCode: ' P7S-SEVEN ', postalCode: '〒１０００００５', address: '東京都千代田区丸の内9-9-9', phone: '０３－９９９９－０００１' };

describe('POST /api/partner-accounts/seven (セブン化学, once)', () => {
  beforeEach(resetDatabase);

  it('role matrix: no session 401, staff / viewer / auditor 403 CEO_ONLY, nothing written; the representative 201', async () => {
    const before = await auditCount();
    expect((await createSeven(null, SEVEN)).status).toBe(401);
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      const refused = await createSeven(role, SEVEN);
      expect(refused.status, role).toBe(403);
      expect(refused.body.code, role).toBe('CEO_ONLY');
    }
    expect(await sevenRows()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
    const created = await createSeven('admin', SEVEN);
    expect(created.status, created.text).toBe(201);
    expect(created.headers.get('cache-control')).toBe('private, no-store');
  });

  it('stores the seed.ts shape (accounts row, role seven) with the customer creation normalisation, and writes exactly one SEVEN_ACCOUNT_CREATED row', async () => {
    const created = await createSeven('admin', SEVEN);
    expect(created.status, created.text).toBe(201);
    expect(created.body).toMatchObject({ name: '合成セブン化学 株式会社', role: 'seven', externalCode: 'P7S-SEVEN', postalCode: '100-0005', phone: '03-9999-0001', contactEmail: null, isActive: true, projectCodes: [] });
    expect(await sevenRows()).toEqual([{
      id: created.body.id, name: '合成セブン化学 株式会社', role: 'seven', external_code: 'P7S-SEVEN', postal_code: '100-0005',
      address: '東京都千代田区丸の内9-9-9', phone: '03-9999-0001', is_active: true, contact_email: null
    }]);
    const audits = await sevenAudits();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      entity_type: 'account', entity_id: created.body.id, project_id: null, actor_user_id: ids.admin, before_state: null,
      after_state: { id: created.body.id, name: '合成セブン化学 株式会社', role: 'seven', externalCode: 'P7S-SEVEN', postalCode: '100-0005', address: '東京都千代田区丸の内9-9-9', phone: '03-9999-0001' },
      request_metadata: { operation: 'partner_account:manage' }
    });
    // The representative's list and history read it like any partner account.
    const list = await request(tokens.admin, 'GET', '/api/partner-accounts');
    expect(list.body.accounts.map((row: any) => row.role)).toEqual(['seven']);
    const history = await request(tokens.admin, 'GET', '/api/partner-accounts/history');
    expect(history.body.events.map((row: any) => row.action)).toEqual(['SEVEN_ACCOUNT_CREATED']);
  });

  it.each([
    ['no body', 'not json', 'PARTNER_ACCOUNT_INVALID', 'name'],
    ['empty name', { ...SEVEN, name: '   ' }, 'PARTNER_ACCOUNT_INVALID', 'name'],
    ['name over 200 code points', { ...SEVEN, name: '𠮷'.repeat(201) }, 'PARTNER_ACCOUNT_INVALID', 'name'],
    ['NUL in the name', { ...SEVEN, name: '合成\u0000セブン' }, 'PARTNER_ACCOUNT_INVALID', 'name'],
    ['bidi override in the name', { ...SEVEN, name: '合成‮セブン' }, 'PARTNER_ACCOUNT_INVALID', 'name'],
    ['code over 64', { ...SEVEN, externalCode: 'X'.repeat(65) }, 'PARTNER_ACCOUNT_INVALID', 'externalCode'],
    ['control character in the code', { ...SEVEN, externalCode: 'P7\u0007S' }, 'PARTNER_ACCOUNT_INVALID', 'externalCode'],
    ['postal code of 6 digits', { ...SEVEN, postalCode: '12-345' }, 'PARTNER_PROFILE_INVALID', 'postalCode'],
    ['postal code of 8 digits', { ...SEVEN, postalCode: '100-00055' }, 'PARTNER_PROFILE_INVALID', 'postalCode'],
    ['NUL in the address', { ...SEVEN, address: '東京都\u0000千代田区' }, 'PARTNER_PROFILE_INVALID', 'address'],
    ['letters in the phone', { ...SEVEN, phone: '03-abcd-0001' }, 'PARTNER_PROFILE_INVALID', 'phone']
  ])('422 for %s, and nothing is written', async (_label, body, code, field) => {
    const before = await auditCount();
    const refused = await createSeven('admin', body);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body).toMatchObject({ code, field });
    expect(await sevenRows()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
  });

  it('a second registration is refused 409 SEVEN_ACCOUNT_EXISTS, also with another name, and also while the first is stopped', async () => {
    expect((await createSeven('admin', SEVEN)).status).toBe(201);
    const again = await createSeven('admin', { name: '合成セブン化学（別名）' });
    expect(again.status, again.text).toBe(409);
    expect(again.body.code).toBe('SEVEN_ACCOUNT_EXISTS');
    await pool.query("update accounts set is_active = false where role = 'seven'");
    const stopped = await createSeven('admin', { name: '合成セブン化学（三つめ）' });
    expect(stopped.status).toBe(409);
    expect(stopped.body.code).toBe('SEVEN_ACCOUNT_EXISTS');
    expect(await sevenRows()).toHaveLength(1);
    expect(await sevenAudits()).toHaveLength(1);
  });

  it('three registrations sent at the same time give one row and one audit row (one 201, two 409)', async () => {
    const answers = await Promise.all([1, 2, 3].map((n) => createSeven('admin', { name: `合成セブン化学 並列${n}` })));
    expect(answers.map((answer) => answer.status).sort()).toEqual([201, 409, 409]);
    expect(answers.filter((answer) => answer.status === 409).every((answer) => answer.body.code === 'SEVEN_ACCOUNT_EXISTS')).toBe(true);
    const rows = await sevenRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(answers.find((answer) => answer.status === 201)!.body.id);
    expect(await sevenAudits()).toHaveLength(1);
  });

  it('a creation that commits while the request waits is seen: the request waits on the creation lock, then answers 409 (no second row)', async () => {
    // Deterministic form of the race: another connection holds the creation lock and inserts a セブン化学 row.
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query('select pg_advisory_xact_lock(215471, 1)');
      await other.query("insert into accounts (id, name, role, external_code) values ($1, '合成セブン化学（先）', 'seven', 'P7S-FIRST')", [uuidv7()]);
      let settled = false;
      const pending = createSeven('admin', { name: '合成セブン化学（後）' }).finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(settled, 'the request must wait for the creation lock').toBe(false);
      await other.query('commit');
      const answer = await pending;
      expect(answer.status, answer.text).toBe(409);
      expect(answer.body.code).toBe('SEVEN_ACCOUNT_EXISTS');
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release();
    }
    expect((await sevenRows()).map((row) => row.name)).toEqual(['合成セブン化学（先）']);
    expect(await sevenAudits()).toHaveLength(0);
  });

  it('a repeat with the same Idempotency-Key replays the first answer and writes nothing more', async () => {
    const key = `p7seven-same-${tag()}`;
    const first = await createSeven('admin', SEVEN, key);
    const second = await createSeven('admin', SEVEN, key);
    expect(first.status).toBe(201);
    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(await sevenRows()).toHaveLength(1);
    expect(await sevenAudits()).toHaveLength(1);
  });

  it('a code another account already uses is 409 PARTNER_ACCOUNT_DUPLICATE (externalCode), and no セブン化学 row appears', async () => {
    await db.insert(accounts).values({ id: uuidv7(), name: '合成顧客P7S', role: 'end_customer', externalCode: 'P7S-TAKEN' } as any);
    const refused = await createSeven('admin', { name: '合成セブン化学', externalCode: 'P7S-TAKEN' });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'externalCode' });
    expect(await sevenRows()).toHaveLength(0);
  });

  it('L-6 (B1): only a soft-deleted セブン化学 left — a registration with another name is 201 (a deleted row is not "already registered")', async () => {
    expect((await createSeven('admin', SEVEN)).status).toBe(201);
    await pool.query("update accounts set deleted_at = now() where role = 'seven'");
    const again = await createSeven('admin', { name: '合成セブン化学（登録しなおし）' });
    expect(again.status, again.text).toBe(201);
    expect((await sevenRows()).filter((row) => row.name === '合成セブン化学（登録しなおし）')).toHaveLength(1);
  });

  it('L-4: the same name as a soft-deleted セブン化学 is 409 PARTNER_ACCOUNT_DUPLICATE (field name) saying it was deleted, not SEVEN_ACCOUNT_EXISTS', async () => {
    expect((await createSeven('admin', SEVEN)).status).toBe(201);
    await pool.query("update accounts set deleted_at = now() where role = 'seven'");
    const refused = await createSeven('admin', { name: SEVEN.name });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body).toMatchObject({ code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'name' });
    expect(refused.body.error).toContain('削除');
    expect(await sevenAudits()).toHaveLength(1);
  });

  it('creation only: the existing edit / stop routes still refuse a セブン化学 row (404), its name and state stay', async () => {
    const created = await createSeven('admin', SEVEN);
    const identity = await request(tokens.admin, 'PATCH', `/api/partner-accounts/${created.body.id}/identity`, { name: '別の名前', externalCode: null });
    const activation = await request(tokens.admin, 'PATCH', `/api/partner-accounts/${created.body.id}/activation`, { isActive: false });
    expect([identity.status, activation.status]).toEqual([404, 404]);
    expect((await sevenRows())[0]).toMatchObject({ name: '合成セブン化学 株式会社', is_active: true });
  });

  it('empty database: a project is refused 422 before the registration and created 201 after it', async () => {
    const customer = await request(tokens.admin, 'POST', '/api/partner-accounts', { name: '合成顧客P7S' });
    const maker = await request(tokens.admin, 'POST', '/api/maker-accounts', { name: '合成メーカーP7S' });
    expect([customer.status, maker.status], `${customer.text} ${maker.text}`).toEqual([201, 201]);
    const project = (seven: string) => request(tokens.admin, 'POST', '/api/projects', {
      code: `P7S-${tag()}`, name: '合成案件P7S', route: 'F1',
      endCustomerAccountId: customer.body.id, sevenAccountId: seven, makerAccountId: maker.body.id
    });
    // No セブン化学 to pick: the slot can only repeat another account (the rehearsal's attempt).
    const before = await project(customer.body.id);
    expect(before.status).toBe(422);
    expect(before.body.code).toBe('PROJECT_ACCOUNTS_REQUIRED');
    const seven = await createSeven('admin', SEVEN);
    expect(seven.status).toBe(201);
    const after = await project(seven.body.id);
    expect(after.status, after.text).toBe(201);
  });
});

describe('POST /api/me/password + /confirm (own password, two steps)', () => {
  beforeEach(resetDatabase);

  it.each(ROLES)('%s: step 1 shows a new password that is not in effect yet; step 2 switches — old one dead, new one logs in, a fresh session', async (role) => {
    const hash = await storedHash(role);
    const prepared = await changePassword(tokens[role], { currentPassword: startPassword(role) });
    expect(prepared.status, prepared.text).toBe(200);
    expect(prepared.headers.get('cache-control')).toBe('private, no-store');
    expect(prepared.body).toMatchObject({ inEffect: false });
    expect(prepared.body.pendingPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(sessionCookieOf(prepared.headers)).toBeNull();
    // Step 1 writes nothing: the hash, the sessions and the audit stay as they were.
    expect(await storedHash(role)).toBe(hash);
    expect((await request(tokens[role], 'GET', '/api/me')).status).toBe(200);
    expect((await login(role, startPassword(role))).status).toBe(201);
    expect(await auditCount()).toBe(0);
    const confirmed = await confirmPassword(tokens[role], { confirmToken: prepared.body.confirmToken, newPassword: ` ${prepared.body.pendingPassword} ` });
    expect(confirmed.status, confirmed.text).toBe(200);
    expect(confirmed.headers.get('cache-control')).toBe('private, no-store');
    expect(confirmed.body).toMatchObject({ changed: true });
    expect(JSON.stringify(confirmed.body)).not.toContain(prepared.body.pendingPassword);
    const cookie = sessionCookieOf(confirmed.headers);
    expect(cookie).not.toBeNull();
    expect(cookie).not.toBe(tokens[role]);
    expect((await request(cookie, 'GET', '/api/me')).status).toBe(200);
    expect((await request(tokens[role], 'GET', '/api/me')).status).toBe(401);
    expect((await login(role, startPassword(role))).status).toBe(401);
    expect((await login(role, prepared.body.pendingPassword)).status).toBe(201);
  });

  it('M-1: when step 1 is answered but the answer is lost, nothing has changed — the person still logs in with the password they know', async () => {
    const prepared = await changePassword(tokens.admin, { currentPassword: startPassword('admin') });
    expect(prepared.status).toBe(200);
    // (the answer never reaches the person: step 2 is never sent)
    expect((await login('admin', startPassword('admin'))).status).toBe(201);
    expect((await login('admin', prepared.body.pendingPassword)).status).toBe(401);
    expect(Number((await pool.query("select count(*)::int as n from audit_events where action = 'USER_PASSWORD_CHANGED'")).rows[0].n)).toBe(0);
  });

  it('step 2 with a typed value that is not the shown one: 422 NEW_PASSWORD_MISMATCH, nothing changes, not counted by the lock; the right value then works', async () => {
    const hash = await storedHash('staff');
    const prepared = await changePassword(tokens.staff, { currentPassword: startPassword('staff') });
    for (let n = 0; n < LOGIN_FAILURE_LIMIT + 1; n += 1) {
      const refused = await confirmPassword(tokens.staff, { confirmToken: prepared.body.confirmToken, newPassword: `typo-${n}` });
      expect(refused.status, refused.text).toBe(422);
      expect(refused.body).toMatchObject({ code: 'NEW_PASSWORD_MISMATCH', field: 'newPassword' });
    }
    expect(await storedHash('staff')).toBe(hash);
    expect(Number((await pool.query("select count(*)::int as n from audit_events where action = 'LOGIN_FAILED'")).rows[0].n)).toBe(0);
    const confirmed = await confirmPassword(tokens.staff, { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword });
    expect(confirmed.status, confirmed.text).toBe(200);
  });

  it('fix2 N-5: step 2 makes the new hash (scrypt) only for a ticket that passes — broken, foreign, expired, used tickets and typos run none', async () => {
    const counted = vi.mocked(hashPassword);
    const prepared = await changePassword(tokens.staff, { currentPassword: startPassword('staff') });
    const ticket = prepared.body.confirmToken as string;
    const pendingPassword = prepared.body.pendingPassword as string;
    const parts = ticket.split('.');
    const expired = issueOwnPasswordTicket({
      userId: ids.staff, currentHash: await storedHash('staff'), newPassword: pendingPassword, now: new Date(Date.now() - 11 * 60_000)
    }).ticket;
    const otherPerson = (await changePassword(tokens.auditor, { currentPassword: startPassword('auditor') })).body.confirmToken as string;
    const refusals: Array<[string, string, number]> = [
      ['x', pendingPassword, 409],
      [[...parts.slice(0, 5), 'AAAA'].join('.'), pendingPassword, 409],
      [otherPerson, pendingPassword, 409],
      [expired, pendingPassword, 409],
      [ticket, `${pendingPassword}x`, 422]
    ];
    counted.mockClear();
    for (const [confirmToken, newPassword, status] of refusals) {
      const refused = await confirmPassword(tokens.staff, { confirmToken, newPassword });
      expect(refused.status, `${confirmToken.slice(0, 12)} ${refused.text}`).toBe(status);
    }
    // 40 at once with a broken ticket: all refused, still no scrypt.
    const burst = await Promise.all(Array.from({ length: 40 }, () => confirmPassword(tokens.staff, { confirmToken: 'x', newPassword: pendingPassword })));
    expect(burst.map((answer) => answer.status)).toEqual(Array(40).fill(409));
    expect(counted).not.toHaveBeenCalled();
    // The passing ticket: exactly one hash, and it switches.
    const confirmed = await confirmPassword(tokens.staff, { confirmToken: ticket, newPassword: pendingPassword });
    expect(confirmed.status, confirmed.text).toBe(200);
    expect(counted).toHaveBeenCalledTimes(1);
    // Used once: the same ticket again runs no scrypt either.
    counted.mockClear();
    expect((await confirmPassword(sessionCookieOf(confirmed.headers), { confirmToken: ticket, newPassword: pendingPassword })).status).toBe(409);
    expect(counted).not.toHaveBeenCalled();
    expect((await login('staff', pendingPassword)).status).toBe(201);
  });

  it('a ticket works once: a second confirmation with it is 409 PASSWORD_CHANGE_TICKET_INVALID and the new password stays', async () => {
    const { prepared, confirmed, password } = await changeOwnPassword(tokens.viewer, startPassword('viewer'));
    expect(confirmed.status).toBe(200);
    const fresh = sessionCookieOf(confirmed.headers);
    const again = await confirmPassword(fresh, { confirmToken: prepared.body.confirmToken, newPassword: password });
    expect(again.status, again.text).toBe(409);
    expect(again.body).toMatchObject({ code: 'PASSWORD_CHANGE_TICKET_INVALID', reason: 'changed_or_invalid' });
    expect((await login('viewer', password)).status).toBe(201);
  });

  it('L-6 (A2): two tabs prepare and both confirm — one switches (200), the other is told the password changed meanwhile (409, not "wrong current password"), and the returned password logs in', async () => {
    const tabA = await changePassword(tokens.auditor, { currentPassword: startPassword('auditor') });
    const otherTab = await newSession('auditor');
    const tabB = await changePassword(otherTab, { currentPassword: startPassword('auditor') });
    const answers = await Promise.all([
      confirmPassword(tokens.auditor, { confirmToken: tabA.body.confirmToken, newPassword: tabA.body.pendingPassword }),
      confirmPassword(otherTab, { confirmToken: tabB.body.confirmToken, newPassword: tabB.body.pendingPassword })
    ]);
    expect(answers.map((answer) => answer.status).sort()).toEqual([200, 409]);
    const loser = answers.find((answer) => answer.status === 409)!;
    expect(loser.body.code).toBe('PASSWORD_CHANGE_TICKET_INVALID');
    expect(loser.body.error).toContain('別の操作');
    const winner = answers[0]!.status === 200 ? tabA : tabB;
    expect((await login('auditor', winner.body.pendingPassword)).status).toBe(201);
    expect(Number((await pool.query("select count(*)::int as n from audit_events where action = 'USER_PASSWORD_CHANGED'")).rows[0].n)).toBe(1);
  });

  it('L-6 (A2, deterministic): a password changed by another transaction while the switch waits for the row is seen under the lock — 409, that change stays', async () => {
    const prepared = await changePassword(tokens.staff, { currentPassword: startPassword('staff') });
    const otherHash = await hashPassword('p7seven-other-transaction-pass');
    const other = await pool.connect();
    try {
      await other.query('begin');
      await other.query('update users set password_hash = $1 where id = $2', [otherHash, ids.staff]);
      let settled = false;
      const pending = confirmPassword(tokens.staff, { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword })
        .finally(() => { settled = true; });
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(settled, 'the switch must wait for the user row').toBe(false);
      await other.query('commit');
      const answer = await pending;
      expect(answer.status, answer.text).toBe(409);
      expect(answer.body.code).toBe('PASSWORD_CHANGE_TICKET_INVALID');
    } finally {
      await other.query('rollback').catch(() => undefined);
      other.release();
    }
    expect(await storedHash('staff')).toBe(otherHash);
  });

  it('a ticket is bound to its person, its exact shape and its 10 minutes', async () => {
    const prepared = await changePassword(tokens.admin, { currentPassword: startPassword('admin') });
    const ticket: string = prepared.body.confirmToken;
    // Another person's session cannot use it.
    const foreign = await confirmPassword(tokens.staff, { confirmToken: ticket, newPassword: prepared.body.pendingPassword });
    expect(foreign.status).toBe(409);
    // Any edited part (here the expiry pushed later) no longer verifies.
    const parts = ticket.split('.');
    parts[2] = String(Number(parts[2]) + 3_600_000);
    expect((await confirmPassword(tokens.admin, { confirmToken: parts.join('.'), newPassword: prepared.body.pendingPassword })).status).toBe(409);
    expect((await confirmPassword(tokens.admin, { confirmToken: 'v1.not.a.ticket', newPassword: prepared.body.pendingPassword })).status).toBe(409);
    expect((await login('admin', startPassword('admin'))).status).toBe(201);
    const now = new Date('2026-11-28T00:00:00Z');
    const made = issueOwnPasswordTicket({ userId: ids.admin, currentHash: 'scrypt:a:b', newPassword: 'p', now });
    const at = (ms: number) => checkOwnPasswordTicket(made.ticket, { userId: ids.admin, currentHash: 'scrypt:a:b', typedPassword: 'p', now: new Date(now.getTime() + ms) });
    expect(at(10 * 60 * 1000 - 1)).toEqual({ ok: true });
    expect(at(10 * 60 * 1000)).toEqual({ ok: false, reason: 'expired' });
    expect(checkOwnPasswordTicket(made.ticket, { userId: ids.admin, currentHash: 'scrypt:a:c', typedPassword: 'p', now })).toEqual({ ok: false, reason: 'stale' });
    expect(made.ticket).not.toContain('scrypt');
  });

  it('cuts every other session of the person (and the one that asked); other people keep theirs', async () => {
    const second = await newSession('staff');
    const third = await newSession('staff');
    const { confirmed } = await changeOwnPassword(tokens.staff, startPassword('staff'));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.revokedSessionCount).toBe(3);
    for (const token of [tokens.staff, second, third]) expect((await request(token, 'GET', '/api/me')).status).toBe(401);
    expect((await request(sessionCookieOf(confirmed.headers), 'GET', '/api/me')).status).toBe(200);
    for (const role of ['admin', 'viewer', 'auditor'] as const) expect((await request(tokens[role], 'GET', '/api/me')).status, role).toBe(200);
  });

  it('L-5: the count of cut logins (answer and audit) counts only sessions that were still valid; expired ones are revoked but not counted', async () => {
    for (let n = 1; n <= 3; n += 1) {
      const { tokenHash } = issueToken();
      await db.insert(sessions).values({ id: uuidv7(), userId: ids.viewer, tokenHash, expiresAt: new Date(Date.now() - n * 86_400_000) });
    }
    const { confirmed } = await changeOwnPassword(tokens.viewer, startPassword('viewer'));
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.revokedSessionCount).toBe(1);
    const { rows } = await pool.query("select after_state from audit_events where action = 'USER_PASSWORD_CHANGED'");
    expect(rows[0].after_state.revokedSessionCount).toBe(1);
    // Every old row is revoked (the expired ones too); only the fresh session is open.
    expect(Number((await pool.query('select count(*)::int as n from sessions where user_id = $1 and revoked_at is null', [ids.viewer])).rows[0].n)).toBe(1);
  });

  it('a wrong current password (step 1) is 422 CURRENT_PASSWORD_INCORRECT, changes nothing, and is one LOGIN_FAILED row of the login lock', async () => {
    const hash = await storedHash('viewer');
    const refused = await changePassword(tokens.viewer, { currentPassword: 'not-the-password' });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body).toMatchObject({ code: 'CURRENT_PASSWORD_INCORRECT', field: 'currentPassword' });
    expect(refused.body.confirmToken).toBeUndefined();
    expect(await storedHash('viewer')).toBe(hash);
    expect((await request(tokens.viewer, 'GET', '/api/me')).status).toBe(200);
    const { rows } = await pool.query("select entity_type, entity_id, after_state, request_metadata from audit_events where action = 'LOGIN_FAILED'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_type: 'login_guard', entity_id: loginGuardIdentity(usernames.viewer, 'unknown'),
      after_state: { reason: 'invalid_current_password', identityFailureCount: 1 },
      request_metadata: { operation: 'auth:password_change_failed' }
    });
    expect(JSON.stringify(rows)).not.toContain('not-the-password');
  });

  it(`after ${LOGIN_FAILURE_LIMIT} wrong current passwords both steps are locked (429) even with the right values, and so is the login — the same count`, async () => {
    const early = await changePassword(tokens.auditor, { currentPassword: startPassword('auditor') });
    for (let n = 0; n < LOGIN_FAILURE_LIMIT; n += 1) {
      expect((await changePassword(tokens.auditor, { currentPassword: `wrong-${n}` })).status).toBe(422);
    }
    const hash = await storedHash('auditor');
    const locked = await changePassword(tokens.auditor, { currentPassword: startPassword('auditor') });
    expect(locked.status, locked.text).toBe(429);
    expect(locked.body.code).toBe('LOGIN_TEMPORARILY_LOCKED');
    expect(locked.body.retryAfterSeconds).toBeGreaterThan(0);
    const lockedConfirm = await confirmPassword(tokens.auditor, { confirmToken: early.body.confirmToken, newPassword: early.body.pendingPassword });
    expect(lockedConfirm.status).toBe(429);
    expect(await storedHash('auditor')).toBe(hash);
    expect((await login('auditor', startPassword('auditor'))).status).toBe(429);
    // Login failures count for the change as well (one bucket).
    await resetDatabase();
    for (let n = 0; n < LOGIN_FAILURE_LIMIT; n += 1) expect((await login('staff', `wrong-${n}`)).status).toBe(401);
    expect((await changePassword(tokens.staff, { currentPassword: startPassword('staff') })).status).toBe(429);
  });

  it('the audit row holds neither the old nor the new password nor any hash, and there is exactly one (written by step 2 only)', async () => {
    const before = await storedHash('admin');
    const { confirmed, password } = await changeOwnPassword(tokens.admin, startPassword('admin'));
    expect(confirmed.status).toBe(200);
    const after = await storedHash('admin');
    expect(after).not.toBe(before);
    const { rows } = await pool.query("select action, entity_type, entity_id, actor_user_id, project_id, before_state, after_state, request_metadata from audit_events where action = 'USER_PASSWORD_CHANGED'");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      entity_type: 'user_account', entity_id: ids.admin, actor_user_id: ids.admin, project_id: null, before_state: null,
      after_state: { id: ids.admin, passwordChanged: true, revokedSessionCount: 1 }, request_metadata: { operation: 'auth:password_change' }
    });
    const everything = JSON.stringify((await pool.query('select * from audit_events')).rows);
    for (const secret of [startPassword('admin'), password, before, after, 'scrypt:']) expect(everything).not.toContain(secret);
  });

  it('no other person: a target in the body is refused 422 on both steps and both passwords stay; no route takes a user id', async () => {
    const staffHash = await storedHash('staff');
    const adminHash = await storedHash('admin');
    const refused = await changePassword(tokens.admin, { currentPassword: startPassword('admin'), userId: ids.staff });
    expect(refused.status).toBe(422);
    const prepared = await changePassword(tokens.admin, { currentPassword: startPassword('admin') });
    expect((await confirmPassword(tokens.admin, { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword, userId: ids.staff })).status).toBe(422);
    expect(await storedHash('staff')).toBe(staffHash);
    expect(await storedHash('admin')).toBe(adminHash);
    // Another person's current password does not prepare anything either.
    expect((await changePassword(tokens.admin, { currentPassword: startPassword('staff') })).status).toBe(422);
    expect((await request(tokens.admin, 'POST', `/api/me/password/${ids.staff}`, { currentPassword: startPassword('admin') }, null)).status).toBe(404);
  });

  it('request shapes: no session 401, an Idempotency-Key 400 USER_ONE_TIME_KEY_FORBIDDEN (both steps), no / empty values 422 / 409 — none changes the hash', async () => {
    const hash = await storedHash('staff');
    expect((await changePassword(null, { currentPassword: startPassword('staff') })).status).toBe(401);
    expect((await confirmPassword(null, { confirmToken: 'x', newPassword: 'y' })).status).toBe(401);
    const keyed = await request(tokens.staff, 'POST', '/api/me/password', { currentPassword: startPassword('staff') }, `p7seven-${tag()}`);
    expect(keyed.status).toBe(400);
    expect(keyed.body.code).toBe('USER_ONE_TIME_KEY_FORBIDDEN');
    const keyedConfirm = await request(tokens.staff, 'POST', '/api/me/password/confirm', { confirmToken: 'x', newPassword: 'y' }, `p7seven-${tag()}`);
    expect(keyedConfirm.body.code).toBe('USER_ONE_TIME_KEY_FORBIDDEN');
    for (const body of [{}, { currentPassword: '' }, { currentPassword: 12345 }, 'not json']) {
      const refused = await changePassword(tokens.staff, body);
      expect(refused.status, JSON.stringify(body)).toBe(422);
    }
    const prepared = await changePassword(tokens.staff, { currentPassword: startPassword('staff') });
    expect((await confirmPassword(tokens.staff, { confirmToken: prepared.body.confirmToken })).body.code).toBe('NEW_PASSWORD_MISMATCH');
    expect((await confirmPassword(tokens.staff, { newPassword: prepared.body.pendingPassword })).body.code).toBe('PASSWORD_CHANGE_TICKET_INVALID');
    expect((await confirmPassword(tokens.staff, 'not json')).status).toBe(422);
    expect(await storedHash('staff')).toBe(hash);
    expect(Number((await pool.query("select count(*)::int as n from audit_events where action = 'LOGIN_FAILED'")).rows[0].n)).toBe(0);
  });

  it('a stopped person cannot change (their sessions are already cut: 401 on both steps)', async () => {
    const prepared = await changePassword(tokens.viewer, { currentPassword: startPassword('viewer') });
    await pool.query('update users set is_active = false where id = $1', [ids.viewer]);
    expect((await changePassword(tokens.viewer, { currentPassword: startPassword('viewer') })).status).toBe(401);
    expect((await confirmPassword(tokens.viewer, { confirmToken: prepared.body.confirmToken, newPassword: prepared.body.pendingPassword })).status).toBe(401);
  });
});
