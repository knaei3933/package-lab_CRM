import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase as createDatabaseClient, users, uuidv7, type DatabaseConnection } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';
import { requiredMigrations } from '../apps/api/src/schema-preflight.js';
import { hashPassword } from '../apps/api/src/password.js';
import {
  parseBootstrapAdminArgs,
  runBootstrapAdmin,
  type BootstrapAdminDependencies,
  type BootstrapAdminHooks,
  type BootstrapAdminIo,
  type BootstrapAdminOutput,
  type ParsedBootstrapArgs
} from '../scripts/bootstrap-admin.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/^postgresql:\/\/[^/@]+:[^/@]+@127\.0\.0\.1:5434\/kanei_crm_mvp_test$/.test(databaseUrl)) {
  throw new Error('bootstrap integration tests require kanei_crm_mvp_test');
}
const databaseName = 'kanei_crm_mvp_test';
const { db, pool } = createDatabaseClient(databaseUrl);
let app: ReturnType<typeof createApp>;
let counter = 0;
const loginName = () => `bootstrap-${Date.now().toString(36)}-${++counter}`;
const wait = (milliseconds: number) => new Promise((resolve) => setTimeout(resolve, milliseconds));

function io(
  stdoutIsTTY = true,
  confirmationResult: 'accept' | 'reject' = 'accept',
): { sink: BootstrapAdminIo; output: BootstrapAdminOutput; stdout: string[]; stderr: string[]; confirmations: string[] } {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const confirmations: string[] = [];
  const output: BootstrapAdminOutput = {
    stdoutIsTTY,
    stdout: (line) => stdout.push(line),
    stderr: (line) => stderr.push(line)
  };
  const sink: BootstrapAdminIo = {
    ...output,
    confirmDisplayedPassword: async (expectedSuffix) => {
      confirmations.push(expectedSuffix);
      return confirmationResult === 'accept';
    }
  };
  return {
    sink,
    output,
    stdout,
    stderr,
    confirmations
  };
}

