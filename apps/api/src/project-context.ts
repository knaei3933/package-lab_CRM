import { AsyncLocalStorage } from 'node:async_hooks';
import { sql } from 'drizzle-orm';
import type { MiddlewareHandler } from 'hono';

/**
 * P1 integration (verifier M2, API_CONTRACT §0 expectedProjectId widened to every
 * write): the web sends the project its screen was drawn for in the
 * `X-Kanei-Expected-Project` header on every write. Before the handler runs, the
 * project of the write's target (read from the route's id: order, PO, document,
 * revision, event, delivery …) is compared with it; a different project is refused
 * with 409 PROJECT_CONTEXT_MISMATCH and nothing is written. Without the header,
 * or for an id this table cannot resolve, the handler decides as before (its own
 * 404/403). The assignment and role checks of every handler are unchanged.
 *
 * p7/projedit: the middleware identifies the target project and does a cheap
 * pre-read, but it does not hold a pool connection across `next()`. The same
 * project scope enters the route's own transaction, where
 * `withProjectWriteGuard` takes a transaction advisory lock and re-checks the
 * live status before the callback runs. A concurrent stop therefore either
 * commits first (the write is refused in that transaction) or loses (its update
 * waits for the committed write).
 */
export const EXPECTED_PROJECT_HEADER = 'x-kanei-expected-project';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Execute = (query: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, unknown>> }>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyTransaction = (...args: any[]) => Promise<any>;

/** Thrown only inside the guarded route transaction after its status re-check. */
export class ProjectArchivedError extends Error {
  readonly code = 'PROJECT_ARCHIVED';
}

/** Raised when the project advisory lock is not available within its short budget. */
export class ProjectLockBusyError extends Error {
  readonly code = 'TOO_MANY_REQUESTS';
}

interface ProjectWriteScope {
  projectId: string;
  /** Project master routes may work on an archived row; ordinary writes may not. */
  allowArchived: boolean;
}

const projectWriteScope = new AsyncLocalStorage<ProjectWriteScope>();

/** Deterministic signed int64 key; the same value is used by writes and lifecycle. */
export function projectAdvisoryKey(projectId: string): bigint {
  const hex = projectId.replaceAll('-', '');
  const unsigned = BigInt(`0x${hex}`) & ((1n << 64n) - 1n);
  return unsigned >= (1n << 63n) ? unsigned - (1n << 64n) : unsigned;
}

/** Internal test seam: run one guarded transaction exactly as middleware scopes it. */
export function runWithProjectWriteScope<T>(scope: ProjectWriteScope | undefined, callback: () => Promise<T>): Promise<T> {
  return scope ? projectWriteScope.run(scope, callback) : callback();
}

/** PostgreSQL 55P03: the requested lock was not acquired within lock_timeout. */
function postgresLockTimeoutError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (candidate.code === '55P03') return true;
    current = candidate.cause;
  }
  return false;
}

/**
 * Put the archived-project check inside the transaction that performs the
 * write. Unlike the previous outer raw-pool transaction, this does not reserve
 * a second pool client while the handler runs; all concurrent writes still use
 * their normal one-client-per-request path.
 */
