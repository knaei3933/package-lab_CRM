import type { Hono } from 'hono';
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import {
  artworkApprovalEvents,
  artworkRevisions,
  auditEvents,
  deliveryConfirmations,
  documents,
  documentVersions,
  filmDeliveries,
  filmSupplyOrderLines,
  filmSupplyOrders,
  fillingDeliveries,
  fillingOrderLines,
  fillingOrders,
  makerPoSendManualVerifications,
  makerPurchaseOrders,
  projects,
  sevenPurchaseOrders,
  users
} from '@kanei/db/schema';
import { canPerform } from '@kanei/core';
import { getSessionUser, toActor, type AppDatabase } from './auth.js';
import { buildAuditViewForRole, type AuditHistoryRow } from './audit-view.js';

/**
 * p7/search R06: the project's records, read from the tables themselves.
 *
 * The screens used to rebuild a project's orders, lines, deliveries, documents
 * and approvals by replaying the first 500 audit rows of each entity type
 * (GET /api/projects/:id/audit-history, oldest first), so a project with more
 * than ~500 events of one type silently lost its newest rows. This route
 * answers the same facts from the entity tables.
 *
 * Shape and visibility are the audit history's by construction: every row is
 * turned into an audit-event-shaped record (the entity's current state as its
 * afterState) and passed through buildAuditViewForRole, the one role filter the
 * audit history uses. So the admin gets the full state, staff / auditor / viewer
 * the same allowlisted keys they read there, and the web's existing "hidden by
 * role" rules keep working on it. The access gate is the audit history's too
 * (project must exist and not be deleted: 404; audit_history:read on the project:
 * 403 — admin any project, others assigned projects only).
 *
 * Nothing is cut silently: each entity type is read up to RECORDS_PER_TYPE_LIMIT
 * rows (oldest first, as the audit read was); when the table holds more, the
 * type is named in `truncated`.
 *
 * Two facts have no table column and are read from the audit rows that carry
 * them, as ONE targeted read each (not a window over unrelated rows): the
 * newest commission-readiness evaluation (its `blocking` list) and the
 * MAKER_PO_CANCELLED rows (the "new paper requires acknowledgement" flag).
 */
export const RECORDS_PER_TYPE_LIMIT = 2000;