function parsedArgs(input: {
  databaseUrl?: string;
  confirmDatabase?: string;
  username?: string;
  displayName?: string;
  confirmationTimeoutSeconds?: number;
}): ParsedBootstrapArgs {
  const arguments_ = [
    '--confirm-database', input.confirmDatabase ?? databaseName,
    '--login-name', input.username ?? loginName(),
    '--display-name', input.displayName ?? '試験代表'
  ];
  if (input.confirmationTimeoutSeconds !== undefined) {
    arguments_.push('--confirm-timeout-seconds', String(input.confirmationTimeoutSeconds));
  }
  const parsed = parseBootstrapAdminArgs(arguments_, { DATABASE_URL: input.databaseUrl ?? databaseUrl });
  if (!parsed.ok) throw new Error(parsed.message);
  return parsed.args;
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
  it('requires a complete query-free DATABASE_URL and rejects PG environment fallbacks', () => {
    const valid = 'postgresql://bootstrap-user@db.example:5434/target';
    const values: Array<string> = [
      'postgresql://bootstrap-user@db.example/target',
      'postgresql://bootstrap-user@:5434/target',
      'postgresql://@db.example:5434/target',
      'postgresql://bootstrap-user@db.example:5434/',
      'postgresql://bootstrap-user@db.example:5434/target?host=other.example',
      'postgresql://bootstrap-user@db.example:5434/target?port=5439',
      'postgresql://bootstrap-user@db.example:5434/target?user=nobody',
      'postgresql://bootstrap-user@db.example:5434/target?database=other',
      'postgresql://bootstrap-user@db.example:5434/target?sslmode=require',
      'postgresql://bootstrap-user@db.example:5434/target?',
      'postgresql://bootstrap-user@db.example:5434/target#after',
      ' postgresql://bootstrap-user@db.example:5434/target',
      'postgresql://bootstrap-user@db.example:5434/target ',
      'postgresql://bootstrap-user@%2Fvar%2Frun:5434/target',
      'postgresql://bootstrap-user@db.example:5434/a/b',
      'postgresql://bootstrap-user@db.example:5434/%2F'
    ];
    for (const databaseUrl of values) {
      const parsed = parseBootstrapAdminArgs([
        '--confirm-database', 'target', '--login-name', 'ceo', '--display-name', '代表'
      ], { DATABASE_URL: databaseUrl });
      expect(parsed.ok, databaseUrl).toBe(false);
    }
    for (const name of ['PGHOST', 'PGPORT', 'PGUSER', 'PGDATABASE', 'PGPASSWORD', 'PGSERVICE']) {
      const parsed = parseBootstrapAdminArgs([
        '--confirm-database', 'target', '--login-name', 'ceo', '--display-name', '代表'
      ], { DATABASE_URL: valid, [name]: 'operator-unwanted-value' });
      expect(parsed.ok, name).toBe(false);
    }
  });

  it('rejects unknown arguments and missing confirmation or shared input definitions', () => {
    const env = { DATABASE_URL: databaseUrl };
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

  it('rejects a flag swallowed as a value, duplicate value arguments, and empty values', () => {
    const env = { DATABASE_URL: databaseUrl };
    const swallowed = ['--confirm-database', 'target', '--login-name', '--display-name', '代表'];
    expect(parseBootstrapAdminArgs(swallowed, env)).toEqual({
      ok: false,
      message: '--login-name の値を 1 つ指定してください'
    });
    for (const name of ['--confirm-database', '--login-name', '--display-name']) {
      const duplicated = ['--confirm-database', 'target', '--login-name', 'ceo', '--display-name', '代表'];
      const index = duplicated.indexOf(name);
      duplicated.splice(index, 0, name, name === '--confirm-database' ? 'other' : 'other-value');
      expect(parseBootstrapAdminArgs(duplicated, env).ok).toBe(false);
      const empty = ['--confirm-database', 'target', '--login-name', 'ceo', '--display-name', '代表'];
      empty[empty.indexOf(name) + 1] = '';
      expect(parseBootstrapAdminArgs(empty, env).ok).toBe(false);
      const missing = ['--confirm-database', 'target', '--login-name', 'ceo', '--display-name', '代表'];
      missing.splice(missing.indexOf(name), 1);
      expect(parseBootstrapAdminArgs(missing, env).ok).toBe(false);
    }
  });

  it('refuses when the confirmed database differs before opening the database', async () => {
    const captured = io();
    const outcome = await runBootstrapAdmin(
      parsedArgs({ databaseUrl: 'postgresql://bootstrap-user@127.0.0.1:5434/not-this-database' }),
      captured.sink
    );
    expect(outcome).toEqual({ kind: 'refused', message: 'DATABASE_URL の DB 名が --confirm-database と一致しません' });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
  });
});

describe('bootstrap admin real database behavior', () => {
  it('invokes migration preflight and passes the displayed connection fields to the database client', async () => {
    await resetUsers();
    const args = parsedArgs({ displayName: '依存注入代表' });
    const connections: Array<Record<string, unknown>> = [];
    let preflightCalls = 0;
    const dependencies: BootstrapAdminDependencies = {
      checkSchemaPreflight: async () => {
        preflightCalls += 1;
        return {
          ok: false,
          reason: 'migrations_missing',
          missing: ['injected-first-migration'],
          mismatched: [],
          message: 'injected migration refusal'
        };
      },
      createDatabase: (connection: DatabaseConnection) => {
        connections.push({ ...connection });
        return createDatabaseClient(connection);
      }
    };
    const captured = io();
    const outcome = await runBootstrapAdmin(args, captured.sink, {}, dependencies);
    expect(outcome).toEqual({
      kind: 'refused',
      message: 'DB がこのビルドの移行に合っていません: injected migration refusal'
    });
    expect(preflightCalls).toBe(1);
    expect(connections).toHaveLength(1);
    expect(connections[0]).toEqual({ ...args.connection });
    expect(connections[0]).not.toHaveProperty('connectionString');
    expect(captured.stderr[0]).toBe(
      `あて先 host=${args.connection.host} port=${args.connection.port} `
      + `database=${args.connection.database} password=***`
    );
    expect((await adminRows()).rows).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('always refuses a non-TTY stdout before opening the database', async () => {
    await resetUsers();
    const captured = io(false);
    const outcome = await runBootstrapAdmin(parsedArgs({ displayName: '端末外代表' }), captured.sink);
    expect(outcome).toEqual({
      kind: 'refused',
      message: '標準出力が端末ではありません。DB には接せずに止まります'
    });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
  });

  it('creates the first admin in a staff-only database, audits it without credentials, and allows login', async () => {
    await resetUsers();
    const staff = await insertUser('staff');
    const captured = io();
    const username = loginName();
    const outcome = await runBootstrapAdmin(parsedArgs({ username, displayName: '初期代表' }), captured.sink);
    expect(outcome.kind, captured.stderr.join('\n')).toBe('created');
    if (outcome.kind !== 'created') return;

    expect(outcome.password).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(captured.stdout).toEqual([outcome.password]);
    expect(captured.confirmations).toEqual([outcome.password.slice(-4)]);
    expect(captured.stderr.join('\n')).not.toContain(outcome.password);
    expect(captured.stderr[0]).toBe(
      `あて先 host=127.0.0.1 port=5434 database=${databaseName} password=***`
    );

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
    expect(serialized).not.toContain((storedHash.rows[0] as { password_hash: string }).password_hash);
    expect(staff.id).not.toBe(admin.id);

    const loginAnswer = await login(username, outcome.password);
    expect(loginAnswer.status).toBe(201);
    expect(loginAnswer.body).toMatchObject({ id: admin.id, role: 'admin', displayName: '初期代表' });
    expect(loginAnswer.setCookie).toContain(`${SESSION_COOKIE}=`);
  });

  it('rolls back when synchronous stdout output fails', async () => {
    await resetUsers();
    const captured = io();
    captured.sink.stdout = () => {
      throw new Error('stdout write failed');
    };
    const outcome = await runBootstrapAdmin(parsedArgs({ displayName: '出力失敗代表' }), captured.sink);
    expect(outcome).toEqual({ kind: 'db-failure', message: '標準出力に書けなかったため作成を取り消しました' });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('reports a displayed value invalid and rolls back when commit does not complete', async () => {
    await resetUsers();
    const captured = io();
    const hooks: BootstrapAdminHooks = {
      beforeCommit: () => {
        throw new Error('commit gate failed');
      }
    };
    const outcome = await runBootstrapAdmin(parsedArgs({ displayName: '確定失敗代表' }), captured.sink, hooks);
    expect(outcome).toEqual({
      kind: 'db-failure',
      message: 'いま表示された値は無効です。作成は取り消されたので、もう一度実行してください'
    });
    expect(captured.stdout).toHaveLength(1);
    expect((await adminRows()).rows).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('rolls back when displayed-password receipt is wrong, ends, or times out', async () => {
    for (const confirmationResult of ['reject'] as const) {
      for (const name of ['wrong receipt', 'EOF', 'timeout']) {
        await resetUsers();
        const captured = io(true, confirmationResult);
        const outcome = await runBootstrapAdmin(parsedArgs({
          displayName: '確認失敗代表',
          confirmationTimeoutSeconds: 1
        }), captured.sink);
        expect(outcome, name).toEqual({
          kind: 'confirmation-failed',
          message: 'パスワードの受け取りを確認できなかったため、作成を取り消しました'
        });
        expect(captured.confirmations, name).toHaveLength(1);
        expect((await adminRows()).rows, name).toHaveLength(0);
        expect(await auditRows(), name).toHaveLength(0);
      }
    }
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
      const outcome = await runBootstrapAdmin(parsedArgs({ displayName: '二重代表' }), captured.sink);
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
    const outcome = await runBootstrapAdmin(parsedArgs({
      username: staff.username.toUpperCase(),
      displayName: '重複代表'
    }), captured.sink);
    expect(outcome).toEqual({ kind: 'refused', message: 'このログイン名は既に使われています' });
    expect(captured.stdout).toEqual([]);
    expect((await adminRows()).rows).toHaveLength(0);
    expect(await auditRows()).toHaveLength(0);
  });

  it('makes a second bootstrap wait behind the transaction lock held after the admin check', async () => {
    let releaseFirst: (() => void) | undefined = () => undefined;
    const firstEntered = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let releaseSecondAttempt: (() => void) | undefined = () => undefined;
    const secondAttempted = new Promise<void>((resolve) => { releaseSecondAttempt = resolve; });
    const first = runBootstrapAdmin(parsedArgs({ username: loginName(), displayName: '1本め代表' }), io().sink, {
      afterAdminCheck: async () => {
        releaseFirst?.();
        await new Promise<void>((resolve) => { releaseFirst = resolve; });
      }
    });
    await firstEntered;

    const second = runBootstrapAdmin(parsedArgs({ username: loginName(), displayName: '2本め代表' }), io().sink, {
      beforeBootstrapLock: async () => {
        releaseSecondAttempt?.();
      }
    });
    await secondAttempted;

    const secondStillWaiting = await Promise.race([
      second.then(() => false, () => false),
      wait(1_000).then(() => true)
    ]);
    expect(secondStillWaiting).toBe(true);
    releaseFirst?.();
    const results = await Promise.all([first, second]);
    const created = results.filter((result) => result.kind === 'created');
    const refused = results.filter((result) => result.kind === 'refused');
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ message: '代表アカウントが既にあるため何も書きません' });
    expect((await adminRows()).rows).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
  });

  it('serializes ten simultaneous bootstraps so exactly one admin lands', async () => {
    const results = await Promise.all(Array.from({ length: 10 }, async (_, index) => (
      runBootstrapAdmin(parsedArgs({ username: loginName(), displayName: `並行代表${index + 1}` }), io().sink)
    )));
    const created = results.filter((result) => result.kind === 'created');
    const refused = results.filter((result) => result.kind === 'refused');
    expect(created).toHaveLength(1);
    expect(refused).toHaveLength(9);
    expect(new Set(refused.map((result) => result.message))).toEqual(
      new Set(['代表アカウントが既にあるため何も書きません'])
    );
    expect((await adminRows()).rows).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
  });
});
