import { timingSafeEqual } from 'node:crypto';
import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { closeSync, openSync, writeSync } from 'node:fs';
import tty from 'node:tty';
import { generateInitialPassword, hashPassword } from '../apps/api/src/password.js';
import { parseDisplayName, parseUsername } from '../apps/api/src/user-routes.js';
import { checkSchemaPreflight } from '../apps/api/src/schema-preflight.js';
import { createDatabase, users, uuidv7, type DatabaseConnection } from '../packages/db/src/index.js';
import { auditEvents } from '../packages/db/src/schema.js';
import { eq, sql } from 'drizzle-orm';

export const EXIT_OK = 0;
export const EXIT_REFUSED = 3;
export const EXIT_USAGE = 2;
export const EXIT_DB_FAILURE = 4;
export const EXIT_CONFIRMATION_FAILURE = 5;

/** Receipt is the last four displayed characters; comparisons are exact. */
const CONFIRMATION_SUFFIX_LENGTH = 4;
const CONFIRMATION_ATTEMPTS = 3;
const DEFAULT_CONFIRMATION_TIMEOUT_MS = 60_000;
const MAX_CONFIRMATION_TIMEOUT_MS = 600_000;

/** Fixed lock name; every bootstrap process takes this transaction-scoped lock. */
const BOOTSTRAP_LOCK = 'kanei_crm_bootstrap_admin_v1';