export interface RecordsRouteDeps {
  db: AppDatabase;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Actor = { id: string; displayName: string; role: string | null } | null;
type Pending = { type: string; row: AuditHistoryRow };

const iso = (value: Date | null | undefined): string | null => (value ? value.toISOString() : null);

function record(
  type: string,
  action: string,
  entityId: string,
  // null = the time is not recorded anywhere (never a stand-in such as the row's updated_at)
  occurredAt: Date | null,
  afterState: Record<string, unknown>,
  actor: Actor = null
): Pending {
  return {
    type,
    row: { id: entityId, action, entityType: type, entityId, beforeState: null, afterState, occurredAt: occurredAt as Date, requestMetadata: null, actor }
  };
}

export function registerRecordsRoutes(app: Hono<any>, deps: RecordsRouteDeps): void {
  const { db } = deps;

  app.get('/api/projects/:projectId/records', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!UUID_PATTERN.test(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [project] = await db.select({ id: projects.id, deletedAt: projects.deletedAt }).from(projects)
      .where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    if (!canPerform(toActor(user), 'audit_history:read', 'F1', projectId).allowed) {
      return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    }

    const rowActor = (id: string | null, name: string | null, role: unknown): Actor => (id && name !== null ? { id, displayName: name, role: role === null ? null : String(role) } : null);
    const cap = RECORDS_PER_TYPE_LIMIT + 1;
    const truncated: string[] = [];
    const take = <T>(type: string, rows: T[]): T[] => {
      if (rows.length > RECORDS_PER_TYPE_LIMIT) {
        truncated.push(type);
        return rows.slice(0, RECORDS_PER_TYPE_LIMIT);
      }
      return rows;
    };
    const live = (orderTable: typeof filmSupplyOrders) => and(eq(orderTable.projectId, projectId), isNull(orderTable.deletedAt));

    // One query per entity type (a constant number, whatever the row counts).
    const [
      orderRows, lineRows, fillingRows, fillingLineRows, poRows, documentRows, versionRows,
      revisionRows, approvalRows, filmDeliveryRows, fillingDeliveryRows, confirmationRows,
      decisionRows, readinessRows, cancelRows
    ] = await Promise.all([
      db.select({
        id: filmSupplyOrders.id, code: filmSupplyOrders.code, status: filmSupplyOrders.status,
        sevenPurchaseOrderId: filmSupplyOrders.sevenPurchaseOrderId, paymentTerms: filmSupplyOrders.paymentTerms,
        holdReason: filmSupplyOrders.holdReason, createdAt: filmSupplyOrders.createdAt, updatedAt: filmSupplyOrders.updatedAt,
        lineCount: sql<number>`(select count(*)::int from ${filmSupplyOrderLines} where ${filmSupplyOrderLines.filmSupplyOrderId} = ${filmSupplyOrders.id})`
      }).from(filmSupplyOrders).where(live(filmSupplyOrders)).orderBy(asc(filmSupplyOrders.createdAt), asc(filmSupplyOrders.id)).limit(cap),
      db.select({
        id: filmSupplyOrderLines.id, filmSupplyOrderId: filmSupplyOrderLines.filmSupplyOrderId, lineNumber: filmSupplyOrderLines.lineNumber,
        description: filmSupplyOrderLines.description, orderedQuantity: filmSupplyOrderLines.orderedQuantity, unit: filmSupplyOrderLines.unit,
        createdAt: filmSupplyOrderLines.createdAt
      }).from(filmSupplyOrderLines)
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmSupplyOrderLines.filmSupplyOrderId))
        .where(live(filmSupplyOrders)).orderBy(asc(filmSupplyOrderLines.createdAt), asc(filmSupplyOrderLines.id)).limit(cap),
      db.select({
        id: fillingOrders.id, code: fillingOrders.code, createdAt: fillingOrders.createdAt,
        lineCount: sql<number>`(select count(*)::int from ${fillingOrderLines} where ${fillingOrderLines.fillingOrderId} = ${fillingOrders.id})`
      }).from(fillingOrders).where(and(eq(fillingOrders.projectId, projectId), isNull(fillingOrders.deletedAt)))
        .orderBy(asc(fillingOrders.createdAt), asc(fillingOrders.id)).limit(cap),
      db.select({
        id: fillingOrderLines.id, fillingOrderId: fillingOrderLines.fillingOrderId, lineNumber: fillingOrderLines.lineNumber,
        description: fillingOrderLines.description, orderedQuantity: fillingOrderLines.orderedQuantity, unit: fillingOrderLines.unit,
        createdAt: fillingOrderLines.createdAt
      }).from(fillingOrderLines)
        .innerJoin(fillingOrders, eq(fillingOrders.id, fillingOrderLines.fillingOrderId))
        .where(and(eq(fillingOrders.projectId, projectId), isNull(fillingOrders.deletedAt)))
        .orderBy(asc(fillingOrderLines.createdAt), asc(fillingOrderLines.id)).limit(cap),
      db.select().from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.projectId, projectId))
        .orderBy(asc(sevenPurchaseOrders.createdAt), asc(sevenPurchaseOrders.id)).limit(cap),
      db.select({
        id: documents.id, documentType: documents.documentType, issuerEntity: documents.issuerEntity,
        originalFilename: documents.originalFilename, note: documents.note, verificationStatus: documents.verificationStatus,
        verificationNote: documents.verificationNote, verifiedAt: documents.verifiedAt, sevenPurchaseOrderId: documents.sevenPurchaseOrderId,
        filmSupplyOrderId: documents.filmSupplyOrderId, makerPurchaseOrderId: documents.makerPurchaseOrderId, designKey: documents.designKey,
        createdAt: documents.createdAt, actorId: users.id, actorName: users.displayName, actorRole: users.role
      }).from(documents).leftJoin(users, eq(users.id, documents.createdByUserId))
        .where(eq(documents.projectId, projectId)).orderBy(asc(documents.createdAt), asc(documents.id)).limit(cap),
      db.select({
        id: documentVersions.id, documentId: documentVersions.documentId, versionNumber: documentVersions.versionNumber,
        sha256: documentVersions.sha256, originalFilename: documentVersions.originalFilename, createdAt: documentVersions.createdAt,
        // The audit row of an upload carries the document type; the auditor filter hides a quote's file name by it.
        documentType: documents.documentType,
        actorId: users.id, actorName: users.displayName, actorRole: users.role
      }).from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .leftJoin(users, eq(users.id, documentVersions.createdByUserId))
        .where(eq(documents.projectId, projectId)).orderBy(asc(documentVersions.createdAt), asc(documentVersions.id)).limit(cap),
      db.select({
        id: artworkRevisions.id, filmSupplyOrderId: artworkRevisions.filmSupplyOrderId, designKey: artworkRevisions.designKey,
        revisionNo: artworkRevisions.revisionNo, fileDocumentVersionId: artworkRevisions.fileDocumentVersionId,
        note: artworkRevisions.note, createdAt: artworkRevisions.createdAt
      }).from(artworkRevisions)
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, artworkRevisions.filmSupplyOrderId))
        .where(live(filmSupplyOrders)).orderBy(asc(artworkRevisions.createdAt), asc(artworkRevisions.id)).limit(cap),
      db.select({
        id: artworkApprovalEvents.id, artworkRevisionId: artworkApprovalEvents.artworkRevisionId, organization: artworkApprovalEvents.organization,
        decision: artworkApprovalEvents.decision, evidenceDocumentVersionId: artworkApprovalEvents.evidenceDocumentVersionId,
        evidenceSource: artworkApprovalEvents.evidenceSource, eventTime: artworkApprovalEvents.eventTime, recordedAt: artworkApprovalEvents.recordedAt,
        designKey: artworkRevisions.designKey, revisionNo: artworkRevisions.revisionNo
      }).from(artworkApprovalEvents)
        .innerJoin(artworkRevisions, eq(artworkRevisions.id, artworkApprovalEvents.artworkRevisionId))
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, artworkRevisions.filmSupplyOrderId))
        .where(live(filmSupplyOrders)).orderBy(asc(artworkApprovalEvents.recordedAt), asc(artworkApprovalEvents.id)).limit(cap),
      db.select({
        id: filmDeliveries.id, filmSupplyOrderId: filmDeliveries.filmSupplyOrderId, filmSupplyOrderLineId: filmDeliveries.filmSupplyOrderLineId,
        unit: filmDeliveries.unit, deliveredQuantity: filmDeliveries.deliveredQuantity, deliverySequence: filmDeliveries.deliverySequence,
        deliveredAt: filmDeliveries.deliveredAt, note: filmDeliveries.note, createdAt: filmDeliveries.createdAt
      }).from(filmDeliveries)
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmDeliveries.filmSupplyOrderId))
        .where(live(filmSupplyOrders)).orderBy(asc(filmDeliveries.createdAt), asc(filmDeliveries.id)).limit(cap),
      db.select({
        id: fillingDeliveries.id, fillingOrderId: fillingDeliveries.fillingOrderId, fillingOrderLineId: fillingDeliveries.fillingOrderLineId,
        unit: fillingDeliveries.unit, deliveredQuantity: fillingDeliveries.deliveredQuantity, deliverySequence: fillingDeliveries.deliverySequence,
        deliveredAt: fillingDeliveries.deliveredAt, note: fillingDeliveries.note, createdAt: fillingDeliveries.createdAt
      }).from(fillingDeliveries)
        .innerJoin(fillingOrders, eq(fillingOrders.id, fillingDeliveries.fillingOrderId))
        .where(and(eq(fillingOrders.projectId, projectId), isNull(fillingOrders.deletedAt)))
        .orderBy(asc(fillingDeliveries.createdAt), asc(fillingDeliveries.id)).limit(cap),
      db.select({
        id: deliveryConfirmations.id, deliveryKind: deliveryConfirmations.deliveryKind, filmDeliveryId: deliveryConfirmations.filmDeliveryId,
        fillingDeliveryId: deliveryConfirmations.fillingDeliveryId, evidenceDocumentVersionId: deliveryConfirmations.evidenceDocumentVersionId,
        confirmedAt: deliveryConfirmations.confirmedAt
      }).from(deliveryConfirmations)
        .leftJoin(filmDeliveries, eq(filmDeliveries.id, deliveryConfirmations.filmDeliveryId))
        .leftJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmDeliveries.filmSupplyOrderId))
        .leftJoin(fillingDeliveries, eq(fillingDeliveries.id, deliveryConfirmations.fillingDeliveryId))
        .leftJoin(fillingOrders, eq(fillingOrders.id, fillingDeliveries.fillingOrderId))
        .where(sql`(${filmSupplyOrders.projectId} = ${projectId} and ${filmSupplyOrders.deletedAt} is null)
          or (${fillingOrders.projectId} = ${projectId} and ${fillingOrders.deletedAt} is null)`)
        .orderBy(asc(deliveryConfirmations.confirmedAt), asc(deliveryConfirmations.id)).limit(cap),
      db.select({
        makerPoEventId: makerPoSendManualVerifications.makerPoEventId, result: makerPoSendManualVerifications.result,
        verifierName: makerPoSendManualVerifications.verifierName, verifiedAt: makerPoSendManualVerifications.verifiedAt,
        reasonNote: makerPoSendManualVerifications.reasonNote, recordedAt: makerPoSendManualVerifications.recordedAt,
        id: makerPoSendManualVerifications.id, actorId: users.id, actorName: users.displayName, actorRole: users.role
      }).from(makerPoSendManualVerifications)
        .innerJoin(makerPurchaseOrders, eq(makerPurchaseOrders.id, makerPoSendManualVerifications.makerPurchaseOrderId))
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, makerPurchaseOrders.filmSupplyOrderId))
        .leftJoin(users, eq(users.id, makerPoSendManualVerifications.recordedByUserId))
        .where(live(filmSupplyOrders)).orderBy(asc(makerPoSendManualVerifications.recordedAt), asc(makerPoSendManualVerifications.id)).limit(cap),
      // The newest commission-readiness evaluation: the table keeps the state, the audit row keeps `blocking`.
      db.select({ id: auditEvents.id, afterState: auditEvents.afterState, occurredAt: auditEvents.occurredAt })
        .from(auditEvents)
        .where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.entityType, 'commission_readiness'), eq(auditEvents.action, 'COMMISSION_READINESS_EVALUATED')))
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1),
      db.select({ id: auditEvents.id, entityId: auditEvents.entityId, afterState: auditEvents.afterState, occurredAt: auditEvents.occurredAt })
        .from(auditEvents)
        .where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.entityType, 'maker_po_event'), eq(auditEvents.action, 'MAKER_PO_CANCELLED')))
        .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id)).limit(cap)
    ]);

    const orders = take('film_supply_order', orderRows);
    // The three exception states (a hold and the two reviews) keep two facts only in the audit trail, so they are read
    // by entity id, two point reads at most for the whole project (never a window, never one read per order):
    //  - the state the order was in before it entered the exception (the web's `lastNormalStatus`: the newest
    //    transition into an exception state whose own `before` state was a normal one);
    //  - who put an order on hold and when (the newest transition into ON_HOLD).
    // The reason of a hold is the order row's own column.
    const EXCEPTION_STATES = ['ON_HOLD', 'CHANGE_REVIEW', 'CANCELLATION_REVIEW'];
    const exceptionIds = orders.filter((order) => EXCEPTION_STATES.includes(String(order.status))).map((order) => order.id);
    const heldIds = orders.filter((order) => String(order.status) === 'ON_HOLD').map((order) => order.id);
    const projectOrderTrail = (ids: string[]) => and(
      eq(auditEvents.projectId, projectId), eq(auditEvents.entityType, 'film_supply_order'), inArray(auditEvents.entityId, ids)
    );
    const [entryRows, holdRows] = await Promise.all([
      exceptionIds.length === 0 ? [] : db.selectDistinctOn([auditEvents.entityId], {
        entityId: auditEvents.entityId, beforeStatus: sql<string>`${auditEvents.beforeState}->>'status'`,
        afterStatus: sql<string>`${auditEvents.afterState}->>'status'`, occurredAt: auditEvents.occurredAt,
        actorId: users.id, actorName: users.displayName, actorRole: users.role
      }).from(auditEvents).leftJoin(users, eq(users.id, auditEvents.actorUserId))
        .where(and(
          projectOrderTrail(exceptionIds),
          sql`${auditEvents.afterState}->>'status' in ('ON_HOLD', 'CHANGE_REVIEW', 'CANCELLATION_REVIEW')`,
          sql`${auditEvents.beforeState}->>'status' is not null and ${auditEvents.beforeState}->>'status' not in ('ON_HOLD', 'CHANGE_REVIEW', 'CANCELLATION_REVIEW', 'CANCELLED')`
        ))
        .orderBy(auditEvents.entityId, desc(auditEvents.occurredAt), desc(auditEvents.id)),
      heldIds.length === 0 ? [] : db.selectDistinctOn([auditEvents.entityId], {
        entityId: auditEvents.entityId, occurredAt: auditEvents.occurredAt,
        actorId: users.id, actorName: users.displayName, actorRole: users.role
      }).from(auditEvents).leftJoin(users, eq(users.id, auditEvents.actorUserId))
        .where(and(projectOrderTrail(heldIds), sql`${auditEvents.afterState}->>'status' = 'ON_HOLD'`))
        .orderBy(auditEvents.entityId, desc(auditEvents.occurredAt), desc(auditEvents.id))
    ]);
    const heldBy = new Map(holdRows.map((row) => [row.entityId, row]));
    const enteredFrom = new Map(entryRows.map((row) => [row.entityId, row]));
    const lines = take('film_supply_order_line', lineRows);
    const fillings = take('filling_order', fillingRows);
    const fillingLines = take('filling_order_line', fillingLineRows);
    const pos = take('seven_purchase_order', poRows);
    const docs = take('document', documentRows);
    const versions = take('document_version', versionRows);
    const revisions = take('artwork_revision', revisionRows);
    const approvals = take('artwork_approval_event', approvalRows);
    const filmDeliveriesOut = take('film_delivery', filmDeliveryRows);
    const fillingDeliveriesOut = take('filling_delivery', fillingDeliveryRows);
    const confirmations = take('delivery_confirmation', confirmationRows);
    const decisions = take('maker_po_event', decisionRows);
    const cancels = take('maker_po_event', cancelRows);
    const pending: Pending[] = [];

    for (const order of orders) {
      pending.push(record('film_supply_order', 'FILM_SUPPLY_ORDER_CREATED', order.id, order.createdAt, {
        id: order.id, code: order.code, status: String(order.status), sevenPurchaseOrderId: order.sevenPurchaseOrderId,
        paymentTerms: order.paymentTerms, lineCount: order.lineCount
      }));
      // An order in an exception state also gets one transition record: `beforeState.status` is the state it left
      // (role-shaped like the audit row: `status` is on every role's allowlist), the hold reason is the row's own column.
      if (EXCEPTION_STATES.includes(String(order.status))) {
        const entered = enteredFrom.get(order.id);
        const heldRow = String(order.status) === 'ON_HOLD' ? heldBy.get(order.id) : undefined;
        const row = heldRow ?? entered;
        // With no audit row for the entry (old data written before the trail), the time and the person are NOT
        // recorded: the answer says so (occurredAt null, no actor) instead of lending the order's updated_at.
        const transition = record('film_supply_order', 'FILM_SUPPLY_ORDER_TRANSITIONED', order.id, row?.occurredAt ?? null,
          String(order.status) === 'ON_HOLD' ? { status: 'ON_HOLD', holdReason: order.holdReason } : { status: String(order.status) },
          row ? rowActor(row.actorId, row.actorName, row.actorRole) : null);
        if (entered?.beforeStatus) transition.row.beforeState = { status: entered.beforeStatus };
        pending.push(transition);
      }
    }
    for (const line of lines) {
      pending.push(record('film_supply_order_line', 'FILM_SUPPLY_ORDER_LINE_CREATED', line.id, line.createdAt, {
        id: line.id, filmSupplyOrderId: line.filmSupplyOrderId, lineNumber: line.lineNumber,
        description: line.description, orderedQuantity: line.orderedQuantity, unit: line.unit
      }));
    }
    for (const filling of fillings) {
      pending.push(record('filling_order', 'FILLING_ORDER_CREATED', filling.id, filling.createdAt, {
        id: filling.id, code: filling.code, lineCount: filling.lineCount
      }));
    }
    for (const line of fillingLines) {
      pending.push(record('filling_order_line', 'FILLING_ORDER_LINE_CREATED', line.id, line.createdAt, {
        id: line.id, fillingOrderId: line.fillingOrderId, lineNumber: line.lineNumber,
        description: line.description, orderedQuantity: line.orderedQuantity, unit: line.unit
      }));
    }
    for (const po of pos) {
      pending.push(record('seven_purchase_order', 'SEVEN_PO_CREATED', po.id, po.createdAt, {
        id: po.id, poNumber: po.poNumber, officialRegisteredAt: null
      }));
      if (po.officialRegisteredAt) {
        pending.push(record('seven_purchase_order', 'SEVEN_PO_OFFICIALLY_REGISTERED', po.id, po.officialRegisteredAt, {
          id: po.id, officialRegisteredAt: iso(po.officialRegisteredAt)
        }));
      }
      if (String(po.verificationStatus) !== 'unverified') {
        pending.push(record('seven_purchase_order', 'SEVEN_PO_VERIFICATION_RECORDED', po.id, po.verifiedAt ?? po.updatedAt, {
          id: po.id, verificationStatus: String(po.verificationStatus), reviewPending: po.reviewPending
        }));
      }
    }
    for (const doc of docs) {
      const actor = rowActor(doc.actorId, doc.actorName, doc.actorRole);
      pending.push(record('document', 'DOCUMENT_CREATED', doc.id, doc.createdAt, {
        id: doc.id, documentType: String(doc.documentType), issuerEntity: doc.issuerEntity, originalFilename: doc.originalFilename,
        note: doc.note, verificationStatus: 'unverified', verificationNote: null,
        sevenPurchaseOrderId: doc.sevenPurchaseOrderId, filmSupplyOrderId: doc.filmSupplyOrderId,
        makerPurchaseOrderId: doc.makerPurchaseOrderId, designKey: doc.designKey
      }, actor));
      if (doc.verifiedAt) {
        pending.push(record('document', 'DOCUMENT_VERIFICATION_RECORDED', doc.id, doc.verifiedAt, {
          verificationStatus: String(doc.verificationStatus), verificationNote: doc.verificationNote
        }));
      }
    }
    for (const version of versions) {
      pending.push(record('document_version', 'DOCUMENT_VERSION_UPLOADED', version.id, version.createdAt, {
        id: version.id, documentId: version.documentId, documentType: String(version.documentType), versionNumber: version.versionNumber,
        sha256: version.sha256, originalFilename: version.originalFilename
      }, rowActor(version.actorId, version.actorName, version.actorRole)));
    }
    // A revision invalidated earlier approvals when any decision on an earlier revision of the same design
    // (same order) existed before it was registered — the rule the revision route applied when it wrote it.
    const revisionById = new Map(revisions.map((revision) => [revision.id, revision]));
    for (const revision of revisions) {
      const invalidatedApprovals = approvals.some((approval) => {
        const decided = revisionById.get(approval.artworkRevisionId);
        return decided !== undefined && decided.filmSupplyOrderId === revision.filmSupplyOrderId
          && decided.designKey === revision.designKey && approval.recordedAt < revision.createdAt;
      });
      pending.push(record('artwork_revision', 'ARTWORK_REVISION_REGISTERED', revision.id, revision.createdAt, {
        id: revision.id, filmSupplyOrderId: revision.filmSupplyOrderId, designKey: revision.designKey, revisionNo: revision.revisionNo,
        fileDocumentVersionId: revision.fileDocumentVersionId, note: revision.note, invalidatedApprovals
      }));
    }
    for (const approval of approvals) {
      pending.push(record('artwork_approval_event', 'ARTWORK_APPROVAL_RECORDED', approval.id, approval.recordedAt, {
        id: approval.id, artworkRevisionId: approval.artworkRevisionId, organization: String(approval.organization),
        decision: String(approval.decision), designKey: approval.designKey, revisionNo: approval.revisionNo,
        evidenceDocumentVersionId: approval.evidenceDocumentVersionId, evidenceSource: String(approval.evidenceSource),
        eventTime: iso(approval.eventTime)
      }));
    }
    for (const delivery of filmDeliveriesOut) {
      pending.push(record('film_delivery', 'FILM_DELIVERY_RECORDED', delivery.id, delivery.createdAt, {
        id: delivery.id, filmSupplyOrderId: delivery.filmSupplyOrderId, filmSupplyOrderLineId: delivery.filmSupplyOrderLineId,
        unit: String(delivery.unit), deliveredQuantity: delivery.deliveredQuantity, deliverySequence: delivery.deliverySequence,
        deliveredAt: iso(delivery.deliveredAt), note: delivery.note
      }));
    }
    for (const delivery of fillingDeliveriesOut) {
      pending.push(record('filling_delivery', 'FILLING_DELIVERY_RECORDED', delivery.id, delivery.createdAt, {
        id: delivery.id, fillingOrderId: delivery.fillingOrderId, fillingOrderLineId: delivery.fillingOrderLineId,
        unit: String(delivery.unit), deliveredQuantity: delivery.deliveredQuantity, deliverySequence: delivery.deliverySequence,
        deliveredAt: iso(delivery.deliveredAt), note: delivery.note
      }));
    }
    for (const confirmation of confirmations) {
      const film = confirmation.filmDeliveryId !== null;
      pending.push(record('delivery_confirmation', film ? 'FILM_DELIVERY_CONFIRMED' : 'FILLING_DELIVERY_CONFIRMED', confirmation.id, confirmation.confirmedAt, {
        id: confirmation.id, deliveryKind: String(confirmation.deliveryKind),
        deliveryId: film ? confirmation.filmDeliveryId : confirmation.fillingDeliveryId,
        ...(film ? { filmDeliveryId: confirmation.filmDeliveryId } : { fillingDeliveryId: confirmation.fillingDeliveryId }),
        evidenceDocumentVersionId: confirmation.evidenceDocumentVersionId
      }));
    }
    for (const decision of decisions) {
      pending.push(record('maker_po_event', 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED', decision.makerPoEventId, decision.recordedAt, {
        makerPoEventId: decision.makerPoEventId, result: decision.result, verifierName: decision.verifierName,
        verifiedAt: iso(decision.verifiedAt), reasonNote: decision.reasonNote
      }, rowActor(decision.actorId, decision.actorName, decision.actorRole)));
    }
    for (const cancel of cancels) {
      const flag = (cancel.afterState as Record<string, unknown> | null)?.newMakerPoRequiresCancellationAcknowledgement;
      if (typeof flag !== 'boolean') continue;
      pending.push(record('maker_po_event', 'MAKER_PO_CANCELLED', cancel.entityId, cancel.occurredAt, {
        newMakerPoRequiresCancellationAcknowledgement: flag
      }));
    }
    const readiness = readinessRows[0];
    if (readiness && readiness.afterState && typeof readiness.afterState === 'object') {
      const state = readiness.afterState as Record<string, unknown>;
      pending.push(record('commission_readiness', 'COMMISSION_READINESS_EVALUATED', projectId, readiness.occurredAt, {
        readinessState: state.readinessState, isReady: state.isReady, blocking: state.blocking
      }));
    }

    const events = buildAuditViewForRole(user.role, pending.map((entry) => entry.row));
    context.header('Cache-Control', 'private, no-store');
    return context.json({ projectId, limitPerType: RECORDS_PER_TYPE_LIMIT, truncated: [...new Set(truncated)], count: events.length, events });
  });
}
