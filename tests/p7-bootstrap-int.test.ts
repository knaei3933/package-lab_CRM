import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';
import { requiredMigrations } from '../apps/api/src/schema-preflight.js';
import { hashPassword } from '../apps/api/src/password.js';
import {
  EXIT_REFUSED,
  EXIT_USAGE,
  parseBootstrapAdminArgs,
  runBootstrapAdmin,
  type BootstrapAdminIo
} from '../scripts/bootstrap-admin.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) {
  throw new Error('bootstrap integration tests require kanei_crm_mvp_test');
}
const databaseName = 'kanei_crm_mvp_test';
const { db, pool } = createDatabase(databaseUrl);
let app: ReturnType<typeof createApp>;
let counter = 0;
const loginName = () => `bootstrap-${Date.now().toString(36)}-${++counter}`;

function io(): { sink: BootstrapAdminIo; stdout: string[]; stderr: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    sink: {
      stdoutIsTTY: false,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    },
    stdout,
    stderr
  };
}

async function resetUsers() {
  await db.execute(sql`
    truncate table audit_events, sessions, project_assignments, projects, users cascade
  `);
}

async function insertUser(
  role: 'admin' | 'staff',
  overrides: { id?: string; username?: string; isActive?: boolean; deletedAt?: Date | null } = {},
) {
  const value = {
    id: overrides.id ?? uuidv7(),
    username: overrides.username ?? `${role}-${Date.now().toString(36)}-${++counter}`,
    passwordHash: await hashPassword(`unused-${++counter}`),
    displayName: role === 'admin' ? '既存代表' : '既存担当',
    role,
    isActive: overrides.isActive ?? true,
    createdAt: new Date(),
    updatedAt: new Date(),
    deletedAt: overrides.deletedAt ?? null
  };
  await db.insert(users).values(value);
  return value;
}

async function adminRows() {
  return pool.query('select id, username, role, is_active, deleted_at, display_language from users where role = \'admin\' order by created_at, id');
}

async function auditRows(entityId?: string) {
  const answer = entityId
    ? await pool.query('select actor_user_id, action, before_state, after_state, request_metadata from audit_events where entity_id = $1', [entityId])
    : await pool.query('select actor_user_id, action, before_state, after_state, request_metadata from audit_events');
  return answer.rows as Array<{
    actor_user_id: string | null;
    action: string;
    before_state: unknown;
    after_state: Record<string, unknown>;
    request_metadata: Record<string, unknown>;
  }>;
}

async function login(username: string, password: string) {
  const response = await app.request('/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username, password })
  });
  const body = await response.json();
  return { status: response.status, body, setCookie: response.headers.get('set-cookie') };
}

beforeAll(async () => {
  app = createApp({ db });
  const ledger = await pool.query('select count(*)::int as count from drizzle.__drizzle_migrations');
  expect(ledger.rows[0]).toMatchObject({ count: requiredMigrations().length });
});

afterEach(async () => {
  await resetUsers();
});

afterAll(async () => {
  await pool.end();
});

describe('bootstrap admin argument safety', () => {
  it('requires an explicit DATABASE_URL and does not fall back to the demo target', () => {
    const parsed = parseBootstrapAdminArgs(
      ['--confirm-database', 'prod', '--login-name', 'ceo', '--display-name', '代表'],
      {}
    );
    expect(parsed).toEqual({ ok: false, message: 'DATABASE_URL が指定されていません。既定のあて先には決して接しません' });
  });

  it('rejects unknown arguments and missing confirmation or shared input definitions', () => {
    const env = { DATABASE_URL: 'postgresql://user:secret@127.0.0.1:5434/kanei_crm_mvp_test' };
    expect(parseBootstrapAdminArgs(['--unexpected'], env).ok).toBe(false);
    expect(parseBootstrapAdminArgs(['--login-name', 'ceo', '--display-name', '代表'], env).ok).toBe(false);
    expect(parseBootstrapAdminArgs(
      ['--confirm-database', 'prod', '--display-name', '代表'],
      env
    ).ok).toBe(false);
    expect(parseBootstrapAdminArgs(
      ['--confirm-database', 'prod', '--login-name', 'x', '--display-name', '代表'],
      env
    ).ok).toBe(false);
    expect(parseBootstrapAdminArgs(
      ['--confirm-database', 'prod', '--login-name', 'ceo'],
      env
    ).ok).toBe(false);
  });

  it('refuses when the confirmed database differs before opening the database', async () => {
    const outcome = await runBootstrapAdmin({
      databaseUrl: 'postgresql://user:secret@127.0.0.1:5434/not-this-database',
      confirmDatabase: databaseName,
      username: 'ceo',
      displayName: '代表',
      allowStdoutRedirect: true
    }, io().sink);
    expect(outcome).toEqual({ kind: 'refused', message: 'DATABASE_URL の DB 名が --confirm-database と一致しません' });
  });
});