export interface BootstrapAdminOutput {
  stdoutIsTTY: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

export interface BootstrapAdminIo extends BootstrapAdminOutput {
  confirmDisplayedPassword: (expectedSuffix: string, timeoutMs: number) => Promise<boolean>;
}

/** Test seams only. Production callers use the default no-op hooks. */
export interface BootstrapAdminHooks {
  beforeBootstrapLock?: () => Promise<void> | void;
  afterAdminCheck?: () => Promise<void> | void;
  beforeCommit?: () => Promise<void> | void;
}

/** Production uses real functions; dependency tests may wrap them without mocks. */
export interface BootstrapAdminDependencies {
  checkSchemaPreflight?: typeof checkSchemaPreflight;
  createDatabase?: (connection: DatabaseConnection) => ReturnType<typeof createDatabase>;
}

export interface ParsedBootstrapArgs {
  confirmDatabase: string;
  username: string;
  displayName: string;
  connection: DatabaseConnection;
  confirmationTimeoutMs: number;
}

type ParsedArgs =
  | { ok: true; args: ParsedBootstrapArgs }
  | { ok: false; message: string };

interface ParsedDatabaseTarget {
  host: string;
  port: number;
  database: string;
  connection: DatabaseConnection;
}

type RunOutcome =
  | { kind: 'created'; password: string; userId: string }
  | { kind: 'refused'; message: string }
  | { kind: 'confirmation-failed'; message: string }
  | { kind: 'db-failure'; message: string };

class DisplayedPasswordConfirmationError extends Error {}

/**
 * Minimal surface used by the hidden TTY reader. The real TTY stream satisfies
 * it; tests provide a deterministic in-memory stream without mocks of the
 * confirmation algorithm itself.
 */
export interface HiddenInputStream extends EventEmitter {
  setRawMode(enabled: boolean): this;
  destroy(): this;
}

type HiddenInputStreamConstructor = EventEmitter & {
  setRawMode(enabled: boolean): HiddenInputStream;
  destroy(): HiddenInputStream;
};

export interface HiddenTtyReaderDependencies {
  openTty?: () => number;
  configureEcho?: (enabled: boolean) => void;
  createInputStream?: (fd: number) => HiddenInputStream;
  scheduleTimeout?: (callback: () => void, milliseconds: number) => ReturnType<typeof setTimeout>;
}

export function findBlockedPgEnvironment(env: Record<string, string | undefined>): string[] {
  return Object.keys(env)
    .filter((name) => name.startsWith('PG') && env[name] !== undefined)
    .sort();
}

function decode(value: string): string | null {
  try {
    return decodeURIComponent(value);
  } catch {
    return null;
  }
}

function parseDatabaseTarget(databaseUrl: string): { ok: true; target: ParsedDatabaseTarget } | { ok: false } {
  // URL normalizes insignificant whitespace, but an operator-visible URL must
  // be exactly what was intended. A stray ? or # is rejected even when empty.
  if (databaseUrl !== databaseUrl.trim() || /[?#]/.test(databaseUrl)) return { ok: false };
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') return { ok: false };
  if (!url.hostname || !url.port || !url.username || url.pathname.length <= 1) return { ok: false };

  let host = decode(url.hostname);
  const database = decode(url.pathname.slice(1));
  const user = decode(url.username);
  const password = decode(url.password);
  if (host === null || database === null || user === null || password === null) return { ok: false };
  // Unix-socket destinations are deliberately not supported. IPv6 was displayed
  // by URL in brackets; connect with the address form instead.
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  if (!host || host.startsWith('/') || !database || database.includes('/')) return { ok: false };
  if (/[\u0000-\u001f\u007f]/.test(database)) return { ok: false };

  const port = Number(url.port);
  if (!Number.isInteger(port) || port <= 0 || port > 65_535) return { ok: false };
  return {
    ok: true,
    target: {
      host,
      port,
      database,
      connection: { host, port, user, password, database }
    }
  };
}

export function parseBootstrapAdminArgs(
  arguments_: readonly string[],
  env: Record<string, string | undefined>,
): ParsedArgs {
  const blockedPgEnvironment = findBlockedPgEnvironment(env);
  if (blockedPgEnvironment.length > 0) {
    return {
      ok: false,
      message: `PG で始まる環境変数は使えません: ${blockedPgEnvironment.join(', ')}。DATABASE_URL だけを明示してください`
    };
  }

  const valueNames = new Set([
    '--confirm-database', '--login-name', '--display-name', '--confirm-timeout-seconds'
  ]);
  const seen = new Set<string>();
  const values = new Map<string, string>();
  for (let index = 0; index < arguments_.length; index += 1) {
    const name = arguments_[index];
    if (name === undefined || !valueNames.has(name)) {
      return {
        ok: false,
        message: '使い方: npm run db:bootstrap-admin -- --confirm-database <DB名> --login-name <ログイン名> --display-name <表示名>'
      };
    }
    if (seen.has(name)) {
      return { ok: false, message: `${name} は一度だけ指定してください` };
    }
    const value = arguments_[index + 1];
    if (value === undefined || value === '' || value.startsWith('--')) {
      return { ok: false, message: `${name} の値を 1 つ指定してください` };
    }
    seen.add(name);
    values.set(name, value);
    index += 1;
  }

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    return { ok: false, message: 'DATABASE_URL が指定されていません。既定のあて先には決して接しません' };
  }
  const target = parseDatabaseTarget(databaseUrl);
  if (!target.ok) {
    return { ok: false, message: 'DATABASE_URL には query / fragment なしの host・port・user・database が全部必要です' };
  }

  const confirmDatabase = values.get('--confirm-database');
  if (confirmDatabase === undefined) {
    return { ok: false, message: '--confirm-database <DB名> が必要です' };
  }
  const username = parseUsername(values.get('--login-name') as string | undefined);
  if (!username.ok) {
    return { ok: false, message: '--login-name はユーザー作成と同じ検査に一致する必要があります' };
  }
  const displayName = parseDisplayName(values.get('--display-name') as string | undefined);
  if (!displayName.ok) {
    return { ok: false, message: '--display-name はユーザー作成と同じ検査に一致する必要があります' };
  }
  const timeoutValue = values.get('--confirm-timeout-seconds') ?? String(DEFAULT_CONFIRMATION_TIMEOUT_MS / 1000);
  const confirmationTimeoutSeconds = Number(timeoutValue);
  if (!Number.isInteger(confirmationTimeoutSeconds)
    || confirmationTimeoutSeconds < 1
    || confirmationTimeoutSeconds > MAX_CONFIRMATION_TIMEOUT_MS / 1000) {
    return { ok: false, message: '--confirm-timeout-seconds は 1〜600 の整数で指定してください' };
  }
  return {
    ok: true,
    args: {
      confirmDatabase,
      username: username.value,
      displayName: displayName.value,
      connection: target.target.connection,
      confirmationTimeoutMs: confirmationTimeoutSeconds * 1000
    }
  };
}

function safeTargetLine(target: ParsedDatabaseTarget): string {
  return `あて先 host=${target.host} port=${target.port} database=${target.database} password=***`;
}

// stty acts on a descriptor opened before echo went off, so that restoring echo still
// works when the controlling terminal was lost in between (the session leader or a
// wrapper such as npm was killed by the same SIGHUP and `/dev/tty` no longer opens).
let echoDescriptor: number | null = null;

/** Exported only so tests can pin the detached stty restore. */
export function configureTtyEcho(enabled: boolean): void {
  if (!enabled && echoDescriptor === null) {
    try {
      echoDescriptor = openSync('/dev/tty', 'r+');
    } catch {
      echoDescriptor = null;
    }
  }
  const flag = enabled ? 'echo' : '-echo';
  // detached: stty leaves our process group, so a repeated group signal (npm forwards the one
  // it received) cannot kill it mid-restore. Node honours it for spawnSync; its typings omit it.
  const restoreOptions: SpawnSyncOptions & { detached: boolean } = { stdio: [echoDescriptor ?? 'ignore', 'ignore', 'ignore'], detached: true };
  if (echoDescriptor !== null) spawnSync('stty', [flag], restoreOptions);
  else spawnSync('stty', ['-F', '/dev/tty', flag], { stdio: 'ignore' });
  if (enabled && echoDescriptor !== null) {
    try {
      closeSync(echoDescriptor);
    } catch {
      // Already closed.
    }
    echoDescriptor = null;
  }
}

async function readHiddenLineFromTty(
  timeoutMs: number,
  dependencies: HiddenTtyReaderDependencies = {},
): Promise<string> {
  const configureEcho = dependencies.configureEcho ?? configureTtyEcho;
  const openTty = dependencies.openTty ?? (() => openSync('/dev/tty', 'r+'));
  const createInputStream = dependencies.createInputStream ?? ((fd: number) => new tty.ReadStream(fd) as HiddenInputStream);
  const scheduleTimeout = dependencies.scheduleTimeout ?? setTimeout;
  return new Promise<string>((resolve, reject) => {
    let input: HiddenInputStream | null = null;
    let rawMode = false;
    let settled = false;
    let answer = '';
    let timer: ReturnType<typeof setTimeout> | undefined;
    const signalHandlers = new Map<NodeJS.Signals, () => void>();
    configureEcho(false);

    const finish = (kind: 'ok' | 'eof' | 'timeout' | 'tty' | 'shape', value?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      for (const [signal, handler] of signalHandlers) process.off(signal, handler);
      if (input) {
        if (rawMode) {
          try {
            input.setRawMode(false);
          } catch {
            // The stream is about to be destroyed; echo state is best-effort.
          }
        }
        input.destroy();
      }
      configureEcho(true);
      if (kind === 'ok' && value !== undefined) resolve(value);
      else reject(new DisplayedPasswordConfirmationError(kind));
    };

    // A signal while echo is off must not leave the operator's terminal silent.
    // Nothing is written at this point, so restoring echo and re-raising is enough.
    for (const signal of ['SIGHUP', 'SIGINT', 'SIGTERM'] as const) {
      const handler = () => {
        // Restore the line discipline (icanon) as well as echo: re-raising the
        // signal kills the process with the default action, which never resets raw mode.
        if (input && rawMode) {
          try {
            input.setRawMode(false);
          } catch {
            // Best effort; echo is restored next.
          }
        }
        configureEcho(true);
        // Stay registered until the terminal is restored: a wrapper (npm) may forward the
        // same signal a second time, and a removed handler would let that one kill the
        // process before the restore above finished. The default action runs only now.
        process.off(signal, handler);
        process.kill(process.pid, signal);
      };
      signalHandlers.set(signal, handler);
      process.on(signal, handler);
    }
    try {
      const fd = openTty();
      input = createInputStream(fd);
      input.setRawMode(true);
      rawMode = true;
      timer = scheduleTimeout(() => finish('timeout'), timeoutMs);
      input.on('data', (chunk: Buffer | string) => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('latin1');
        for (const character of text) {
          const code = character.charCodeAt(0);
          if (code === 13 || code === 10) finish('ok', answer);
          else if (code === 3 || code === 4) finish('eof');
          else if (code < 0x20 || code === 0x7f) finish('shape');
          else if (answer.length >= CONFIRMATION_SUFFIX_LENGTH) finish('shape');
          else answer += character;
        }
      });
      input.once('close', () => finish('eof'));
    } catch {
      finish('tty');
    }
  });
}

export async function readDisplayedPasswordConfirmationFromTty(
  expectedSuffix: string,
  timeoutMs: number,
  stderr: (line: string) => void,
  dependencies: HiddenTtyReaderDependencies = {},
): Promise<boolean> {
  const expected = Buffer.from(expectedSuffix, 'ascii');
  const deadline = Date.now() + timeoutMs;
  for (let attempt = 1; attempt <= CONFIRMATION_ATTEMPTS; attempt += 1) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    stderr(
      `受け取り確認: 表示したパスワードの末尾${CONFIRMATION_SUFFIX_LENGTH}文字を入力して Enter `
      + `（残り${CONFIRMATION_ATTEMPTS - attempt + 1}回、残り時間${Math.ceil(remaining / 1000)}秒）`
    );
    let answer: string;
    try {
      answer = await readHiddenLineFromTty(remaining, dependencies);
    } catch {
      return false;
    }
    const actual = Buffer.from(answer, 'ascii');
    if (actual.length === expected.length && timingSafeEqual(actual, expected)) return true;
  }
  return false;
}

