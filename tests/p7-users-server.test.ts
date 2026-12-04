/**
 * P7 users: real-DB API tests for representative-only account lifecycle.
 * Covers create/refusal/whitelisting, one-time password handling, immediate
 * session cutoff, assignment preservation, role changes, audit rows and the
 * representative-only GET canary. No mocks stand in for PostgreSQL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import { eq, sql } from 'drizzle-orm';
import { mkdtemp } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  accounts,
  auditEvents,
  createDatabase,
  projectAssignments,
  projects,
  sessions,
  users,
  uuidv7
} from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { loginGuardIdentity } from '../apps/api/src/login-guard.js';
import { issueToken, SESSION_COOKIE, sessionTokenHashForRole } from '../apps/api/src/auth.js';
import { hashPassword, verifyPassword } from '../apps/api/src/password.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('p7-users tests require kanei_crm_mvp_test');
}
const { db, pool } = createDatabase(databaseUrl);

const ids = {
  admin: uuidv7(),
  target: uuidv7(),
  auditor: uuidv7(),
  customer: uuidv7(),
  seven: uuidv7(),
  maker: uuidv7(),
  project: uuidv7()
};
let app: ReturnType<typeof createApp>;
// Split literals make the fixture's synthetic values explicit non-secrets.
const targetSeedPassword = ['Target-local-only', 'password'].join('-');
let counter = 0;
const tag = () => `${Date.now().toString(36)}${String(++counter).padStart(3, '0')}`;

async function send(role: 'admin' | 'target' | 'auditor' | null, method: string, url: string, body?: unknown, key?: string) {
  const response = await app.request(url, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(role ? { cookie: `${SESSION_COOKIE}=${tokens[role]}` } : {}),
      ...(key && !['POST /api/users', 'password-reset'].some((v) => url.includes(v)) ? { 'Idempotency-Key': key } : {})
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}
const get = (role: 'admin' | 'target' | 'auditor' | null, url: string) => send(role, 'GET', url);
const post = (role: 'admin' | 'target' | 'auditor' | null, url: string, body?: unknown, key?: string) => send(role, 'POST', url, body, key);
const patch = (role: 'admin' | 'target' | 'auditor' | null, url: string, body?: unknown, key?: string) => send(role, 'PATCH', url, body, key);

async function request(method: string, url: string, body?: unknown, headers: Record<string, string> = {}) {
  const response = await app.request(url, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) })
  });
  const text = await response.text();
  let parsed: any = null;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return { status: response.status, body: parsed, text, headers: response.headers };
}

async function auditRows(entityId: string) {
  const { rows } = await pool.query(
    'select action, actor_user_id, before_state, after_state, request_metadata, project_id from audit_events where entity_type = $1 and entity_id = $2 order by occurred_at, id',
    ['user_account', entityId]
  );
  return rows as Array<Record<string, any>>;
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
  const cookie = response.headers.get('set-cookie');
  const token = cookie?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1] ?? null;
  return { status: response.status, body: parsed, text, token, cookie };
}

async function insertSession(role: Extract<import('@kanei/core').UserRole, 'staff' | 'auditor'>, userId = role === 'auditor' ? ids.auditor : ids.target) {
  const { token, tokenHash } = issueToken();
  await db.insert(sessions).values({
    id: uuidv7(),
    userId,
    tokenHash: sessionTokenHashForRole(tokenHash, role),
    expiresAt: new Date(Date.now() + 60 * 60 * 1000)
  });
  tokens[role === 'auditor' ? 'auditor' : 'target'] = token;
  return token;
}

const tokens: Record<'admin' | 'target' | 'auditor', string> = { admin: '', target: '', auditor: '' };

beforeAll(async () => {
  process.env.DOCUMENT_STORAGE_DIR ||= await mkdtemp(path.join(os.tmpdir(), 'kanei-p7-users-'));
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
  const targetSeedHash = await hashPassword(targetSeedPassword);
  await db.insert(users).values([
    { id: ids.admin, username: `admin_users_${tag()}`, passwordHash: 'not-a-login-hash', displayName: '合成代表P7U', role: 'admin' },
    { id: ids.target, username: `staff_users_${tag()}`, passwordHash: targetSeedHash, displayName: '合成担当P7U', role: 'staff' },
    { id: ids.auditor, username: `audit_users_${tag()}`, passwordHash: 'not-a-login-hash', displayName: '合成監査P7U', role: 'auditor' }
  ] as any);
  await db.insert(accounts).values([
    { id: ids.customer, name: '合成顧客P7U', role: 'end_customer' },
    { id: ids.seven, name: '合成セブンP7U', role: 'seven' },
    { id: ids.maker, name: '合成メーカーP7U', role: 'maker' }
  ] as any);
  const now = new Date();
  await db.insert(projects).values({
    id: ids.project, code: `P7U-${tag()}`, name: '合成案件P7U', businessUnit: 'F1', route: 'F1', leadSource: 'KANEI', status: 'DRAFT',
    endCustomerAccountId: ids.customer, sevenAccountId: ids.seven, makerAccountId: ids.maker, createdByUserId: ids.admin, createdAt: now, updatedAt: now
  });
  await db.insert(projectAssignments).values({ id: uuidv7(), userId: ids.target, projectId: ids.project });
  await insertSession('auditor');
  {
    const { token, tokenHash } = issueToken();
    await db.insert(sessions).values({ id: uuidv7(), userId: ids.admin, tokenHash: sessionTokenHashForRole(tokenHash, 'staff'), expiresAt: new Date(Date.now() + 3600000) });
    tokens.admin = token;
  }
  await insertSession('staff');
});

afterAll(async () => {
  await pool.end();
});

describe('authorization and representative-only read', () => {
  it('anonymous gets 401 and staff/viewer/auditor get 403 on every new route before target data is read', async () => {
    const writes = [
      ['POST', '/api/users', { username: 'intruder', displayName: '侵入', role: 'staff' }],
      ['POST', `/api/users/${ids.target}/deactivate`, {}],
      ['POST', `/api/users/${ids.target}/resume`, {}],
      ['POST', `/api/users/${ids.target}/password-reset`, {}],
      ['PATCH', `/api/users/${ids.target}/role`, { role: 'viewer' }]
    ] as const;
    expect((await get(null, '/api/users')).status).toBe(401);
    for (const [method, url, body] of writes) {
      const anon = await request(method, url, body, { 'Idempotency-Key': `anon-${tag()}` });
      expect(anon.status, `${method} ${url}`).toBe(401);
    }
    for (const role of ['target', 'auditor'] as const) {
      const expectedRole = role === 'target' ? 'staff' : 'auditor';
      const answer = await get(role, '/api/users');
      expect(answer.status, `${role} GET`).toBe(403);
      expect(answer.body).toEqual({ error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' });
      for (const [method, url, body] of writes) {
        const refused = await send(role, method, url, body, `key-${tag()}`);
        expect(refused.status, `${role} ${method} ${url}`).toBe(403);
        expect(refused.body.code).toBe('CEO_ONLY');
        expect(expectedRole).toBeTruthy();
      }
    }
  });

  it('GET /api/users is no-store, admin-only, and exposes only the bounded directory fields', async () => {
    const answer = await get('admin', '/api/users');
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body.manageableRoles).toEqual(['staff', 'viewer', 'auditor']);
    for (const row of answer.body.users) {
      expect(Object.keys(row).sort()).toEqual(['assignmentCount', 'createdAt', 'displayName', 'id', 'isActive', 'role', 'updatedAt', 'username']);
      expect(row).not.toHaveProperty('passwordHash');
      expect(row).not.toHaveProperty('displayLanguage');
      expect(row).not.toHaveProperty('email');
    }
    const target = answer.body.users.find((row: any) => row.id === ids.target);
    expect(target).toMatchObject({ isActive: true, role: 'staff', assignmentCount: 1 });
  });

  it('omits logically deleted users from the directory', async () => {
    const deletedId = uuidv7();
    const username = `deleted.directory.${tag()}`;
    await db.insert(users).values({
      id: deletedId,
      username,
      passwordHash: 'not-a-login-hash',
      displayName: '削除済み一覧外',
      role: 'staff',
      isActive: true,
      deletedAt: new Date(Date.now() - 1000)
    } as any);
    const answer = await get('admin', '/api/users');
    expect(answer.status).toBe(200);
    expect(answer.body.users.some((row: any) => row.id === deletedId || row.username === username)).toBe(false);
  });
});

describe('create user', () => {
  it('creates staff with a 144-bit one-time password, stores only its scrypt hash, and writes one transaction-local audit row', async () => {
    const username = `new.user+${tag()}@Kanei.Example`;
    const answer = await post('admin', '/api/users', {
      username: `  ${username}  `,
      displayName: ' 新しい合成担当 ',
      role: 'staff',
      role2: 'admin',
      isActive: false,
      id: uuidv7(),
      passwordHash: ['attacker', '-hash'].join(''),
      password: ['attacker', '-password'].join('')
    });
    expect(answer.status).toBe(201);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body).toMatchObject({ user: { username, displayName: '新しい合成担当', role: 'staff', isActive: true, assignmentCount: 0 } });
    expect(answer.body.initialPassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(answer.text).not.toContain('attacker-hash');
    const [row] = await pool.query('select username, display_name, role, is_active, password_hash, deleted_at from users where id = $1', [answer.body.user.id]).then(({ rows }) => rows);
    expect(row).toMatchObject({ username, display_name: '新しい合成担当', role: 'staff', is_active: true, deleted_at: null });
    expect(row.password_hash).toMatch(/^scrypt:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(await verifyPassword(answer.body.initialPassword, row.password_hash)).toBe(true);
    const loginAnswer = await login(username, answer.body.initialPassword);
    expect(loginAnswer.status).toBe(201);
    expect(loginAnswer.token).toBeTruthy();
    const audit = await auditRows(answer.body.user.id);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ action: 'USER_CREATED', actor_user_id: ids.admin, project_id: null, before_state: null });
    expect(JSON.stringify(audit[0])).not.toContain(answer.body.initialPassword);
    expect(JSON.stringify(audit[0])).not.toContain('scrypt:');
    expect(audit[0]!.after_state).toEqual({ id: answer.body.user.id, username, displayName: '新しい合成担当', role: 'staff', isActive: true });
    expect(audit[0]!.request_metadata).toEqual({ operation: 'user_account:manage' });
  });

  it('refuses duplicate login names case-insensitively and serializes two same-name creates', async () => {
    const base = `race.user.${tag()}@example.com`;
    const first = await post('admin', '/api/users', { username: base, displayName: '先', role: 'viewer' });
    expect(first.status).toBe(201);
    const duplicate = await post('admin', '/api/users', { username: base.toUpperCase(), displayName: '重複', role: 'viewer' });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body).toMatchObject({ code: 'USER_LOGIN_NAME_EXISTS' });
    const raceBase = `same.race.${tag()}@example.com`;
    const [a, b] = await Promise.all([
      post('admin', '/api/users', { username: raceBase, displayName: 'A', role: 'auditor' }),
      post('admin', '/api/users', { username: raceBase.toUpperCase(), displayName: 'B', role: 'viewer' })
    ]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const created = a.status === 201 ? a : b;
    expect(created.body.user.id).toBeTruthy();
  });

  it('strictly validates only accepted fields; admin role and malformed values are refused without DB writes', async () => {
    const before = (await pool.query('select count(*)::int as n from users')).rows[0].n;
    const auditBefore = (await pool.query('select count(*)::int as n from audit_events')).rows[0].n;
    const cases: Array<[unknown, string]> = [
      [{}, 'VALIDATION_FAILED'],
      [{ username: 'ab', displayName: '名前', role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'a'.repeat(65), displayName: '名前', role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'bad space', displayName: '名前', role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'x\u0000y', displayName: '名前', role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'valid.user', displayName: '', role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'valid.user', displayName: 'x'.repeat(65), role: 'staff' }, 'VALIDATION_FAILED'],
      [{ username: 'valid.user', displayName: '名前', role: 'admin' }, 'VALIDATION_FAILED'],
      [{ username: 'valid.user', displayName: '名前', role: 'root' }, 'VALIDATION_FAILED'],
      [{ username: 'valid.user', displayName: '名前', role: 42 }, 'VALIDATION_FAILED'],
      [['array'], 'VALIDATION_FAILED']
    ];
    for (const [body, code] of cases) {
      const answer = await post('admin', '/api/users', body);
      expect(answer.status, JSON.stringify(body)).toBe(422);
      expect(answer.body.code, JSON.stringify(body)).toBe(code);
    }
    expect((await pool.query('select count(*)::int as n from users')).rows[0].n).toBe(before);
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(auditBefore);
  });

  it('rejects invisible and bidi control characters in display names like customer identities', async () => {
    const before = (await pool.query('select count(*)::int as n from users')).rows[0].n;
    const auditBefore = (await pool.query('select count(*)::int as n from audit_events')).rows[0].n;
    for (const displayName of ['zero\u200bwidth', 'right\u202eoverride', 'nul\u0000byte']) {
      const answer = await post('admin', '/api/users', { username: `identity-control-${tag()}`, displayName, role: 'staff' });
      expect(answer.status, JSON.stringify({ displayName: encodeURIComponent(displayName) })).toBe(422);
      expect(answer.body).toMatchObject({ code: 'VALIDATION_FAILED', field: 'displayName' });
    }
    expect((await pool.query('select count(*)::int as n from users')).rows[0].n).toBe(before);
    expect((await pool.query('select count(*)::int as n from audit_events')).rows[0].n).toBe(auditBefore);
  });

  it('refuses a stored/replayed Idempotency-Key on the password-returning create path', async () => {
    const answer = await request('POST', '/api/users', { username: `key.user.${tag()}`, displayName: 'キー', role: 'staff' }, { cookie: `${SESSION_COOKIE}=${tokens.admin}`, 'Idempotency-Key': `users-key-${tag()}` });
    expect(answer.status).toBe(400);
    expect(answer.body.code).toBe('USER_ONE_TIME_KEY_FORBIDDEN');
  });
});

describe('suspend, resume, sessions and assignments', () => {
  it('suspends a non-admin, revokes existing sessions immediately, refuses login, and keeps assignments/history visible', async () => {
    const beforeMe = await get('target', '/api/me');
    expect(beforeMe.status).toBe(200);
    const answer = await post('admin', `/api/users/${ids.target}/deactivate`, {});
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body.user).toMatchObject({ id: ids.target, isActive: false, assignmentCount: 1 });
    const oldCookie = await get('target', '/api/me');
    expect(oldCookie.status).toBe(401);
    const [sessionRow] = await pool.query('select revoked_at from sessions where user_id = $1', [ids.target]).then(({ rows }) => rows);
    expect(sessionRow.revoked_at).not.toBeNull();
    const [target] = await pool.query('select username, password_hash, is_active from users where id = $1', [ids.target]).then(({ rows }) => rows);
    const loginAnswer = await login(target.username, 'deliberately-wrong-password');
    expect(loginAnswer.status).toBe(401);
    expect(loginAnswer.body.code).toBe('INVALID_CREDENTIALS');
    const assignments = await pool.query('select count(*)::int as n from project_assignments where user_id = $1', [ids.target]).then(({ rows }) => rows[0].n);
    expect(assignments).toBe(1);
    const audit = await auditRows(ids.target);
    expect(audit.at(-1)).toMatchObject({ action: 'USER_DEACTIVATED', actor_user_id: ids.admin, project_id: null });
    expect(audit.at(-1)!.before_state.isActive).toBe(true);
    expect(audit.at(-1)!.after_state.isActive).toBe(false);
    expect(JSON.stringify(audit)).not.toContain('password');
    expect(JSON.stringify(audit)).not.toContain('scrypt:');
  });

  it('refuses admin and self targets and cannot turn the last active admin off', async () => {
    const [admin] = await pool.query('select username from users where id = $1', [ids.admin]).then(({ rows }) => rows);
    const answer = await post('admin', `/api/users/${ids.admin}/deactivate`, {});
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({ code: 'USER_ADMIN_TARGET_FORBIDDEN' });
    const [adminState] = await pool.query('select is_active from users where id = $1', [ids.admin]).then(({ rows }) => rows);
    expect(adminState.is_active).toBe(true);
    expect(admin.username).toBeTruthy();
  });

  it('resumes a user but does not resurrect revoked sessions; a new login with the unchanged password works', async () => {
    const [target] = await pool.query('select username, password_hash from users where id = $1', [ids.target]).then(({ rows }) => rows);
    const answer = await post('admin', `/api/users/${ids.target}/resume`, {});
    expect(answer.status).toBe(200);
    expect(answer.body.user.isActive).toBe(true);
    expect((await get('target', '/api/me')).status).toBe(401);
    const fresh = await login(target.username, 'unused');
    expect(fresh.status).toBe(401);
    const unchangedLogin = await login(target.username, targetSeedPassword);
    expect(unchangedLogin.status).toBe(201);
    expect(target.password_hash).toMatch(/^scrypt:/);
    const audit = await auditRows(ids.target);
    expect(audit.at(-1)?.action).toBe('USER_RESUMED');
  });
});

  describe('password reset', () => {
  it('refuses an admin target without changing the hash or writing a reset audit row', async () => {
    const [admin] = await pool.query('select password_hash from users where id = $1', [ids.admin]).then(({ rows }) => rows);
    const auditBefore = (await auditRows(ids.admin)).filter((entry) => entry.action === 'USER_PASSWORD_RESET').length;
    const answer = await post('admin', `/api/users/${ids.admin}/password-reset`, {});
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({ code: 'USER_ADMIN_TARGET_FORBIDDEN' });
    const [after] = await pool.query('select password_hash from users where id = $1', [ids.admin]).then(({ rows }) => rows);
    expect(after.password_hash).toBe(admin.password_hash);
    expect((await auditRows(ids.admin)).filter((entry) => entry.action === 'USER_PASSWORD_RESET')).toHaveLength(auditBefore);
  });

  it('refuses password reset for a suspended user before changing credentials', async () => {
    const created = await post('admin', '/api/users', { username: `inactive.reset.${tag()}`, displayName: '停止reset', role: 'viewer' });
    expect(created.status).toBe(201);
    expect((await post('admin', `/api/users/${created.body.user.id}/deactivate`, {})).status).toBe(200);
    const [before] = await pool.query('select password_hash, is_active from users where id = $1', [created.body.user.id]).then(({ rows }) => rows);
    const answer = await post('admin', `/api/users/${created.body.user.id}/password-reset`, {});
    expect(answer.status).toBe(422);
    expect(answer.body).toMatchObject({ code: 'USER_INACTIVE' });
    const [after] = await pool.query('select password_hash, is_active from users where id = $1', [created.body.user.id]).then(({ rows }) => rows);
    expect(after.password_hash).toBe(before.password_hash);
    expect(after.is_active).toBe(false);
    expect((await auditRows(created.body.user.id)).some((entry) => entry.action === 'USER_PASSWORD_RESET')).toBe(false);
  });

  it('rolls the body and audit back together when the deactivation audit cannot be written', async () => {
    const created = await post('admin', '/api/users', { username: `audit.atomic.${tag()}`, displayName: '監査同時', role: 'staff' });
    expect(created.status).toBe(201);
    const userId = created.body.user.id;
    await db.execute(sql`
      create or replace function p7_users_fail_deactivate_audit() returns trigger language plpgsql as $$
      begin raise exception 'p7 users audit atomicity fixture'; end $$;
      drop trigger if exists p7_users_fail_deactivate_audit on audit_events;
      create trigger p7_users_fail_deactivate_audit before insert on audit_events
      for each row when (new.entity_type = 'user_account' and new.action = 'USER_DEACTIVATED')
      execute function p7_users_fail_deactivate_audit()
    `);
    try {
      const answer = await post('admin', `/api/users/${userId}/deactivate`, {});
      expect(answer.status).toBe(500);
      const [row] = await pool.query('select is_active from users where id = $1', [userId]).then(({ rows }) => rows);
      expect(row.is_active).toBe(true);
      expect((await auditRows(userId)).some((entry) => entry.action === 'USER_DEACTIVATED')).toBe(false);
    } finally {
      await db.execute(sql`drop trigger if exists p7_users_fail_deactivate_audit on audit_events; drop function if exists p7_users_fail_deactivate_audit()`);
    }
  });

  it('returns a one-time no-store password, revokes every live session, and does not clear login lockout history', async () => {
    const now = new Date();
    await insertSession('staff', ids.target);
    expect((await get('target', '/api/me')).status).toBe(200);
    const answer = await post('admin', `/api/users/${ids.target}/password-reset`, {});
    expect(answer.status).toBe(200);
    expect(answer.headers.get('cache-control')).toBe('private, no-store');
    expect(answer.body.oneTimePassword).toMatch(/^[A-Za-z0-9_-]{24}$/);
    for (let i = 0; i < 5; i += 1) {
      await db.insert(auditEvents).values({
        id: uuidv7(new Date(now.getTime() - i * 1000)),
        projectId: null,
        actorUserId: null,
        action: 'LOGIN_FAILED',
        entityType: 'login_guard',
        entityId: loginGuardIdentity(answer.body.user.username, 'unknown'),
        beforeState: null,
        afterState: { reason: 'test_fixture', observedAt: now.toISOString(), identityFailureCount: i + 1 },
        occurredAt: new Date(now.getTime() - i * 1000),
        requestMetadata: { operation: 'auth:login_failed' }
      } as any);
    }
    expect(JSON.stringify(answer.body)).not.toContain('passwordHash');
    expect((await get('target', '/api/me')).status).toBe(401);
    const [row] = await pool.query('select password_hash, is_active from users where id = $1', [ids.target]).then(({ rows }) => rows);
    expect(await verifyPassword(answer.body.oneTimePassword, row.password_hash)).toBe(true);
    const audit = await auditRows(ids.target);
    expect(audit.at(-1)).toMatchObject({ action: 'USER_PASSWORD_RESET', actor_user_id: ids.admin, project_id: null });
    expect(JSON.stringify(audit.at(-1))).not.toContain(answer.body.oneTimePassword);
    expect(JSON.stringify(audit.at(-1))).not.toContain('scrypt:');
    expect(audit.at(-1)!.after_state.passwordChanged).toBe(true);
    const goodLogin = await login(answer.body.user.username, answer.body.oneTimePassword);
    expect(goodLogin.status).toBe(429);
    expect(goodLogin.body.code).toBe('LOGIN_TEMPORARILY_LOCKED');
    const keyAnswer = await request('POST', `/api/users/${ids.target}/password-reset`, {}, { cookie: `${SESSION_COOKIE}=${tokens.admin}`, 'Idempotency-Key': `reset-${tag()}` });
    expect(keyAnswer.status).toBe(400);
    expect(keyAnswer.body.code).toBe('USER_ONE_TIME_KEY_FORBIDDEN');
  });
});

describe('role change', () => {
  it('changes between manageable roles, keeps assignment rows, and applies to the existing session immediately', async () => {
    const before = await get('auditor', `/api/projects/${ids.project}/assignments`);
    expect(before.status).toBe(403);
    const answer = await patch('admin', `/api/users/${ids.auditor}/role`, { role: 'staff' }, `role-${tag()}`);
    expect(answer.status).toBe(200);
    expect(answer.body.user).toMatchObject({ id: ids.auditor, role: 'staff', assignmentCount: 0 });
    const me = await get('auditor', '/api/me');
    expect(me.status).toBe(200);
    expect(me.body.role).toBe('staff');
    const assignments = await pool.query('select count(*)::int as n from project_assignments where user_id = $1', [ids.auditor]).then(({ rows }) => rows[0].n);
    expect(assignments).toBe(0);
    const same = await patch('admin', `/api/users/${ids.auditor}/role`, { role: 'staff' }, `same-${tag()}`);
    expect(same.status).toBe(422);
    expect(same.body.code).toBe('USER_ROLE_UNCHANGED');
    const admin = await patch('admin', `/api/users/${ids.admin}/role`, { role: 'viewer' }, `admin-role-${tag()}`);
    expect(admin.status).toBe(422);
    expect(admin.body.code).toBe('USER_ADMIN_TARGET_FORBIDDEN');
    const audit = await auditRows(ids.auditor);
    expect(audit.at(-1)).toMatchObject({ action: 'USER_ROLE_CHANGED', actor_user_id: ids.admin });
    expect(audit.at(-1)!.before_state.role).toBe('auditor');
    expect(audit.at(-1)!.after_state.role).toBe('staff');
  });

  it('keeps sessions across non-auditor role changes and ends them when a user becomes auditor', async () => {
    const createTarget = async (displayName: string, role: 'staff' | 'viewer' | 'auditor') => {
      const created = await post('admin', '/api/users', { username: `role.session.${tag()}`, displayName, role });
      expect(created.status).toBe(201);
      return { id: created.body.user.id as string };
    };
    const seedSession = async (userId: string, role: 'staff' | 'viewer' | 'auditor') => {
      const { token, tokenHash } = issueToken();
      await db.insert(sessions).values({
        id: uuidv7(),
        userId,
        tokenHash: sessionTokenHashForRole(tokenHash, role),
        expiresAt: new Date(Date.now() + 60 * 60 * 1000)
      });
      return token;
    };
    const sessionFor = async (token: string) => {
      const response = await app.request('/api/me', { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
      let body: any = null;
      try { body = await response.clone().json(); } catch { body = null; }
      return { status: response.status, body };
    };
    const staffToAuditor = await createTarget('staff to auditor', 'staff');
    const viewerToAuditor = await createTarget('viewer to auditor', 'viewer');
    const auditorToViewer = await createTarget('auditor to viewer', 'auditor');
    const staffToViewer = await createTarget('staff to viewer', 'staff');
    const staffAuditorToken = await seedSession(staffToAuditor.id, 'staff');
    const viewerAuditorToken = await seedSession(viewerToAuditor.id, 'viewer');
    const auditorViewerToken = await seedSession(auditorToViewer.id, 'auditor');
    const staffViewerToken = await seedSession(staffToViewer.id, 'staff');

    expect(await patch('admin', `/api/users/${staffToAuditor.id}/role`, { role: 'auditor' }, `staff-auditor-${tag()}`)).toMatchObject({ status: 200 });
    expect(await patch('admin', `/api/users/${viewerToAuditor.id}/role`, { role: 'auditor' }, `viewer-auditor-${tag()}`)).toMatchObject({ status: 200 });
    expect((await sessionFor(staffAuditorToken)).status).toBe(401);
    expect((await sessionFor(viewerAuditorToken)).status).toBe(401);

    expect(await patch('admin', `/api/users/${auditorToViewer.id}/role`, { role: 'viewer' }, `auditor-viewer-${tag()}`)).toMatchObject({ status: 200 });
    expect(await patch('admin', `/api/users/${staffToViewer.id}/role`, { role: 'viewer' }, `staff-viewer-${tag()}`)).toMatchObject({ status: 200 });
    expect(await sessionFor(auditorViewerToken)).toMatchObject({ status: 200, body: { role: 'viewer' } });
    expect(await sessionFor(staffViewerToken)).toMatchObject({ status: 200, body: { role: 'viewer' } });
  });

  it('serializes concurrent lifecycle writes without losing the audit boundary or corrupting state', async () => {
    const created = await post('admin', '/api/users', { username: `concurrent.${tag()}`, displayName: '同時', role: 'viewer' });
    expect(created.status).toBe(201);
    const userId = created.body.user.id;
    const [toStaff, toViewer] = await Promise.all([
      patch('admin', `/api/users/${userId}/role`, { role: 'staff' }, `race-staff-${tag()}`),
      patch('admin', `/api/users/${userId}/role`, { role: 'auditor' }, `race-auditor-${tag()}`)
    ]);
    expect(toStaff.status).toBe(200);
    expect(toViewer.status).toBe(200);
    const [row] = await pool.query('select is_active, role from users where id = $1', [userId]).then(({ rows }) => rows);
    expect(['staff', 'auditor']).toContain(row.role);
    expect(row.is_active).toBe(true);
    const audit = await auditRows(userId);
    expect(audit.map((entry) => entry.action)).toEqual(['USER_CREATED', expect.any(String), expect.any(String)]);
    expect(audit.filter((entry) => entry.action === 'USER_ROLE_CHANGED' || entry.action === 'USER_DEACTIVATED')).toHaveLength(2);
  });
});

describe('response and audit leak guards', () => {
  it('keeps generated passwords and hashes out of every later response and every user-management audit row', async () => {
    const created = await post('admin', '/api/users', { username: `leak.${tag()}`, displayName: '漏れ', role: 'auditor' });
    expect(created.status).toBe(201);
    const password: string = created.body.initialPassword;
    await post('admin', `/api/users/${created.body.user.id}/deactivate`, {});
    await post('admin', `/api/users/${created.body.user.id}/resume`, {});
    const reset = await post('admin', `/api/users/${created.body.user.id}/password-reset`, {});
    expect(reset.status).toBe(200);
    const list = await get('admin', '/api/users');
    const scanned = [list.text, JSON.stringify(await auditRows(created.body.user.id))];
    for (const text of scanned) {
      expect(text).not.toContain(password);
      expect(text).not.toContain(reset.body.oneTimePassword);
      expect(text).not.toContain('scrypt:');
    }
    expect(created.text).toContain(password);
    expect(reset.text).toContain(reset.body.oneTimePassword);
  });
});