describe('bootstrap admin real database behavior', () => {
  it('refuses redirected stdout unless the operator explicitly allows it', async () => {
    await resetUsers();
    const captured = io();
    const outcome = await runBootstrapAdmin({
      databaseUrl,
      confirmDatabase: databaseName,
      username: loginName(),
      displayName: '端末外代表',
      allowStdoutRedirect: false
    }, captured.sink);
    expect(outcome).toEqual({
      kind: 'refused',
      message: '標準出力が端末ではありません。はじめのパスワードを保存する場合は --allow-stdout-redirect を明示してください'
    });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
  });

  it('creates the first admin in a staff-only database, audits it without credentials, and allows login', async () => {
    await resetUsers();
    const staff = await insertUser('staff');
    const captured = io();
    const username = loginName();
    const outcome = await runBootstrapAdmin({
      databaseUrl,
      confirmDatabase: databaseName,
      username,
      displayName: '初期代表',
      allowStdoutRedirect: true
    }, captured.sink);
    expect(outcome.kind, JSON.stringify(captured.stderr)).toBe('created');
    if (outcome.kind !== 'created') return;

    expect(outcome.password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(captured.stdout).toEqual([outcome.password]);
    expect(captured.stderr.join('\n')).not.toContain(outcome.password);
    expect(captured.stderr.join('\n')).toContain(`database=${databaseName}`);
    expect(captured.stderr.join('\n')).toContain('password=***');

    const admins = await adminRows();
    expect(admins.rows).toHaveLength(1);
    const admin = admins.rows[0] as Record<string, unknown>;
    expect(admin).toMatchObject({
      username,
      role: 'admin',
      is_active: true,
      deleted_at: null,
      display_language: null
    });

    const events = await auditRows(String(admin.id));
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      actor_user_id: null,
      action: 'ADMIN_BOOTSTRAPPED',
      before_state: null,
      request_metadata: { operation: 'bootstrap-admin' }
    });
    const serialized = JSON.stringify(events[0]);
    expect(serialized).not.toContain(outcome.password);
    const storedHash = await pool.query('select password_hash from users where id = $1', [admin.id]);
    expect(storedHash.rows[0]).toHaveProperty('password_hash');
    expect(serialized).not.toContain((storedHash.rows[0] as { password_hash: string }).password_hash);
    expect(staff.id).not.toBe(admin.id);

    const loginAnswer = await login(username, outcome.password);
    expect(loginAnswer.status).toBe(201);
    expect(loginAnswer.body).toMatchObject({ id: admin.id, role: 'admin', displayName: '初期代表' });
    expect(loginAnswer.setCookie).toContain(`${SESSION_COOKIE}=`);
  });

  it('refuses when any admin row exists, including suspended and soft-deleted admins', async () => {
    const cases = [
      { isActive: true, deletedAt: null as Date | null },
      { isActive: false, deletedAt: null as Date | null },
      { isActive: true, deletedAt: new Date() }
    ];
    for (const state of cases) {
      await resetUsers();
      await insertUser('admin', state);
      const before = await adminRows();
      const captured = io();
      const outcome = await runBootstrapAdmin({
        databaseUrl,
        confirmDatabase: databaseName,
        username: loginName(),
        displayName: '二重代表',
        allowStdoutRedirect: true
      }, captured.sink);
      expect(outcome).toEqual({ kind: 'refused', message: '代表アカウントが既にあるため何も書きません' });
      expect(captured.stdout).toEqual([]);
      const after = await adminRows();
      expect(after.rows).toHaveLength(1);
      expect(after.rows[0]).toEqual(before.rows[0]);
      expect(await auditRows()).toHaveLength(0);
    }
  });

  it('refuses a login name already used by staff without writing', async () => {
    const staff = await insertUser('staff');
    const captured = io();
    const outcome = await runBootstrapAdmin({
      databaseUrl,
      confirmDatabase: databaseName,
      username: staff.username.toUpperCase(),
      displayName: '重複代表',
      allowStdoutRedirect: true
    }, captured.sink);
    expect(outcome).toEqual({ kind: 'refused', message: 'このログイン名は既に使われています' });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('serializes simultaneous bootstraps so exactly one admin lands', async () => {
    const makeRun = (username: string) => runBootstrapAdmin({
      databaseUrl,
      confirmDatabase: databaseName,
      username,
      displayName: '並行代表',
      allowStdoutRedirect: true
    }, io().sink);
    const results = await Promise.all([
      makeRun(loginName()),
      makeRun(loginName()),
      makeRun(loginName())
    ]);
    const created = results.filter((result) => result.kind === 'created');
    const refused = results.filter((result) => result.kind === 'refused');
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(2);
    expect(new Set(refused.map((result) => result.message))).toEqual(
      new Set(['代表アカウントが既にあるため何も書きません'])
    );
    expect((await adminRows()).rows).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
  });
});