export async function runBootstrapAdmin(
  args: ParsedBootstrapArgs,
  io: BootstrapAdminIo,
  hooks: BootstrapAdminHooks = {},
  dependencies: BootstrapAdminDependencies = {},
): Promise<RunOutcome> {
  if (args.connection.database !== args.confirmDatabase) {
    return { kind: 'refused', message: 'DATABASE_URL の DB 名が --confirm-database と一致しません' };
  }
  if (!io.stdoutIsTTY) {
    return {
      kind: 'refused',
      message: '標準出力が端末ではありません。DB には接せずに止まります'
    };
  }

  io.stderr(safeTargetLine({
    host: args.connection.host,
    port: args.connection.port,
    database: args.connection.database,
    connection: args.connection
  }));
  const checkSchema = dependencies.checkSchemaPreflight ?? checkSchemaPreflight;
  const createClient = dependencies.createDatabase ?? createDatabase;
  const { db, pool } = createClient(args.connection);
  let passwordWriteWasAttempted = false;
  let passwordWasWritten = false;
  let transactionWasCommitted = false;
  try {
    const schema = await checkSchema(db);
    if (!schema.ok) {
      return { kind: 'refused', message: `DB がこのビルドの移行に合っていません: ${schema.message}` };
    }

    // Check obvious refusals before disclosing a one-time value. The locked
    // transaction repeats both checks as the authoritative race gate.
    const [precheckAdmin] = await db.select({ id: users.id })
      .from(users)
      .where(eq(users.role, 'admin'))
      .limit(1);
    if (precheckAdmin) {
      return { kind: 'refused', message: '代表アカウントが既にあるため何も書きません' };
    }
    const precheckLoginKey = args.username.toLowerCase();
    const [precheckExisting] = await db.select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.username}) = ${precheckLoginKey}`)
      .limit(1);
    if (precheckExisting) {
      return { kind: 'refused', message: 'このログイン名は既に使われています' };
    }

    const now = new Date();
    const password = generateInitialPassword();
    const passwordHash = await hashPassword(password);
    const userId = uuidv7(now);
    passwordWriteWasAttempted = true;
    io.stdout(password);
    passwordWasWritten = true;
    const confirmed = await io.confirmDisplayedPassword(
      password.slice(-CONFIRMATION_SUFFIX_LENGTH),
      args.confirmationTimeoutMs
    );
    if (!confirmed) {
      return {
        kind: 'confirmation-failed',
        message: 'パスワードの受け取りを確認できなかったため、作成を取り消しました'
      };
    }
    const result = await db.transaction(async (tx) => {
      await hooks.beforeBootstrapLock?.();
      // Bootstrap runs are globally serialized. The count sees every admin role,
      // including suspended and soft-deleted rows, and is the only write gate.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${BOOTSTRAP_LOCK}, 215471))`);
      const [admin] = await tx.select({ id: users.id })
        .from(users)
        .where(eq(users.role, 'admin'))
        .limit(1);
      if (admin) return { kind: 'refused' as const, message: '代表アカウントが既にあるため何も書きません' };
      await hooks.afterAdminCheck?.();

      const loginKey = args.username.toLowerCase();
      const [existing] = await tx.select({ id: users.id })
        .from(users)
        .where(sql`lower(${users.username}) = ${loginKey}`)
        .limit(1);
      if (existing) return { kind: 'refused' as const, message: 'このログイン名は既に使われています' };

      await tx.insert(users).values({
        id: userId,
        username: args.username,
        passwordHash,
        displayName: args.displayName,
        role: 'admin',
        isActive: true,
        createdAt: now,
        updatedAt: now
      });
      await tx.insert(auditEvents).values({
        id: uuidv7(now),
        projectId: null,
        actorUserId: null,
        action: 'ADMIN_BOOTSTRAPPED',
        entityType: 'user_account',
        entityId: userId,
        beforeState: null,
        afterState: {
          id: userId,
          username: args.username,
          displayName: args.displayName,
          role: 'admin',
          isActive: true
        },
        occurredAt: now,
        requestMetadata: { operation: 'bootstrap-admin' }
      });

      await hooks.beforeCommit?.();
      return { kind: 'created' as const, userId };
    });
    transactionWasCommitted = true;
    if (result.kind === 'refused') {
      return {
        kind: 'refused',
        message: passwordWasWritten
          ? `${result.message}。表示したパスワードは使えません（admin は作られていません）。破棄してください`
          : result.message
      };
    }
    return { kind: 'created', password, userId: result.userId };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'UNKNOWN';
    if (passwordWasWritten && !transactionWasCommitted) {
      return {
        kind: 'db-failure',
        message: 'いま表示された値は無効です。作成は取り消されたので、もう一度実行してください'
      };
    }
    if (passwordWriteWasAttempted && !passwordWasWritten) {
      return { kind: 'db-failure', message: '標準出力に書けなかったため作成を取り消しました' };
    }
    if (passwordWasWritten && transactionWasCommitted) {
      return { kind: 'db-failure', message: `DB 操作は確定しましたが、あと処理に失敗しました (code=${code})` };
    }
    return { kind: 'db-failure', message: `DB 操作に失敗しました (code=${code})` };
  } finally {
    await pool.end().catch(() => undefined);
  }
}

