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
 * p7/projedit: a project the caller may open is also locked here before every
 * non-lifecycle write, and ARCHIVED is refused with PROJECT_ARCHIVED. The
 * project lock is the outer lock, followed by the route's existing locks, so a
 * stop cannot slip behind a write that read only an order row.
 */
export const EXPECTED_PROJECT_HEADER = 'x-kanei-expected-project';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Execute = (query: ReturnType<typeof sql>) => Promise<{ rows: Array<Record<string, unknown>> }>;
type RawClient = {
  query(settings: { text: string; values?: unknown[] }): Promise<{ rows: Array<Record<string, unknown>> }>;
  release(): void;
};
type RawPool = { connect(): Promise<RawClient> };

/** Route prefix → the SQL that resolves the target's project, state and row lock target. */
const RESOLVERS: ReadonlyArray<{ pattern: RegExp; query: (id: string) => ReturnType<typeof sql> }> = [
  {
    pattern: /^\/api\/projects\/([^/]+)\//,
    query: (id) => sql`select id as project_id, status::text as project_status, deleted_at as project_deleted_at
      from projects where id = ${id} for share`
  },
  {
    pattern: /^\/api\/film-supply-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from film_supply_orders o join projects project on project.id = o.project_id
      where o.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/seven-purchase-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from seven_purchase_orders o join projects project on project.id = o.project_id
      where o.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/pre-order-references\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from pre_order_references o join projects project on project.id = o.project_id
      where o.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/filling-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from filling_orders o join projects project on project.id = o.project_id
      where o.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/documents\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from documents o join projects project on project.id = o.project_id
      where o.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/maker-purchase-orders\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from maker_purchase_orders p join film_supply_orders o on o.id = p.film_supply_order_id
      join projects project on project.id = o.project_id
      where p.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/maker-po-events\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from maker_po_events e join maker_purchase_orders p on p.id = e.maker_purchase_order_id
      join film_supply_orders o on o.id = p.film_supply_order_id
      join projects project on project.id = o.project_id
      where e.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/artwork-revisions\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from artwork_revisions r join film_supply_orders o on o.id = r.film_supply_order_id
      join projects project on project.id = o.project_id
      where r.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/artwork-approval-events\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from artwork_approval_events a join artwork_revisions r on r.id = a.artwork_revision_id
      join film_supply_orders o on o.id = r.film_supply_order_id
      join projects project on project.id = o.project_id
      where a.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/film-deliveries\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from film_deliveries d join film_supply_orders o on o.id = d.film_supply_order_id
      join projects project on project.id = o.project_id
      where d.id = ${id} for share of project`
  },
  {
    pattern: /^\/api\/filling-deliveries\/([^/]+)\//,
    query: (id) => sql`select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at
      from filling_deliveries d join filling_orders o on o.id = d.filling_order_id
      join projects project on project.id = o.project_id
      where d.id = ${id} for share of project`
  }
];

/**
 * The production guard keeps one raw connection open around `next()` and takes
 * FOR SHARE there. It deliberately does not call db.transaction: existing race
 * tests intentionally replace that method to inject a change before a route's
 * own transaction, and the guard must remain transparent to those routes.
 */
const RAW_RESOLVERS: ReadonlyArray<string> = [
  'select id as project_id, status::text as project_status, deleted_at as project_deleted_at from projects where id = $1 for share',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from film_supply_orders o join projects project on project.id = o.project_id where o.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from seven_purchase_orders o join projects project on project.id = o.project_id where o.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from pre_order_references o join projects project on project.id = o.project_id where o.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from filling_orders o join projects project on project.id = o.project_id where o.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from documents o join projects project on project.id = o.project_id where o.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from maker_purchase_orders p join film_supply_orders o on o.id = p.film_supply_order_id join projects project on project.id = o.project_id where p.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from maker_po_events e join maker_purchase_orders p on p.id = e.maker_purchase_order_id join film_supply_orders o on o.id = p.film_supply_order_id join projects project on project.id = o.project_id where e.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from artwork_revisions r join film_supply_orders o on o.id = r.film_supply_order_id join projects project on project.id = o.project_id where r.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from artwork_approval_events a join artwork_revisions r on r.id = a.artwork_revision_id join film_supply_orders o on o.id = r.film_supply_order_id join projects project on project.id = o.project_id where a.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from film_deliveries d join film_supply_orders o on o.id = d.film_supply_order_id join projects project on project.id = o.project_id where d.id = $1 for share of project',
  'select o.project_id, project.status::text as project_status, project.deleted_at as project_deleted_at from filling_deliveries d join filling_orders o on o.id = d.filling_order_id join projects project on project.id = o.project_id where d.id = $1 for share of project'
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
  access: ProjectAccess,
  rawPool?: RawPool | undefined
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
      if (!expected) return next();
      const result = await db.execute(RESOLVERS[target.index]!.query(target.id));
      const projectId = result.rows[0]?.project_id;
      if (typeof projectId === 'string' && projectId !== expected && await access.mayOpen(context.req.raw, projectId)) {
        return context.json({
          error: '別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください',
          code: 'PROJECT_CONTEXT_MISMATCH'
        }, 409);
      }
      return next();
    }

    // The pooled guard is the production serialization path. Tests that do not
    // provide a pool keep the pre-change transparent middleware and their
    // existing route-level race contracts.
    if (!rawPool) {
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
      if (row.project_status === 'ARCHIVED' && row.project_deleted_at === null && await access.mayOpen(context.req.raw, projectId)) {
        return context.json({ error: '使用停止中の案件には書きこめません', code: 'PROJECT_ARCHIVED' }, 409);
      }
      return next();
    }

    const client = await rawPool.connect();
    try {
      await client.query({ text: 'begin' });
      const result = await client.query({ text: RAW_RESOLVERS[target.index]!, values: [target.id] });
      const row = result.rows[0] ?? {};
      const projectId = typeof row.project_id === 'string' ? row.project_id : null;
      if (!projectId) {
        await client.query({ text: 'commit' });
        return next();
      }
      if (expected && projectId !== expected && await access.mayOpen(context.req.raw, projectId)) {
        await client.query({ text: 'commit' });
        return context.json({
          error: '別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください',
          code: 'PROJECT_CONTEXT_MISMATCH'
        }, 409);
      }
      if (row.project_status === 'ARCHIVED' && row.project_deleted_at === null && await access.mayOpen(context.req.raw, projectId)) {
        await client.query({ text: 'commit' });
        return context.json({ error: '使用停止中の案件には書きこめません', code: 'PROJECT_ARCHIVED' }, 409);
      }
      const response = await next();
      await client.query({ text: 'commit' });
      return response;
    } catch (error) {
      await client.query({ text: 'rollback' }).catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  };
}
