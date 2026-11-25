import { generateInitialPassword, hashPassword } from '../apps/api/src/password.js';
import { parseDisplayName, parseUsername } from '../apps/api/src/user-routes.js';
import { checkSchemaPreflight } from '../apps/api/src/schema-preflight.js';
import { createDatabase, users, uuidv7 } from '../packages/db/src/index.js';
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

export interface ParsedBootstrapArgs {
  databaseUrl: string;
  confirmDatabase: string;
  username: string;
  displayName: string;
  allowStdoutRedirect: boolean;
}

type ParsedArgs =
  | { ok: true; args: ParsedBootstrapArgs }
  | { ok: false; message: string };

interface DatabaseTarget {
  host: string;
  port: string;
  database: string;
}

type RunOutcome =
  | { kind: 'created'; password: string; userId: string }
  | { kind: 'refused'; message: string }
  | { kind: 'db-failure'; message: string };

function parseDatabaseTarget(databaseUrl: string): { ok: true; target: DatabaseTarget } | { ok: false } {
  let url: URL;
  try {
    url = new URL(databaseUrl);
  } catch {
    return { ok: false };
  }
  if (url.protocol !== 'postgresql:' && url.protocol !== 'postgres:') return { ok: false };
  let database: string;
  try {
    database = decodeURIComponent(url.pathname.replace(/^\/?/, ''));
  } catch {
    return { ok: false };
  }
  if (!database || /[\u0000-\u001f\u007f]/.test(database)) return { ok: false };
  return {
    ok: true,
    target: {
      host: url.hostname,
      port: url.port || '5432',
      database
    }
  };
}

function readFlag(arguments_: readonly string[], name: string): string | undefined {
  const index = arguments_.indexOf(name);
  if (index < 0) return undefined;
  return arguments_[index + 1];
}

function hasFlag(arguments_: readonly string[], name: string): boolean {
  return arguments_.includes(name);
}

export function parseBootstrapAdminArgs(
  arguments_: readonly string[],
  env: Record<string, string | undefined>,
): ParsedArgs {
  const valueNames = ['--confirm-database', '--login-name', '--display-name'];
  const allowed = new Set([...valueNames, '--allow-stdout-redirect']);
  const unknown = arguments_.filter((argument, index) => {
    if (valueNames.includes(argument)) {
      arguments_.slice(index + 1, index + 2).forEach(() => undefined);
      return false;
    }
    return !allowed.has(argument) && !valueNames.includes(arguments_[index - 1] ?? '');
  });
  if (unknown.length > 0) {
    return { ok: false, message: '使い方: npm run db:bootstrap-admin -- --confirm-database <DB名> --login-name <ログイン名> --display-name <表示名> [--allow-stdout-redirect]' };
  }

  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) {
    return { ok: false, message: 'DATABASE_URL が指定されていません。既定のあて先には決して接しません' };
  }
  const confirmDatabase = readFlag(arguments_, '--confirm-database');
  if (!confirmDatabase) {
    return { ok: false, message: '--confirm-database <DB名> が必要です' };
  }
  const username = parseUsername(readFlag(arguments_, '--login-name'));
  if (!username.ok) {
    return { ok: false, message: '--login-name はユーザー作成と同じ検査に一致する必要があります' };
  }
  const displayName = parseDisplayName(readFlag(arguments_, '--display-name'));
  if (!displayName.ok) {
    return { ok: false, message: '--display-name はユーザー作成と同じ検査に一致する必要があります' };
  }
  const target = parseDatabaseTarget(databaseUrl);
  if (!target.ok) {
    return { ok: false, message: 'DATABASE_URL の形が正しくありません; 接続内容は出力していません' };
  }
  return {
    ok: true,
    args: {
      databaseUrl,
      confirmDatabase,
      username: username.value,
      displayName: displayName.value,
      allowStdoutRedirect: hasFlag(arguments_, '--allow-stdout-redirect')
    }
  };
}

function safeTargetLine(target: DatabaseTarget): string {
  return `あて先 host=${target.host} port=${target.port} database=${target.database} password=***`;
}

export async function runBootstrapAdmin(
  args: ParsedBootstrapArgs,
  io: BootstrapAdminIo,
): Promise<RunOutcome> {
  const target = parseDatabaseTarget(args.databaseUrl);
  if (!target.ok) return { kind: 'refused', message: 'DATABASE_URL の形が正しくありません' };
  if (target.target.database !== args.confirmDatabase) {
    return { kind: 'refused', message: 'DATABASE_URL の DB 名が --confirm-database と一致しません' };
  }
  if (!io.stdoutIsTTY && !args.allowStdoutRedirect) {
    return {
      kind: 'refused',
      message: '標準出力が端末ではありません。はじめのパスワードを保存する場合は --allow-stdout-redirect を明示してください'
    };
  }

  io.stderr(safeTargetLine(target.target));
  const { db, pool } = createDatabase(args.databaseUrl);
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
      // Bootstrap runs are globally serialized. The count sees every admin role,
      // including suspended and soft-deleted rows, and is the only write gate.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${BOOTSTRAP_LOCK}, 215471))`);
      const [admin] = await tx.select({ id: users.id })
        .from(users)
        .where(eq(users.role, 'admin'))
        .limit(1);
      if (admin) return { kind: 'refused' as const, message: '代表アカウントが既にあるため何も書きません' };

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
      return { kind: 'created' as const, userId };
    });
    if (result.kind === 'refused') return { kind: 'refused', message: result.message };
    await pool.end();
    io.stdout(password);
    return { kind: 'created', password, userId: result.userId };
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
      ? error.code
      : 'UNKNOWN';
    return { kind: 'db-failure', message: `DB 操作に失敗しました (code=${code})` };
  } finally {
    // A normal path already closed the pool; failure paths must not leave handles.
    await pool.end().catch(() => undefined);
  }
}

export async function main(arguments_: readonly string[]): Promise<number> {
  const parsed = parseBootstrapAdminArgs(arguments_, process.env);
  if (!parsed.ok) {
    process.stderr.write(`${parsed.message}\n`);
    return EXIT_USAGE;
  }
  const outcome = await runBootstrapAdmin(parsed.args, {
    stdoutIsTTY: Boolean(process.stdout.isTTY),
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`)
  });
  if (outcome.kind === 'refused') {
    process.stderr.write(`${outcome.message}\n`);
    return EXIT_REFUSED;
  }
  if (outcome.kind === 'db-failure') {
    process.stderr.write(`${outcome.message}\n`);
    return EXIT_DB_FAILURE;
  }
  return EXIT_OK;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  const exit = await main(process.argv.slice(2));
  process.exit(exit);
}