export async function mainWithIo(
  arguments_: readonly string[],
  output: BootstrapAdminOutput,
): Promise<number> {
  const parsed = parseBootstrapAdminArgs(arguments_, process.env);
  if (!parsed.ok) {
    output.stderr(parsed.message);
    return EXIT_USAGE;
  }
  const io: BootstrapAdminIo = {
    ...output,
    confirmDisplayedPassword: (expectedSuffix, timeoutMs) => (
      readDisplayedPasswordConfirmationFromTty(expectedSuffix, timeoutMs, output.stderr)
    )
  };
  const outcome = await runBootstrapAdmin(parsed.args, io);
  if (outcome.kind === 'refused') {
    io.stderr(outcome.message);
    return EXIT_REFUSED;
  }
  if (outcome.kind === 'db-failure') {
    io.stderr(outcome.message);
    return EXIT_DB_FAILURE;
  }
  if (outcome.kind === 'confirmation-failed') {
    io.stderr(outcome.message);
    return EXIT_CONFIRMATION_FAILURE;
  }
  return EXIT_OK;
}

function writeAllStdout(line: string): void {
  const encoded = Buffer.from(`${line}\n`, 'utf8');
  let offset = 0;
  while (offset < encoded.length) {
    const written = writeSync(1, encoded, offset, encoded.length - offset);
    if (written <= 0) throw new Error('stdout write did not progress');
    offset += written;
  }
}

export async function main(arguments_: readonly string[]): Promise<number> {
  return mainWithIo(arguments_, {
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdout: writeAllStdout,
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const exit = await main(process.argv.slice(2));
  process.exit(exit);
}
