import { writeSync } from 'node:fs';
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

/** Fixed lock name; every bootstrap process takes this transaction-scoped lock. */
const BOOTSTRAP_LOCK = 'kanei_crm_bootstrap_admin_v1';

export interface BootstrapAdminIo {
  stdoutIsTTY: boolean;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
}

/** Test seams only. Production callers use the default no-op hooks. */
export interface BootstrapAdminHooks {
  beforeBootstrapLock?: () => Promise<void> | void;
  afterAdminCheck?: () => Promise<void> | void;
  beforeCommit?: () => Promise<void> | void;
}

export interface ParsedBootstrapArgs {
  confirmDatabase: string;
  username: string;
  displayName: string;
  connection: DatabaseConnection;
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
  | { kind: 'db-failure'; message: string };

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

  const valueNames = new Set(['--confirm-database', '--login-name', '--display-name']);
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
  return {
    ok: true,
    args: {
      confirmDatabase,
      username: username.value,
      displayName: displayName.value,
      connection: target.target.connection
    }
  };
}

function safeTargetLine(target: ParsedDatabaseTarget): string {
  return `あて先 host=${target.host} port=${target.port} database=${target.database} password=***`;
}

export async function runBootstrapAdmin(
  args: ParsedBootstrapArgs,
  io: BootstrapAdminIo,
  hooks: BootstrapAdminHooks = {},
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
  const { db, pool } = createDatabase(args.connection);
  let passwordWriteWasAttempted = false;
  let passwordWasWritten = false;
  let transactionWasCommitted = false;
  try {
    const schema = await checkSchemaPreflight(db);
    if (!schema.ok) {
      return { kind: 'refused', message: `DB がこのビルドの移行に合っていません: ${schema.message}` };
    }

    const now = new Date();
    const password = generateInitialPassword();
    const passwordHash = await hashPassword(password);
    const userId = uuidv7(now);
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

      // A TTY is mandatory. writeSync in main makes completion observable before
      // the callback returns, so a failed display rolls this transaction back.
      passwordWriteWasAttempted = true;
      io.stdout(password);
      passwordWasWritten = true;
      await hooks.beforeCommit?.();
      return { kind: 'created' as const, userId };
    });
    transactionWasCommitted = true;
    if (result.kind === 'refused') return { kind: 'refused', message: result.message };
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
  io: BootstrapAdminIo,
): Promise<number> {
  const parsed = parseBootstrapAdminArgs(arguments_, process.env);
  if (!parsed.ok) {
    io.stderr(parsed.message);
    return EXIT_USAGE;
  }
  const outcome = await runBootstrapAdmin(parsed.args, io);
  if (outcome.kind === 'refused') {
    io.stderr(outcome.message);
    return EXIT_REFUSED;
  }
  if (outcome.kind === 'db-failure') {
    io.stderr(outcome.message);
    return EXIT_DB_FAILURE;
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