export function withProjectWriteGuard<TDb extends { transaction: AnyTransaction }>(db: TDb): TDb {
  return new Proxy(db, {
    get(target, property, receiver) {
      if (property !== 'transaction') {
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return ((...args: unknown[]) => {
        const callback = args[0] as (tx: { execute: Execute }) => Promise<unknown>;
        const guardedCallback = async (tx: { execute: Execute }) => {
          const scope = projectWriteScope.getStore();
          if (!scope) return callback(tx);
          // Keep this budget far below the pool's connection wait. It applies only
          // to the advisory acquisition; the next SET LOCAL restores the session
          // default for row locks and work inside this same transaction.
          await tx.execute(sql`set local lock_timeout = '1000ms'`);
          try {
            await tx.execute(sql`select pg_advisory_xact_lock(${projectAdvisoryKey(scope.projectId)})`);
          } catch (error) {
            if (postgresLockTimeoutError(error)) throw new ProjectLockBusyError('project write lock was busy');
            throw error;
          }
          await tx.execute(sql`set local lock_timeout = '0'`);
          if (!scope.allowArchived) {
            const result = await tx.execute(sql`select status::text as project_status, deleted_at as project_deleted_at
              from projects where id = ${scope.projectId}`);
            const row = result.rows[0] ?? {};
            if (row.project_status === 'ARCHIVED' && row.project_deleted_at === null) {
              throw new ProjectArchivedError('the project was archived before this transaction could write');
            }
          }
          return callback(tx);
        };
        const transaction = target.transaction as unknown as (...callArgs: unknown[]) => Promise<unknown>;
        return transaction(...[guardedCallback, ...args.slice(1)]);
      }) as unknown as AnyTransaction;
    }
  });
}

/** Route prefix → the SQL that resolves the target's project, state and row lock target. */
const RESOLVERS: ReadonlyArray<{ pattern: RegExp; query: (id: string) => ReturnType<typeof sql> }> = [
  {
    pattern: /^\/api\/projects\/([^/]+)\//,
    query: (id) => sql`select id as project_id, status::text as project_status, deleted_at as project_deleted_at
      from projects where id = ${id}`
  },
  {
    pattern: /^\/api\/film-supply-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from film_supply_orders o join projects project on project.id = o.project_id
      where o.id = ${id}`
  },
  {
    pattern: /^\/api\/seven-purchase-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from seven_purchase_orders o join projects project on project.id = o.project_id
      where o.id = ${id}`
  },
  {
    pattern: /^\/api\/pre-order-references\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from pre_order_references o join projects project on project.id = o.project_id
      where o.id = ${id}`
  },
  {
    pattern: /^\/api\/filling-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from filling_orders o join projects project on project.id = o.project_id
      where o.id = ${id}`
  },
  {
    pattern: /^\/api\/documents\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from documents o join projects project on project.id = o.project_id
      where o.id = ${id}`
  },
  {
    pattern: /^\/api\/maker-purchase-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from maker_purchase_orders p join film_supply_orders o on o.id = p.film_supply_order_id
      join projects project on project.id = o.project_id
      where p.id = ${id}`
  },
  {
    pattern: /^\/api\/maker-po-events\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from maker_po_events e join maker_purchase_orders p on p.id = e.maker_purchase_order_id
      join film_supply_orders o on o.id = p.film_supply_order_id
      join projects project on project.id = o.project_id
      where e.id = ${id}`
  },
  {
    pattern: /^\/api\/artwork-revisions\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from artwork_revisions r join film_supply_orders o on o.id = r.film_supply_order_id
      join projects project on project.id = o.project_id
      where r.id = ${id}`
  },
  {
    pattern: /^\/api\/artwork-approval-events\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from artwork_approval_events a join artwork_revisions r on r.id = a.artwork_revision_id
      join film_supply_orders o on o.id = r.film_supply_order_id
      join projects project on project.id = o.project_id
      where a.id = ${id}`
  },
  {
    pattern: /^\/api\/film-deliveries\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from film_deliveries d join film_supply_orders o on o.id = d.film_supply_order_id
      join projects project on project.id = o.project_id
      where d.id = ${id}`
  },
  {
    pattern: /^\/api\/filling-deliveries\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from filling_deliveries d join filling_orders o on o.id = d.filling_order_id
      join projects project on project.id = o.project_id
      where d.id = ${id}`
  }
];

const WRITE_METHODS = new Set(['POST', 'PATCH', 'PUT', 'DELETE']);

/** The representative's project master edits own their row lock inside the route. */
function isProjectLifecyclePath(path: string): boolean {
  return /^\/api\/projects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(\/activation)?$/i.test(path)
    || /^\/api\/projects\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/activation$/i.test(path);
}

/** Pure: the resolver and id for a write path, or null (not a resolvable target). */
export function targetOf(path: string): { index: number; id: string } | null {
  for (const [index, resolver] of RESOLVERS.entries()) {
    const match = resolver.pattern.exec(path);
    if (match && UUID.test(match[1]!)) return { index, id: match[1]! };
  }
  return null;
}

/** Resolve one write target to its owning project and live lifecycle state. */
export async function projectTargetState(
  db: { execute: Execute },
  path: string
): Promise<{ projectId: string; status: string | null; deletedAt: Date | string | null } | null> {
  const target = targetOf(path);
  if (!target) return null;
  const result = await db.execute(RESOLVERS[target.index]!.query(target.id));
  const row = result.rows[0] ?? {};
  if (typeof row.project_id !== 'string') return null;
  return {
    projectId: row.project_id,
    status: typeof row.project_status === 'string' ? row.project_status : null,
    deletedAt: typeof row.project_deleted_at === 'string' ? new Date(row.project_deleted_at)
      : row.project_deleted_at instanceof Date ? row.project_deleted_at : null
  };
}

/**
 * Review M1: who is asking, decided before anything about the target is looked up.
 * - anonymous: no valid session → 401, nothing is read about the target;
 * - a project the caller may not open: the middleware says nothing (the handler answers
 *   as it always did), so an existing-but-unassigned id and a missing id look the same.
 */
export interface ProjectAccess {
  signedIn(request: Request): Promise<boolean>;
  mayOpen(request: Request, projectId: string): Promise<boolean>;
}

export function expectedProjectMiddleware(
  db: { execute: Execute },
  access: ProjectAccess
): MiddlewareHandler {
  return async (context, next) => {
    const expected = context.req.header(EXPECTED_PROJECT_HEADER);
    const target = targetOf(context.req.path);
    if (!WRITE_METHODS.has(context.req.method) || !target) return next();

    if (!(await access.signedIn(context.req.raw))) {
      return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    }

    // Rename and stop/resume run in their own transactions and take the project
    // lock there. We still honour the rendered-project mismatch check first.
    if (isProjectLifecyclePath(context.req.path)) {
      const result = await db.execute(RESOLVERS[target.index]!.query(target.id));
      const projectId = result.rows[0]?.project_id;
      if (expected && typeof projectId === 'string' && projectId !== expected && await access.mayOpen(context.req.raw, projectId)) {
        return context.json({
          error: '別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください',
          code: 'PROJECT_CONTEXT_MISMATCH'
        }, 409);
      }
      return projectWriteScope.run({ projectId: target.id, allowArchived: true }, () => next());
    }


    const result = await db.execute(RESOLVERS[target.index]!.query(target.id));
    const row = result.rows[0] ?? {};
    const projectId = typeof row.project_id === 'string' ? row.project_id : null;
    if (!projectId) return next();
    if (expected && projectId !== expected && await access.mayOpen(context.req.raw, projectId)) {
      return context.json({
        error: '別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください',
        code: 'PROJECT_CONTEXT_MISMATCH'
      }, 409);
    }

    // A refusal here is immediate. Otherwise identify the transaction scope and
    // let `withProjectWriteGuard` do the serialized re-check inside the route's
    // own transaction; this middleware never holds a client while `next()` runs.
    if (row.project_status === 'ARCHIVED' && row.project_deleted_at === null && await access.mayOpen(context.req.raw, projectId)) {
      return context.json({ error: '使用停止中の案件には書きこめません', code: 'PROJECT_ARCHIVED' }, 409);
    }
    return projectWriteScope.run({ projectId, allowArchived: false }, () => next());
  };
}
