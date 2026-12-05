import { PassThrough } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { createDatabase as createDatabaseClient, users, uuidv7, type DatabaseConnection } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { SESSION_COOKIE } from '../apps/api/src/auth.js';
import { requiredMigrations } from '../apps/api/src/schema-preflight.js';
import { hashPassword } from '../apps/api/src/password.js';
import { isIsolatedTestDatabaseUrl } from './setup.js';
import {
  parseBootstrapAdminArgs,
  readDisplayedPasswordConfirmationFromTty,
  runBootstrapAdmin,
  type BootstrapAdminDependencies,
  type BootstrapAdminHooks,
  type BootstrapAdminIo,
  type BootstrapAdminOutput,
  type HiddenInputStream,
  type HiddenTtyReaderDependencies,
  type ParsedBootstrapArgs
} from '../scripts/bootstrap-admin.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('bootstrap integration tests require an isolated kanei_crm_mvp_test database');
}
const databaseName = decodeURIComponent(new URL(databaseUrl).pathname.replace(/^\//, ''));
const { db, pool } = createDatabaseClient(databaseUrl);
let app: ReturnType<typeof createApp>;
let counter = 0;
const loginName = () => `bootstrap-${Date.now().toString(36)}-${++counter}`;
const execFileAsync = promisify(execFile);
const receiptPtyDriverSource = String.raw`
import json, os, pty, select, sys, termios, time

SUFFIX = "aB3d"
harness = os.path.join(os.getcwd(), "tests/helpers/p7-bootstrap-receipt-harness.ts")

def echo_flag(fd):
    try:
        return bool(termios.tcgetattr(fd)[3] & termios.ECHO)
    except termios.error:
        return None

def icanon_flag(fd):
    try:
        return bool(termios.tcgetattr(fd)[3] & termios.ICANON)
    except termios.error:
        return None

def read_available(master, out, wait):
    r, _, _ = select.select([master], [], [], wait)
    if not r:
        return out, True
    try:
        data = os.read(master, 4096)
    except OSError:
        return out, False
    if not data:
        return out, False
    return out + data, True

def wait_for_prompt(master, out, count, deadline):
    while out.count(b"PROMPT") < count:
        if time.time() > deadline:
            raise RuntimeError("prompt did not appear")
        out, alive = read_available(master, out, 0.1)
        if not alive:
            raise RuntimeError("child ended before prompt")
    # The reader turns echo off right after announcing the prompt.
    while echo_flag(master) is not False:
        if time.time() > deadline:
            raise RuntimeError("echo was never turned off")
        out, _ = read_available(master, out, 0.02)
    return out

def run(name):
    timeout_ms = "2000" if name == "timeout" else "30000"
    stdin_r, stdin_w = os.pipe()
    if name == "stdin-only":
        os.write(stdin_w, (SUFFIX + "\n").encode())
    pid, master = pty.fork()
    if pid == 0:
        os.dup2(stdin_r, 0)
        os.execvp("node", ["node", "--import", "tsx", harness, SUFFIX, timeout_ms])
    os.close(stdin_r)
    deadline = time.time() + 60
    out = b""
    echo_wait = None
    typed = {"accept": [SUFFIX], "wrong": ["zzzz", "yyyy", "xxxx"]}.get(name, [])
    out = wait_for_prompt(master, out, 1, deadline)
    echo_wait = echo_flag(master)
    time.sleep(0.3)
    if typed:
        for index, answer in enumerate(typed):
            if index:
                out = wait_for_prompt(master, out, index + 1, deadline)
                time.sleep(0.2)
            os.write(master, (answer + "\r").encode())
            time.sleep(0.2)
    elif name == "eof":
        os.write(master, b"\x04")
    elif name in ("sighup", "sigint", "sigterm"):
        os.kill(pid, {"sighup": 1, "sigint": 2, "sigterm": 15}[name])
    alive = True
    while alive and time.time() < deadline:
        out, alive = read_available(master, out, 0.2)
    echo_after = echo_flag(master)
    icanon_after = icanon_flag(master)
    try:
        _, status = os.waitpid(pid, 0)
    except ChildProcessError:
        status = 0
    code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
    text = out.decode("utf-8", "replace")
    result = "none"
    prompts = None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("RESULT:"):
            parts = line.split(":")
            result = parts[1]
            prompts = int(parts[2].split("=")[1])
    typed_echoed = SUFFIX in text or any(a in text for a in ["zzzz", "yyyy", "xxxx"])
    os.close(master)
    return {"result": result, "status": code, "echoDuringWait": echo_wait,
            "echoAfter": echo_after, "icanonAfter": icanon_after, "typedEchoed": typed_echoed, "prompts": prompts}

print(json.dumps(run(sys.argv[1])))
`;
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

type Step = { line: string } | 'eof' | 'silence';

/**
 * Drives the production receipt reader with an in-memory stream. Each prompt
 * written to stderr consumes one step: a typed line, a closed stream (EOF),
 * or silence (only the timeout can end the wait).
 */
async function runReceiptReader(steps: Step[], options: { expectedSuffix?: string; timeoutMs?: number } = {}) {
  const expectedSuffix = options.expectedSuffix ?? 'aB3d';
  const timeoutMs = options.timeoutMs ?? 300;
  const echoCalls: boolean[] = [];
  const rawCalls: boolean[] = [];
  const echoAtData: Array<boolean | undefined> = [];
  const openedFds: number[] = [];
  const streamFds: number[] = [];
  let destroyed = 0;
  let stream: HiddenInputStream | undefined;
  let prompts = 0;
  const scheduledTimers: Array<ReturnType<typeof setTimeout>> = [];
  const clearedTimers: unknown[] = [];
  const realClearTimeout = globalThis.clearTimeout;
  const signalNames = ['SIGHUP', 'SIGINT', 'SIGTERM'] as const;
  const listenersBefore = signalNames.map((name) => process.listenerCount(name));
  let listenersWhileReading: number[] = [];
  const stdinData: Buffer[] = [];
  const onStdin = (chunk: Buffer) => stdinData.push(chunk);
  const dependencies: HiddenTtyReaderDependencies = {
    openTty: () => {
      openedFds.push(42);
      return 42;
    },
    configureEcho: (enabled) => {
      echoCalls.push(enabled);
    },
    scheduleTimeout: (callback, delay) => {
      const handle = setTimeout(callback, delay);
      scheduledTimers.push(handle);
      return handle;
    },
    createInputStream: (fd) => {
      streamFds.push(fd);
      const fake = new PassThrough() as unknown as HiddenInputStream;
      fake.setRawMode = (enabled: boolean) => {
        rawCalls.push(enabled);
        return fake;
      };
      const originalDestroy = fake.destroy.bind(fake);
      fake.destroy = () => {
        destroyed += 1;
        return originalDestroy() as unknown as HiddenInputStream;
      };
      stream = fake;
      return fake;
    }
  };
  const startedAt = Date.now();
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<'hung'>((resolve) => {
    timeoutHandle = setTimeout(() => resolve('hung'), timeoutMs + 1_500);
  });
  // Anything on process.stdin must never be consulted for the receipt.
  process.stdin.on('data', onStdin);
  globalThis.clearTimeout = ((handle: Parameters<typeof clearTimeout>[0]) => {
    clearedTimers.push(handle);
    return realClearTimeout(handle);
  }) as typeof clearTimeout;
  const reader = readDisplayedPasswordConfirmationFromTty(
    expectedSuffix,
    timeoutMs,
    () => {
      prompts += 1;
      const step = steps.at(prompts - 1) ?? 'silence';
      setTimeout(() => {
        listenersWhileReading = signalNames.map((name) => process.listenerCount(name));
        if (step === 'silence') return;
        echoAtData.push(echoCalls.at(-1));
        if (step === 'eof') stream?.emit('close');
        else stream?.emit('data', Buffer.from(`${step.line}\r`, 'ascii'));
      }, 5);
    },
    dependencies
  );
  const outcome = await Promise.race([reader, guard]);
  globalThis.clearTimeout = realClearTimeout;
  clearTimeout(timeoutHandle);
  process.stdin.off('data', onStdin);
  return {
    outcome,
    listenersBefore,
    listenersWhileReading,
    listenersAfter: signalNames.map((name) => process.listenerCount(name)),
    scheduledTimers,
    clearedTimers,
    elapsedMs: Date.now() - startedAt,
    prompts,
    echoCalls,
    rawCalls,
    echoAtData,
    openedFds,
    streamFds,
    destroyed,
    stdinChunks: stdinData.length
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

  it('accepts only the exact receipt from the hidden TTY reader', async () => {
    const accepted = await runReceiptReader([{ line: 'aB3d' }]);
    expect(accepted.outcome).toBe(true);
    expect(accepted.prompts).toBe(1);
    expect(accepted.streamFds).toEqual(accepted.openedFds);
    expect(accepted.stdinChunks).toBe(0);

    // The case of the receipt matters: the password alphabet is case-sensitive.
    const wrongCase = await runReceiptReader([{ line: 'AB3D' }, { line: 'ab3d' }, { line: 'Ab3D' }]);
    expect(wrongCase.outcome).toBe(false);
    expect(wrongCase.prompts).toBe(3);

    const wrong = await runReceiptReader([{ line: 'zzzz' }, { line: 'yyyy' }, { line: 'xxxx' }]);
    expect(wrong.outcome).toBe(false);
  });

  it('allows a corrected answer within the attempt budget and no more than three prompts', async () => {
    const second = await runReceiptReader([{ line: 'zzzz' }, { line: 'aB3d' }]);
    expect(second.outcome).toBe(true);
    expect(second.prompts).toBe(2);

    const third = await runReceiptReader([{ line: 'zzzz' }, { line: 'yyyy' }, { line: 'aB3d' }]);
    expect(third.outcome).toBe(true);
    expect(third.prompts).toBe(3);

    // A correct fourth answer must never be asked for.
    const exhausted = await runReceiptReader([
      { line: 'zzzz' }, { line: 'yyyy' }, { line: 'xxxx' }, { line: 'aB3d' }
    ]);
    expect(exhausted.outcome).toBe(false);
    expect(exhausted.prompts).toBe(3);
  });

  it('treats EOF as a failure after one prompt and a silent terminal as a timeout', async () => {
    const eof = await runReceiptReader(['eof'], { timeoutMs: 1_000 });
    expect(eof.outcome).toBe(false);
    expect(eof.prompts).toBe(1);
    expect(eof.elapsedMs).toBeLessThan(900);

    const timeout = await runReceiptReader(['silence'], { timeoutMs: 120 });
    expect(timeout.outcome).toBe(false);
    expect(timeout.prompts).toBe(1);
    expect(timeout.elapsedMs).toBeGreaterThanOrEqual(100);

    const eofAfterWrong = await runReceiptReader([{ line: 'zzzz' }, 'eof'], { timeoutMs: 1_000 });
    expect(eofAfterWrong.outcome).toBe(false);
    expect(eofAfterWrong.prompts).toBe(2);
  });

  it('keeps echo off while the receipt is typed and restores it after every outcome', async () => {
    const outcomes: Array<{ name: string; steps: Step[]; timeoutMs: number; expected: boolean }> = [
      { name: 'success', steps: [{ line: 'aB3d' }], timeoutMs: 500, expected: true },
      { name: 'wrong receipt', steps: [{ line: 'zzzz' }, { line: 'zzzz' }, { line: 'zzzz' }], timeoutMs: 500, expected: false },
      { name: 'EOF', steps: ['eof'], timeoutMs: 500, expected: false },
      { name: 'timeout', steps: ['silence'], timeoutMs: 80, expected: false }
    ];
    for (const item of outcomes) {
      const run = await runReceiptReader(item.steps, { timeoutMs: item.timeoutMs });
      expect(run.outcome, item.name).toBe(item.expected);
      expect(run.echoCalls.at(0), `${item.name}: echo off first`).toBe(false);
      expect(run.echoCalls.at(-1), `${item.name}: echo restored last`).toBe(true);
      expect(run.echoCalls.filter((value) => value === false).length, item.name).toBe(run.prompts);
      expect(run.echoCalls.filter((value) => value === true).length, item.name).toBe(run.prompts);
      for (const state of run.echoAtData) expect(state, `${item.name}: echo off while typing`).toBe(false);
      expect(run.rawCalls.at(-1), `${item.name}: raw mode restored`).toBe(false);
      expect(run.destroyed, item.name).toBe(run.prompts);
    }
  });

  it('starts the CLI with node itself, not through the tsx wrapper that does not forward signals', async () => {
    const { readFileSync } = await import('node:fs');
    const script = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts['db:bootstrap-admin'];
    expect(script).toBe('node --import tsx scripts/bootstrap-admin.ts');
  });

  it('documents that the signal path restores echo and line editing through a surviving parent shell', async () => {
    const { readFileSync } = await import('node:fs');
    const guide = readFileSync('docs/operations/BOOTSTRAP_ADMIN.md', 'utf8');
    expect(guide).toContain('`node --import tsx`');
    expect(guide).toContain('端末 echo と行編集（`icanon`）を戻してから自分に信号を再送する');
    expect(guide).toContain('親のシェルが残る通常の端末');
    expect(guide).toContain('`setsid`');
  });

  it('removes its signal handlers and cancels its timeout after every outcome', async () => {
    const outcomes: Array<{ name: string; steps: Step[]; timeoutMs: number }> = [
      { name: 'success', steps: [{ line: 'aB3d' }], timeoutMs: 500 },
      { name: 'wrong receipt', steps: [{ line: 'zzzz' }, { line: 'zzzz' }, { line: 'zzzz' }], timeoutMs: 500 },
      { name: 'EOF', steps: ['eof'], timeoutMs: 500 },
      { name: 'timeout', steps: ['silence'], timeoutMs: 80 }
    ];
    for (const item of outcomes) {
      const run = await runReceiptReader(item.steps, { timeoutMs: item.timeoutMs });
      // While a prompt is waiting, exactly one handler per signal is registered (so the test can tell).
      expect(run.listenersWhileReading, `${item.name}: handlers registered while reading`)
        .toEqual(run.listenersBefore.map((count) => count + 1));
      // After the reader returns, nothing it registered is left on the process.
      expect(run.listenersAfter, `${item.name}: handlers removed afterwards`).toEqual(run.listenersBefore);
      // Every timeout it scheduled was cancelled, so a finished reader cannot fire later.
      expect(run.scheduledTimers.length, `${item.name}: one timeout per prompt`).toBe(run.prompts);
      for (const handle of run.scheduledTimers) {
        expect(run.clearedTimers, `${item.name}: timeout cancelled`).toContain(handle);
      }
    }
  });

  it('reads the receipt from the controlling terminal and never from stdin, under a real pty', async () => {
    const cases = ['accept', 'wrong', 'eof', 'timeout', 'stdin-only', 'sighup', 'sigint', 'sigterm'] as const;
    type PtyRow = {
      result: string;
      status: number;
      echoDuringWait: boolean | null;
      echoAfter: boolean | null;
      icanonAfter: boolean | null;
      typedEchoed: boolean;
      prompts: number | null;
    };
    const rows: Record<string, PtyRow> = {};
    await Promise.all(cases.map(async (name) => {
      const answer = await execFileAsync('python3', ['-I', '-c', receiptPtyDriverSource, name], {
        cwd: process.cwd(),
        encoding: 'utf8',
        timeout: 100_000
      });
      rows[name] = JSON.parse(answer.stdout) as PtyRow;
    }));
    for (const name of cases) {
      expect(rows[name]?.echoDuringWait, `${name}: echo off while waiting`).toBe(false);
      expect(rows[name]?.echoAfter, `${name}: echo restored at the end`).toBe(true);
      expect(rows[name]?.icanonAfter, `${name}: line editing (icanon) restored at the end`).toBe(true);
      expect(rows[name]?.typedEchoed, `${name}: typed receipt not echoed`).toBe(false);
    }
    expect(rows.accept).toMatchObject({ result: 'true', status: 0, prompts: 1 });
    expect(rows.wrong).toMatchObject({ result: 'false', status: 7, prompts: 3 });
    expect(rows.eof).toMatchObject({ result: 'false', status: 7, prompts: 1 });
    expect(rows.timeout).toMatchObject({ result: 'false', status: 7, prompts: 1 });
    // The correct suffix is waiting on stdin, but only the terminal counts.
    expect(rows['stdin-only']).toMatchObject({ result: 'false', status: 7, prompts: 1 });
    expect(rows.sighup?.status).toBe(128 + 1);
    expect(rows.sigint?.status).toBe(128 + 2);
    expect(rows.sigterm?.status).toBe(128 + 15);
  }, 130_000);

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
    expect(refused.at(0)).toEqual({
      kind: 'refused',
      message: '代表アカウントが既にあるため何も書きません。表示したパスワードは使えません（admin は作られていません）。破棄してください'
    });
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
    expect(refused.at(0)).toEqual({
      kind: 'refused',
      message: '代表アカウントが既にあるため何も書きません。表示したパスワードは使えません（admin は作られていません）。破棄してください'
    });
    expect(new Set(refused.map((result) => result.message))).toEqual(
      new Set([refused.at(0)?.message])
    );
    expect((await adminRows()).rows).toHaveLength(1);
    expect(await auditRows()).toHaveLength(1);
  });
});
