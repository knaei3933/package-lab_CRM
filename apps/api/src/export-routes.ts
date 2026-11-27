import type { Hono } from 'hono';
import { and, asc, eq, gt, inArray, isNull, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { Pool, PoolClient } from 'pg';
import * as schema from '@kanei/db/schema';
import { accounts, auditEvents, filmSupplyOrderLines, filmSupplyOrders, projects, sevenPurchaseOrders, users } from '@kanei/db/schema';
import { canPerform, FILM_SUPPLY_ORDER_STATUS_LABELS, normalizePaymentTerms, PAYMENT_TERMS_LABELS_JA } from '@kanei/core';
import { getSessionUser, toActor, type AppDatabase } from './auth.js';
import type { AuditInput } from './p2-routes.js';
import { csvStream, exportMaxRows, exportMaxRowsWarning, safeFilenamePart } from './csv.js';

/**
 * P7 csv: 発注台帳 and 監査記録 as CSV files (GAPS P05, export only).
 *
 * - GET /api/projects/:projectId/exports/film-supply-orders.csv[?status=CODE]
 *     rows: the same rows the order list shows (project:read — admin every project,
 *     staff / viewer / auditor their assigned projects). Columns: the list's columns;
 *     the 顧客 block (name, postal code, address, telephone) only for the representative —
 *     for every other role the columns are not there at all; viewer also has no セブン化学発注書 column.
 * - GET /api/projects/:projectId/exports/audit-events.csv[?action=A,B&entityType=&entityId=&from=&to=]
 *     the representative only (audit_export:read). Same rows as the representative's audit history.
 *
 * Both read in ONE read-only REPEATABLE READ transaction (a snapshot): the count, the customer and every
 * 500-row batch see the same database state, so a row committed while the file streams can neither be
 * added to the file nor push an existing row out at the limit, and the file always matches `rowCount`.
 * The transaction (one pooled connection) is held until the stream ends, fails or is cancelled; at most
 * MAX_CONCURRENT_EXPORTS run at once (a further one answers 429) and a stalled client is cut off by
 * idle_in_transaction_session_timeout and an absolute lifetime — a failure is loud (the download breaks),
 * never a silently shortened file.
 *
 * Both: the number of rows is counted first; above KANEI_EXPORT_MAX_ROWS (default 10000) the answer is
 * 422 EXPORT_TOO_LARGE with `limit` and `rowCount` — never a silently cut file. The body is streamed in
 * batches of 500 (keyset), so memory holds one batch. Every export writes one CSV_EXPORTED audit row
 * (who, which table, which filters, how many rows; never a cell value) before the first byte is sent.
 */
export interface ExportRouteDeps {
  db: AppDatabase;
  /** Test hooks: shorter waits than the 300 s idle / 15 min lifetime defaults (which stay the production values). */
  snapshotIdleTimeoutMs?: number | undefined;
  snapshotMaxLifetimeMs?: number | undefined;
  recordAuditEvent: (writer: Pick<AppDatabase, 'insert'>, input: AuditInput) => Promise<void>;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTION_PATTERN = /^[A-Z][A-Z0-9_]{2,79}$/;
const ENTITY_TEXT_PATTERN = /^[A-Za-z0-9_.:-]{1,80}$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

const MAX_CONCURRENT_EXPORTS = 3;
/** Provisional rule (ask the owner): one open export per signed-in person; the total above still applies. */
const MAX_EXPORTS_PER_USER = 1;
const DEFAULT_SNAPSHOT_IDLE_TIMEOUT_MS = 300_000;
const DEFAULT_SNAPSHOT_MAX_LIFETIME_MS = 900_000;
let activeExports = 0;
const activeByUser = new Map<string, number>();

/**
 * The entity types the application writes to audit_events. Built from every `entityType: '…'` literal in
 * apps/ and packages/ (grep of the source at p7/csv; all writers pass a literal) — plus `csv_export`, this
 * file's own. A filter value outside this list is refused, so the export record can never carry free text.
 */
export const AUDIT_ENTITY_TYPES: readonly string[] = [
  'account', 'artwork_approval_event', 'artwork_revision', 'commission_readiness', 'csv_export',
  'delivery_confirmation', 'document', 'document_version', 'film_delivery', 'film_supply_order',
  'film_supply_order_line', 'filling_delivery', 'filling_order', 'filling_order_line', 'login_guard',
  'maker_po_event', 'maker_purchase_order', 'maker_recipient_address', 'pre_order_reference', 'project',
  'project_assignment', 'seven_purchase_order', 'user', 'user_account'
];

type Reader = Pick<AppDatabase, 'select' | 'execute'>;
export interface Snapshot {
  tx: Reader;
  /** Why the snapshot ended early (connection lost, idle timeout, lifetime), or null while healthy. */
  failure: () => Error | null;
  /** Throws when the snapshot has failed or been released: a batch must never read from a dead connection. */
  assertOpen: () => void;
  /**
   * Registers what to do when the snapshot FAILS (connection lost, idle timeout, lifetime): the stream
   * is errored at once, so the HTTP response is torn down by the server even if the client never reads.
   * Called immediately when the snapshot has already failed.
   */
  onFailure: (listener: (error: Error) => void) => void;
  release: () => void;
}
export interface SnapshotOptions { idleTimeoutMs: number; maxLifetimeMs: number }

/**
 * One read-only REPEATABLE READ transaction on its own pooled connection, kept open until `release()`.
 *
 * The connection is leased with pool.connect() so that an `error` on it (the server closing it after
 * idle_in_transaction_session_timeout, pg_terminate_backend, a network loss) has a listener: that error
 * ends THIS export only — the snapshot is marked failed, the connection is returned to the pool (destroyed),
 * and the slots are given back. Without the listener Node ends the whole process on an unhandled 'error'.
 * The stream's next batch then throws (assertOpen), so the download breaks loudly instead of ending short.
 */
export async function openSnapshot(
  db: AppDatabase,
  slotOwner: string,
  options: SnapshotOptions = { idleTimeoutMs: DEFAULT_SNAPSHOT_IDLE_TIMEOUT_MS, maxLifetimeMs: DEFAULT_SNAPSHOT_MAX_LIFETIME_MS }
): Promise<Snapshot> {
  const pool = (db as unknown as { $client: Pool }).$client;
  const giveBackSlots = () => {
    activeExports -= 1;
    const mine = (activeByUser.get(slotOwner) ?? 1) - 1;
    if (mine <= 0) activeByUser.delete(slotOwner);
    else activeByUser.set(slotOwner, mine);
  };
  let client: PoolClient;
  try {
    client = await pool.connect();
  } catch (error) {
    giveBackSlots();
    throw error;
  }
  let failure: Error | null = null;
  let released = false;
  let timer: NodeJS.Timeout | undefined;
  const failureListeners: Array<(error: Error) => void> = [];
  const release = (cause?: Error) => {
    if (released) return;
    released = true;
    if (cause !== undefined && failure === null) failure = cause;
    if (timer !== undefined) clearTimeout(timer);
    if (failure !== null) for (const listener of failureListeners.splice(0)) listener(failure);
    // A failed connection is destroyed (release(error)) and NEVER reused. Its error listener stays on: one
    // lost connection can emit 'error' twice (the server's termination notice, then "Connection terminated
    // unexpectedly" when the socket closes), and the second would be unhandled — an ended process — once the
    // listener is gone. A healthy connection rolls back, loses the listener and goes back to the pool.
    const done = () => {
      if (failure === null) client.removeListener('error', onError);
      client.release(failure !== null ? failure : undefined);
    };
    if (failure !== null) done();
    else client.query('ROLLBACK').catch(() => { failure = failure ?? new Error('rollback failed'); }).finally(done);
    giveBackSlots();
  };
  const onError = (error: Error) => {
    if (released) return; // a later error on a connection that is already given up
    console.error('[export] snapshot connection lost:', error.message);
    release(error);
  };
  client.on('error', onError);
  try {
    await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
    await client.query("select set_config('idle_in_transaction_session_timeout', $1, true), set_config('application_name', 'kanei-csv-export', true)", [String(options.idleTimeoutMs)]);
  } catch (error) {
    release(error instanceof Error ? error : new Error(String(error)));
    throw error;
  }
  timer = setTimeout(() => release(new Error('export snapshot lifetime exceeded')), options.maxLifetimeMs);
  const tx = drizzle(client, { schema }) as unknown as Reader;
  return {
    tx,
    failure: () => failure,
    assertOpen: () => {
      if (failure !== null) throw failure;
      if (released) throw new Error('export snapshot already released');
    },
    onFailure: (listener) => {
      if (failure !== null) listener(failure);
      else failureListeners.push(listener);
    },
    release: () => release()
  };
}

/** Takes one global and one per-person slot, or answers 429. The slots come back in Snapshot.release. */
export function takeSlot(userId: string): Response | null {
  if ((activeByUser.get(userId) ?? 0) >= MAX_EXPORTS_PER_USER) return busy(true);
  if (activeExports >= MAX_CONCURRENT_EXPORTS) return busy(false);
  activeExports += 1;
  activeByUser.set(userId, (activeByUser.get(userId) ?? 0) + 1);
  return null;
}

function busy(own: boolean): Response {
  return Response.json({
    // Two codes so a screen can tell "you already have an export running" from "the system is busy".
    error: own
      ? 'すでに書き出し中です。いまの書き出しが終わってから、もう一度書き出してください'
      : '書き出しが混み合っています。しばらく待ってから、もう一度書き出してください',
    code: own ? 'EXPORT_ALREADY_RUNNING' : 'TOO_MANY_REQUESTS'
  }, { status: 429, headers: { 'retry-after': '5', 'cache-control': 'no-store' } });
}

/** A UUID is an id, not a person's data; any other filter value is recorded only as "given". */
const UUID_VALUE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validation(detail: string): Response {
  return Response.json({ error: detail, code: 'VALIDATION_FAILED' }, { status: 422 });
}

function validCalendarDate(value: string): boolean {
  if (!DATE_PATTERN.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function tooLarge(limit: number, rowCount: number): Response {
  return Response.json({
    error: `書き出す行数（${rowCount} 行）が上限（${limit} 行）をこえています。条件を指定して絞りこんでから、もう一度書き出してください`,
    code: 'EXPORT_TOO_LARGE',
    limit,
    rowCount
  }, { status: 422, headers: { 'cache-control': 'no-store' } });
}

function csvResponse(body: ReadableStream<Uint8Array>, filename: string): Response {
  return new Response(body, {
    status: 200,
    headers: {
      'content-type': 'text/csv; charset=utf-8',
      'content-disposition': `attachment; filename="${filename}"`,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff'
    }
  });
}

function stamp(now: Date): string {
  return now.toISOString().slice(0, 10).replace(/-/g, '');
}

type OrderRow = {
  id: string; code: string; status: string; paymentTerms: string | null; requestedDeliveryDate: string | null;
  plannedDeliveryDate: string | null; createdAt: Date; updatedAt: Date; keyCreatedAt: string; poNumber: string | null; lineCount: number;
};
type AuditRow = {
  id: string; action: string; entityType: string; entityId: string; beforeState: unknown; afterState: unknown;
  occurredAt: Date; requestMetadata: unknown; actorName: string | null; actorRole: string | null; keyOccurredAt: string;
};

export function registerExportRoutes(app: Hono<any>, { db, recordAuditEvent, snapshotIdleTimeoutMs, snapshotMaxLifetimeMs }: ExportRouteDeps): void {
  const snapshotOptions: SnapshotOptions = {
    idleTimeoutMs: snapshotIdleTimeoutMs ?? DEFAULT_SNAPSHOT_IDLE_TIMEOUT_MS,
    maxLifetimeMs: snapshotMaxLifetimeMs ?? DEFAULT_SNAPSHOT_MAX_LIFETIME_MS
  };
  const limitWarning = exportMaxRowsWarning();
  if (limitWarning !== null) console.warn(`[api] ${limitWarning}`);
  app.get('/api/projects/:projectId/exports/film-supply-orders.csv', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!UUID_PATTERN.test(projectId)) {
      return context.json({ error: '経路パラメータ（projectId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    if (!canPerform(toActor(user), 'project:read', 'F1', projectId).allowed) {
      return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    }
    const [project] = await db.select({
      id: projects.id, code: projects.code, deletedAt: projects.deletedAt, customerId: projects.endCustomerAccountId
    }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const query = context.req.query();
    if (Object.keys(query).some((name) => name !== 'status')) return validation('指定できない条件があります');
    const status = query.status;
    if (status !== undefined && !Object.prototype.hasOwnProperty.call(FILM_SUPPLY_ORDER_STATUS_LABELS, status)) {
      return validation('状態の指定が正しくありません');
    }

    const base: SQL = and(
      eq(filmSupplyOrders.projectId, projectId),
      isNull(filmSupplyOrders.deletedAt),
      status === undefined ? undefined : sql`${filmSupplyOrders.status}::text = ${status}`
    )!;
    const refusal = takeSlot(user.id);
    if (refusal !== null) return refusal;
    // openSnapshot gives the slots back itself when it cannot get or start a connection.
    const snapshot = await openSnapshot(db, user.id, snapshotOptions);
    let handedOver = false;
    try {
      const limit = exportMaxRows();
      const [counted] = await snapshot.tx.select({ total: sql<number>`count(*)::int` }).from(filmSupplyOrders).where(base);
      const total = counted?.total ?? 0;
      if (total > limit) return tooLarge(limit, total);

      const isAdmin = user.role === 'admin';
      const showSevenPo = user.role !== 'viewer';
      // Read only for the representative: no other role's request ever selects these columns.
      const customer = isAdmin
        ? (await snapshot.tx.select({ name: accounts.name, postalCode: accounts.postalCode, address: accounts.address, phone: accounts.phone })
            .from(accounts).where(eq(accounts.id, project.customerId)).limit(1))[0] ?? null
        : null;
      const header = [
        '案件コード', '発注コード', '状態コード', '状態',
        ...(showSevenPo ? ['セブン化学発注書番号'] : []),
        '支払条件', '希望納期', '納品予定日', '明細数', '作成日時', '更新日時',
        ...(isAdmin ? ['顧客名', '顧客郵便番号', '顧客住所', '顧客電話'] : [])
      ];

      const now = new Date();
      await recordAuditEvent(db, {
        projectId,
        actorUserId: user.id,
        action: 'CSV_EXPORTED',
        entityType: 'csv_export',
        entityId: 'film_supply_orders',
        beforeState: null,
        afterState: { table: 'film_supply_orders', rowCount: total, columnCount: header.length, filters: status === undefined ? {} : { status } },
        occurredAt: now,
        requestMetadata: { operation: 'csv_export:film_supply_orders' }
      });

      const body = csvStream<OrderRow, { createdAt: string; id: string }>({
        header,
        maxRows: limit,
        onClose: snapshot.release,
        onFailure: snapshot.onFailure,
        fetchBatch: async (after, size) => {
          snapshot.assertOpen();
          const rows: OrderRow[] = await snapshot.tx.select({
            id: filmSupplyOrders.id,
            code: filmSupplyOrders.code,
            status: sql<string>`${filmSupplyOrders.status}::text`,
            paymentTerms: filmSupplyOrders.paymentTerms,
            requestedDeliveryDate: filmSupplyOrders.requestedDeliveryDate,
            plannedDeliveryDate: filmSupplyOrders.plannedDeliveryDate,
            createdAt: filmSupplyOrders.createdAt,
            updatedAt: filmSupplyOrders.updatedAt,
            keyCreatedAt: sql<string>`${filmSupplyOrders.createdAt}::text`,
            poNumber: sevenPurchaseOrders.poNumber,
            lineCount: sql<number>`(select count(*)::int from ${filmSupplyOrderLines} where ${filmSupplyOrderLines.filmSupplyOrderId} = ${filmSupplyOrders.id})`
          }).from(filmSupplyOrders)
            .leftJoin(sevenPurchaseOrders, eq(sevenPurchaseOrders.id, filmSupplyOrders.sevenPurchaseOrderId))
            .where(and(base, after === null ? undefined : or(
              sql`${filmSupplyOrders.createdAt} > ${after.createdAt}::timestamptz`,
              and(sql`${filmSupplyOrders.createdAt} = ${after.createdAt}::timestamptz`, gt(filmSupplyOrders.id, after.id))
            )))
            .orderBy(asc(filmSupplyOrders.createdAt), asc(filmSupplyOrders.id))
            .limit(size);
          const lastRow = rows.at(-1);
          return { rows, last: lastRow ? { createdAt: lastRow.keyCreatedAt, id: lastRow.id } : null };
        },
        toCells: (row) => {
          const terms = normalizePaymentTerms(row.paymentTerms);
          const label = (FILM_SUPPLY_ORDER_STATUS_LABELS as Record<string, string>)[row.status] ?? '';
          return [
            project.code, row.code, row.status, label,
            ...(showSevenPo ? [row.poNumber] : []),
            PAYMENT_TERMS_LABELS_JA[terms], row.requestedDeliveryDate, row.plannedDeliveryDate, row.lineCount, row.createdAt, row.updatedAt,
            ...(isAdmin ? [customer?.name, customer?.postalCode, customer?.address, customer?.phone] : [])
          ];
        }
      });
      handedOver = true;
      return csvResponse(body, `film-supply-orders_${safeFilenamePart(project.code)}_${stamp(now)}.csv`);
    } finally {
      if (!handedOver) snapshot.release();
    }
  });

  app.get('/api/projects/:projectId/exports/audit-events.csv', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!UUID_PATTERN.test(projectId)) {
      return context.json({ error: '経路パラメータ（projectId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    if (!canPerform(toActor(user), 'audit_export:read', 'F1', projectId).allowed) {
      return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    }
    const [project] = await db.select({
      id: projects.id, code: projects.code, deletedAt: projects.deletedAt,
      endCustomerAccountId: projects.endCustomerAccountId, sevenAccountId: projects.sevenAccountId
    }).from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const query = context.req.query();
    const known = ['action', 'entityType', 'entityId', 'from', 'to'];
    if (Object.keys(query).some((name) => !known.includes(name))) return validation('指定できない条件があります');
    const actions = query.action === undefined ? [] : query.action.split(',').map((name) => name.trim());
    if (query.action !== undefined && (actions.length > 20 || !actions.every((name) => ACTION_PATTERN.test(name)))) {
      return validation('操作の指定が正しくありません');
    }
    if (query.entityType !== undefined && !AUDIT_ENTITY_TYPES.includes(query.entityType)) return validation('対象の種類の指定が正しくありません');
    if (query.entityId !== undefined && !ENTITY_TEXT_PATTERN.test(query.entityId)) return validation('対象IDの指定が正しくありません');
    if ((query.from !== undefined && !validCalendarDate(query.from)) || (query.to !== undefined && !validCalendarDate(query.to))) {
      return validation('日付は YYYY-MM-DD で指定してください');
    }
    if (query.from !== undefined && query.to !== undefined && query.from > query.to) return validation('期間の始まりが終わりより後です');

    // Calendar days are Japan days: [from 00:00, to + 1 day 00:00).
    const filters: SQL[] = [];
    if (actions.length > 0) filters.push(inArray(auditEvents.action, actions));
    if (query.entityType !== undefined) filters.push(eq(auditEvents.entityType, query.entityType));
    if (query.entityId !== undefined) filters.push(eq(auditEvents.entityId, query.entityId));
    if (query.from !== undefined) filters.push(sql`${auditEvents.occurredAt} >= (${query.from}::date)::timestamp at time zone 'Asia/Tokyo'`);
    if (query.to !== undefined) filters.push(sql`${auditEvents.occurredAt} < ((${query.to}::date + 1)::timestamp at time zone 'Asia/Tokyo')`);
    const partnerIds = [project.endCustomerAccountId, project.sevenAccountId].filter((id): id is string => typeof id === 'string');
    const base: SQL = and(
      // The representative's audit history: this project's rows plus the company-wide account changes of its two partners.
      or(
        eq(auditEvents.projectId, projectId),
        and(
          isNull(auditEvents.projectId),
          inArray(auditEvents.action, ['PARTNER_CONTACT_EMAIL_UPDATED', 'PARTNER_PROFILE_UPDATED', 'PARTNER_IDENTITY_UPDATED', 'PARTNER_ACTIVATION_UPDATED']),
          inArray(auditEvents.entityId, partnerIds)
        )
      ),
      ...filters
    )!;
    const refusal = takeSlot(user.id);
    if (refusal !== null) return refusal;
    // openSnapshot gives the slots back itself when it cannot get or start a connection.
    const snapshot = await openSnapshot(db, user.id, snapshotOptions);
    let handedOver = false;
    try {
      const limit = exportMaxRows();
      const [counted] = await snapshot.tx.select({ total: sql<number>`count(*)::int` }).from(auditEvents).where(base);
      const total = counted?.total ?? 0;
      if (total > limit) return tooLarge(limit, total);

      const header = ['発生日時', '操作者', '操作者の役割', '操作', '対象の種類', '対象ID', '変更前', '変更後', '要求の記録'];
      const now = new Date();
      await recordAuditEvent(db, {
        projectId,
        actorUserId: user.id,
        action: 'CSV_EXPORTED',
        entityType: 'csv_export',
        entityId: 'audit_events',
        beforeState: null,
        afterState: {
          table: 'audit_events',
          rowCount: total,
          columnCount: header.length,
          filters: {
            ...(actions.length > 0 ? { action: actions } : {}),
            ...(query.entityType !== undefined ? { entityType: query.entityType } : {}),
            ...(query.entityId === undefined ? {} : UUID_VALUE.test(query.entityId) ? { entityId: query.entityId } : { entityIdGiven: true }),
            ...(query.from !== undefined ? { from: query.from } : {}),
            ...(query.to !== undefined ? { to: query.to } : {})
          }
        },
        occurredAt: now,
        requestMetadata: { operation: 'csv_export:audit_events' }
      });

      const body = csvStream<AuditRow, { occurredAt: string; id: string }>({
        header,
        maxRows: limit,
        onClose: snapshot.release,
        onFailure: snapshot.onFailure,
        fetchBatch: async (after, size) => {
          snapshot.assertOpen();
          const rows: AuditRow[] = await snapshot.tx.select({
            id: auditEvents.id,
            action: auditEvents.action,
            entityType: auditEvents.entityType,
            entityId: auditEvents.entityId,
            beforeState: auditEvents.beforeState,
            afterState: auditEvents.afterState,
            occurredAt: auditEvents.occurredAt,
            requestMetadata: auditEvents.requestMetadata,
            actorName: users.displayName,
            actorRole: users.role,
            keyOccurredAt: sql<string>`${auditEvents.occurredAt}::text`
          }).from(auditEvents)
            .leftJoin(users, eq(users.id, auditEvents.actorUserId))
            .where(and(base, after === null ? undefined : or(
              sql`${auditEvents.occurredAt} > ${after.occurredAt}::timestamptz`,
              and(sql`${auditEvents.occurredAt} = ${after.occurredAt}::timestamptz`, gt(auditEvents.id, after.id))
            )))
            .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))
            .limit(size);
          const lastRow = rows.at(-1);
          return { rows, last: lastRow ? { occurredAt: lastRow.keyOccurredAt, id: lastRow.id } : null };
        },
        toCells: (row) => [row.occurredAt, row.actorName, row.actorRole, row.action, row.entityType, row.entityId, row.beforeState, row.afterState, row.requestMetadata]
      });
      handedOver = true;
      return csvResponse(body, `audit-events_${safeFilenamePart(project.code)}_${stamp(now)}.csv`);
    } finally {
      if (!handedOver) snapshot.release();
    }
  });
}
