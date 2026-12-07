import { boolean, check, date, foreignKey, index, integer, jsonb, numeric, pgEnum, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid, type AnyPgColumn } from 'drizzle-orm/pg-core';
import { relations, sql } from 'drizzle-orm';

/**
 * P2 policy P-2 adds 'auditor' (0031): read-only, separate from viewer. It sees
 * order codes, statuses, who approved what and when, and evidence metadata;
 * amounts and unit prices stay hidden (packages/core/src/authorization.ts).
 */
export const userRole = pgEnum('user_role', ['admin', 'staff', 'viewer', 'auditor']);
export const accountRole = pgEnum('account_role', ['end_customer', 'seven', 'maker']);
export const businessUnit = pgEnum('business_unit', ['F1']);
export const projectRoute = pgEnum('project_route', ['F1']);
export const projectStatus = pgEnum('project_status', ['DRAFT', 'ACTIVE', 'ARCHIVED']);

/**
 * M1 units vocabulary (design section 5). One shared enum keeps the vocabulary
 * in one place; per-table check constraints pin each table to a single domain
 * so film units (rolls/meters/sheets) and filling units (pods/pieces) can never
 * be mixed across the film/filling boundary.
 */
export const measureUnit = pgEnum('measure_unit', ['rolls', 'meters', 'sheets', 'pods', 'pieces']);

/**
 * M2 document intake vocabulary (design section 5.4). Seven document types cover
 * the F1 flow: the three input documents a PO is verified against, and the four
 * official artifacts whose registration requires a verified purchase order.
 */
export const documentType = pgEnum('document_type', [
  'seven_po',
  'filling_quote_seven',
  'film_quote_kanei',
  'proof',
  'approval_evidence',
  'send_evidence',
  'acceptance_evidence',
  // P2 R22 (0030): 「デザイン入稿データ」 — the design data handed in at step 4.
  // Not an official artifact; no gate reads it.
  'artwork_submission'
]);

/** Who the document claims to come from. Recorded, never inferred. */
export const issuerEntity = pgEnum('issuer_entity', ['seven', 'kanei', 'maker', 'customer_generated', 'unknown']);

/**
 * M3 dual-approval vocabulary (design section 5.7). The two organizations whose
 * approvals the artwork gate requires, the decisions they can record, and the
 * sources an approval evidence document may come from.
 */
export const approvalOrganization = pgEnum('approval_organization', ['customer', 'seven']);
export const approvalDecision = pgEnum('approval_decision', ['APPROVE', 'REVOKE']);
export const approvalEvidenceSource = pgEnum('approval_evidence_source', ['email', 'signed_document', 'other_verified']);

/**
 * Human verification result, kept separate from the content hash: a matching
 * hash only proves bytes are unchanged, never that a human confirmed the
 * document is authentic.
 */
export const verificationStatus = pgEnum('verification_status', ['unverified', 'verified', 'mismatch']);

/**
 * M4 maker purchase order vocabulary (design section 5.8). The maker PO is a
 * snapshot-first record: the paper the maker receives is frozen as bytes and a
 * hash, the CEO approves exactly that hash, and manual sending is proven by
 * evidence. DRAFT is the only status that has never been approved;
 * SNAPSHOT_VOIDED means the order data drifted away from the approved snapshot,
 * so the frozen paper no longer describes the real order and a fresh approval
 * is required.
 */
export const makerPurchaseOrderStatus = pgEnum('maker_purchase_order_status', [
  'DRAFT',
  'APPROVED_FOR_MANUAL_SEND',
  'SEND_UNVERIFIED',
  'MAKER_PO_SENT_MANUALLY',
  'MAKER_PO_ACCEPTED',
  'SNAPSHOT_VOIDED',
  // M8-HARDEN FIX B2: the replacement exit. Cancelling keeps the paper as
  // history (rows are never deleted) and frees the order for a new maker PO.
  'CANCELLED'
]);

/** Maker PO lifecycle events (design section 5.8). Append-only. */
export const makerPoEventType = pgEnum('maker_po_event_type', [
  'CEO_APPROVED',
  'SNAPSHOT_VOIDED',
  'SEND_EVIDENCE_REGISTERED',
  'ACCEPT_EVIDENCE_REGISTERED',
  'MAKER_PO_ACCEPT_RECORDED_PROVISIONAL',
  'SEND_REJECTED',
  // M8-HARDEN FIX B2: the append-only record of an explicit cancellation.
  'MAKER_PO_CANCELLED',
  // M8-HARDEN2 FIX 2: the representative's acknowledgement of a cancelled paper
  // whose send was proven — the only record that re-opens the ordering step.
  'MAKER_CANCELLATION_ACKNOWLEDGED'
]);

/**
 * Whether a maker PO event's external evidence passed server verification.
 * Events that carry no external evidence (a CEO approval, a snapshot void, a
 * refused send) stay UNVERIFIED by construction. M8-HARDEN FIX C1 adds
 * PENDING_MANUAL_VERIFICATION: the send evidence was read as an email and at
 * least one header check failed, so the event can never read VERIFIED until a
 * human records a manual verification of it.
 */
export const makerPoEventVerificationStatus = pgEnum('maker_po_event_verification_status', [
  'VERIFIED',
  'UNVERIFIED',
  'PENDING_MANUAL_VERIFICATION'
]);

export const filmSupplyOrderStatus = pgEnum('film_supply_order_status', [
  'DRAFT',
  'SEVEN_PO_VERIFIED',
  'ARTWORK_RECEIVED',
  'PROOF_READY',
  'APPROVAL_PENDING',
  'DUAL_APPROVED',
  'MAKER_PO_READY',
  'APPROVED_FOR_MANUAL_SEND',
  'MAKER_PO_SENT_MANUALLY',
  'MAKER_PO_ACCEPTED',
  'FILM_IN_PRODUCTION',
  'FILM_SHIPPED',
  'FILM_DELIVERED',
  'FILM_RECEIPT_ASSUMED_NO_ISSUE',
  'ON_HOLD',
  'CHANGE_REVIEW',
  'CANCELLATION_REVIEW',
  // Runtime enum value added by 0021. Kept here so schema and migrations agree;
  // older deployed code cannot render or transition closed film orders.
  'CANCELLED'
]);

/**
 * M5 delivery confirmation vocabulary (design sections 5.5 and 6.4). A delivery
 * row alone is a recorded fact, not a proven one: until a verified delivery
 * evidence document is bound to it, it stays pending confirmation and can never
 * escalate commission readiness (T-36).
 */
export const deliveryConfirmationKind = pgEnum('delivery_confirmation_kind', ['film', 'filling']);

/**
 * M5 commission readiness states (design section 6.4). MISSING_DATA means the
 * observed facts are incomplete; PENDING_VERIFICATION means deliveries exist
 * but their evidence is not confirmed; READY is the only state in which a
 * commission may be calculated.
 */
export const commissionReadinessState = pgEnum('commission_readiness_state', [
  'MISSING_DATA',
  'PENDING_VERIFICATION',
  'READY'
]);

export const users = pgTable('users', {
  id: uuid('id').primaryKey(),
  username: text('username').notNull().unique(),
  passwordHash: text('password_hash').notNull(),
  displayName: text('display_name').notNull(),
  role: userRole('role').notNull(),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  /**
   * P2 R29 (0029): the user's display language ('ja' | 'ja-ko' | 'ko'). Null =
   * not chosen; the screen keeps the role default.
   */
  displayLanguage: text('display_language')
}, (table) => [
  // 0031 compares as text so the enum value added in the same run is not used.
  check('users_role_valid', sql`(${table.role})::text in ('admin', 'staff', 'viewer', 'auditor')`),
  check('users_display_language_vocabulary', sql`${table.displayLanguage} is null or ${table.displayLanguage} in ('ja', 'ja-ko', 'ko')`),
  // p8/login-ci Q4 (0036): one login name whatever its letter case, over every row (soft-deleted too).
  uniqueIndex('users_username_lower_unique').on(sql`lower(${table.username})`)
]);

export const sessions = pgTable('sessions', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  tokenHash: text('token_hash').notNull().unique(),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
  revokedAt: timestamp('revoked_at', { withTimezone: true })
}, (table) => [
  index('sessions_user_id_idx').on(table.userId),
  index('sessions_expires_at_idx').on(table.expiresAt)
]);

export const accounts = pgTable('accounts', {
  id: uuid('id').primaryKey(),
  name: text('name').notNull(),
  role: accountRole('role').notNull(),
  externalCode: text('external_code').unique(),
  contactEmail: text('contact_email'),
  // P7: the customer's postal code, address and telephone (all optional; the representative reads and writes them).
  postalCode: text('postal_code'),
  address: text('address'),
  phone: text('phone'),
  isActive: boolean('is_active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true })
}, (table) => [
  check('accounts_postal_code_shape', sql`${table.postalCode} is null or ${table.postalCode} ~ '^[0-9]{3}-[0-9]{4}$'`),
  check('accounts_address_length', sql`${table.address} is null or char_length(${table.address}) between 1 and 300`),
  check('accounts_phone_length', sql`${table.phone} is null or char_length(${table.phone}) between 6 and 20`),
  unique('accounts_active_role_name_unique').on(table.name, table.role),
  // p8/login-ci Q5 (0036): one partner name per role whatever its full-width / half-width form (NFKC), every row.
  uniqueIndex('accounts_role_name_nfkc_unique').on(table.role, sql`normalize(${table.name}, NFKC)`),
  index('accounts_role_idx').on(table.role)
]);

export const projects = pgTable('projects', {
  id: uuid('id').primaryKey(),
  code: text('code').notNull().unique(),
  name: text('name').notNull(),
  businessUnit: businessUnit('business_unit').notNull(),
  route: projectRoute('route').notNull(),
  leadSource: text('lead_source').notNull(),
  status: projectStatus('status').notNull().default('DRAFT'),
  endCustomerAccountId: uuid('end_customer_account_id').notNull().references(() => accounts.id),
  sevenAccountId: uuid('seven_account_id').notNull().references(() => accounts.id),
  makerAccountId: uuid('maker_account_id').notNull().references(() => accounts.id),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true })
}, (table) => [
  check('projects_f1_only', sql`${table.route} = 'F1' and ${table.businessUnit} = 'F1' and ${table.leadSource} = 'KANEI'`),
  check('projects_required_accounts_distinct', sql`${table.endCustomerAccountId} <> ${table.sevenAccountId} and ${table.endCustomerAccountId} <> ${table.makerAccountId} and ${table.sevenAccountId} <> ${table.makerAccountId}`),
  index('projects_business_route_idx').on(table.businessUnit, table.route),
  index('projects_created_by_idx').on(table.createdByUserId)
]);

export const auditEvents = pgTable('audit_events', {
  id: uuid('id').primaryKey(),
  // Project the audited entity belongs to, stamped by the write side. Rows from
  // before migration 0013 stay null; the append-only triggers keep them that way.
  projectId: uuid('project_id'),
  actorUserId: uuid('actor_user_id').references(() => users.id),
  action: text('action').notNull(),
  entityType: text('entity_type').notNull(),
  entityId: text('entity_id').notNull(),
  beforeState: jsonb('before_state'),
  afterState: jsonb('after_state'),
  occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
  requestMetadata: jsonb('request_metadata')
}, (table) => [
  index('audit_events_entity_idx').on(table.entityType, table.entityId),
  index('audit_events_actor_idx').on(table.actorUserId),
  index('audit_events_project_idx').on(table.projectId)
]);

export const usersRelations = relations(users, ({ many }) => ({
  sessions: many(sessions)
}));

export const sessionsRelations = relations(sessions, ({ one }) => ({
  user: one(users, { fields: [sessions.userId], references: [users.id] })
}));

export const projectsRelations = relations(projects, ({ one }) => ({
  endCustomerAccount: one(accounts, { fields: [projects.endCustomerAccountId], references: [accounts.id] }),
  sevenAccount: one(accounts, { fields: [projects.sevenAccountId], references: [accounts.id] }),
  makerAccount: one(accounts, { fields: [projects.makerAccountId], references: [accounts.id] }),
  createdBy: one(users, { fields: [projects.createdByUserId], references: [users.id] })
}));

export const projectAssignments = pgTable('project_assignments', {
  id: uuid('id').primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  projectId: uuid('project_id').notNull().references(() => projects.id, { onDelete: 'cascade' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  unique('project_assignments_user_project_unique').on(table.userId, table.projectId),
  index('project_assignments_project_idx').on(table.projectId)
]);

/**
 * M1 transaction structure (design section 5).
 *
 * Date separation rule (design section 5.6): original_received_at is reference
 * data about a paper document arriving; official_registered_at is the moment
 * the seven purchase order became an official record. Every gate check reads
 * official_registered_at only — original_received_at must never satisfy a gate.
 *
 * M2: a document uploaded before a verified PO lands here, and the row is
 * append-only (migration 0005): original_received_at is immutable reference
 * data.
 */
export const preOrderReferences = pgTable('pre_order_references', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id),
  referenceCode: text('reference_code').notNull().unique(),
  note: text('note'),
  originalReceivedAt: timestamp('original_received_at', { withTimezone: true }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  index('pre_order_references_project_idx').on(table.projectId)
]);

export const sevenPurchaseOrders = pgTable('seven_purchase_orders', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id),
  poNumber: text('po_number').notNull().unique(),
  preOrderReferenceId: uuid('pre_order_reference_id').references(() => preOrderReferences.id),
  originalReceivedAt: timestamp('original_received_at', { withTimezone: true }),
  officialRegisteredAt: timestamp('official_registered_at', { withTimezone: true }),
  promotedAt: timestamp('promoted_at', { withTimezone: true }),
  promotedByUserId: uuid('promoted_by_user_id').references(() => users.id),
  /**
   * M2 authenticity checklist result (design section 5.10). verificationStatus
   * is only ever written by the checklist submission endpoint from a human
   * record; it is never estimated from document metadata. A quote-vs-PO
   * mismatch stores reviewPending=true and keeps every precedence gate closed.
   */
  verificationStatus: verificationStatus('verification_status').notNull().default('unverified'),
  verifiedByUserId: uuid('verified_by_user_id').references(() => users.id),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verificationNote: text('verification_note'),
  authenticityChecklist: jsonb('authenticity_checklist'),
  reviewPending: boolean('review_pending').notNull().default(false),
  reviewNote: text('review_note'),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('seven_purchase_orders_promotion_fields_pair', sql`(${table.promotedAt} is null) = (${table.promotedByUserId} is null)`),
  check('seven_purchase_orders_verification_fields_pair', sql`(${table.verificationStatus} = 'unverified' and ${table.verifiedAt} is null and ${table.verifiedByUserId} is null) or (${table.verificationStatus} in ('verified', 'mismatch') and ${table.verifiedAt} is not null and ${table.verifiedByUserId} is not null)`),
  check('seven_purchase_orders_review_pending_has_note', sql`${table.reviewPending} = false or ${table.reviewNote} is not null`),
  index('seven_purchase_orders_project_idx').on(table.projectId),
  index('seven_purchase_orders_verification_status_idx').on(table.verificationStatus)
]);

export const filmSupplyOrders = pgTable('film_supply_orders', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id),
  code: text('code').notNull().unique(),
  status: filmSupplyOrderStatus('status').notNull().default('DRAFT'),
  sevenPurchaseOrderId: uuid('seven_purchase_order_id').references(() => sevenPurchaseOrders.id),
  /**
   * M7-SEC3 FIX 3: the G6 payment gate (design "G6 결제 조건"). The
   * transaction terms are recorded while the order is a draft and are read by
   * the maker purchase order approval: 'undetermined' (and null, the
   * pre-migration state) closes the gate, 'prepaid' and 'on_delivery' open it.
   */
  paymentTerms: text('payment_terms').default('undetermined'),
  /**
   * M8-OPERATOR FIX 3: the moment a human confirmed the money actually arrived
   * (入金確認・檢証). Nullable and written by no code path today on purpose:
   * recording paymentTerms='prepaid' is a *term*, not a confirmation, so the
   * only writer is the explicit confirmation action that does not exist yet.
   * Every reader must treat null as "not confirmed" and never derive it from
   * the term or from the maker PO chain.
   */
  paymentConfirmedAt: timestamp('payment_confirmed_at', { withTimezone: true }),
  holdReason: text('hold_reason'),
  exceptionNote: text('exception_note'),
  /**
   * M5 manual receipt assumption (design sections 5.5 and 13 item 1). Written
   * only by the recording action with a required note; nothing schedules or
   * derives it. The three columns are one pair-plus-note unit: the timestamp
   * exists exactly when the recorder and the note exist.
   */
  receiptAssumedAt: timestamp('receipt_assumed_at', { withTimezone: true }),
  receiptAssumedByUserId: uuid('receipt_assumed_by_user_id').references(() => users.id),
  receiptAssumedNote: text('receipt_assumed_note'),
  /** P2 R30 (0025): 希望納期 — the date the customer asked for. Calendar date, null = not recorded. */
  requestedDeliveryDate: date('requested_delivery_date', { mode: 'string' }),
  /** P2 R30 (0025): 納品予定日 — the date the maker committed to. Null = not recorded. */
  plannedDeliveryDate: date('planned_delivery_date', { mode: 'string' }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true })
}, (table) => [
  index('film_supply_orders_project_idx').on(table.projectId),
  index('film_supply_orders_requested_delivery_date_idx').on(table.requestedDeliveryDate)
    .where(sql`${table.requestedDeliveryDate} is not null and ${table.deletedAt} is null`),
  index('film_supply_orders_status_idx').on(table.status),
  // The assumption stamp is a pair: who recorded it and when are written together.
  check('film_supply_orders_receipt_assumption_pair', sql`(${table.receiptAssumedAt} is null) = (${table.receiptAssumedByUserId} is null)`),
  // An assumed receipt always says why (required note on the recording action).
  check('film_supply_orders_receipt_assumption_note', sql`${table.receiptAssumedAt} is null or length(btrim(${table.receiptAssumedNote})) > 0`),
  // M7-SEC3 FIX 3: the G6 vocabulary is a database constraint, so nothing
  // outside the API can write a term the payment gate does not understand.
  check('film_supply_orders_payment_terms_vocabulary', sql`${table.paymentTerms} is null or ${table.paymentTerms} in ('prepaid', 'on_delivery', 'undetermined')`)
]);

/**
 * M2 document intake (design section 5.4). A documents row is the logical
 * document inside one project; its bytes live in append-only document_versions.
 * originalFilename is display metadata only — the storage path is generated by
 * the server and never derived from it.
 */
export const documents = pgTable('documents', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id),
  documentType: documentType('document_type').notNull(),
  issuerEntity: issuerEntity('issuer_entity').notNull(),
  originalFilename: text('original_filename').notNull(),
  note: text('note'),
  preOrderReferenceId: uuid('pre_order_reference_id').references(() => preOrderReferences.id),
  sevenPurchaseOrderId: uuid('seven_purchase_order_id').references(() => sevenPurchaseOrders.id),
  /**
   * M3 artwork binding: an optional record of which film supply order and
   * design a document belongs to. Approval evidence must carry this binding so
   * an approval can never cite paperwork of another order, design or company
   * (T-35). Null for documents uploaded outside the artwork flow.
   */
  filmSupplyOrderId: uuid('film_supply_order_id').references(() => filmSupplyOrders.id),
  /**
   * M8-HARDEN FIX B2: the maker PO this document was uploaded for. Acceptance
   * evidence closes one exact paper, so its binding names that paper — an order
   * can hold a cancelled and a live maker PO, and the two must never be closed
   * by the same document. Null for every other document type.
   */
  makerPurchaseOrderId: uuid('maker_purchase_order_id').references(() => makerPurchaseOrders.id),
  designKey: text('design_key'),
  // Human verification of the document itself, deliberately separate from the
  // content hash recorded on document_versions.
  verificationStatus: verificationStatus('verification_status').notNull().default('unverified'),
  verifiedByUserId: uuid('verified_by_user_id').references(() => users.id),
  verifiedAt: timestamp('verified_at', { withTimezone: true }),
  verificationNote: text('verification_note'),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  // One logical document per (project, type, issuer, filename): re-uploading the
  // same bytes lands on this row again instead of creating a duplicate.
  unique('documents_project_type_issuer_filename_unique').on(
    table.projectId,
    table.documentType,
    table.issuerEntity,
    table.originalFilename
  ),
  // Official artifacts are downstream of a purchase order; input documents
  // (the quotes and the PO itself) are not.
  check('documents_official_artifact_requires_po', sql`${table.documentType} in ('seven_po', 'filling_quote_seven', 'film_quote_kanei') or ${table.sevenPurchaseOrderId} is not null`),
  check('documents_verification_fields_pair', sql`(${table.verificationStatus} = 'unverified' and ${table.verifiedAt} is null and ${table.verifiedByUserId} is null) or (${table.verificationStatus} in ('verified', 'mismatch') and ${table.verifiedAt} is not null and ${table.verifiedByUserId} is not null)`),
  // The artwork binding is a pair: a document is bound to a design only through
  // an order, never to a design on its own. M4 widens the order linkage for
  // order-level evidence: send and acceptance evidence is about the whole maker
  // paper, so it carries the order without naming a design.
  check('documents_artwork_binding_pair', sql`(${table.filmSupplyOrderId} is null and ${table.designKey} is null) or (${table.filmSupplyOrderId} is not null and ${table.designKey} is not null) or (${table.filmSupplyOrderId} is not null and ${table.designKey} is null)`),
  index('documents_project_idx').on(table.projectId),
  index('documents_type_idx').on(table.documentType),
  index('documents_seven_purchase_order_idx').on(table.sevenPurchaseOrderId),
  index('documents_pre_order_reference_idx').on(table.preOrderReferenceId),
  index('documents_film_supply_order_idx').on(table.filmSupplyOrderId),
  index('documents_maker_purchase_order_idx').on(table.makerPurchaseOrderId)
]);

/**
 * One row per distinct byte content uploaded to a document. sha256 is computed
 * by the server from the received bytes and never trusted from the client;
 * storagePath is a server-generated randomized path inside the private storage
 * folder. Rows are append-only (migration 0005): a recorded version is never
 * rewritten, and the same bytes re-uploaded to the same document resolve to the
 * existing row (T-27).
 */
export const documentVersions = pgTable('document_versions', {
  id: uuid('id').primaryKey(),
  documentId: uuid('document_id').notNull().references(() => documents.id, { onDelete: 'cascade' }),
  versionNumber: integer('version_number').notNull(),
  sha256: text('sha256').notNull(),
  byteSize: integer('byte_size').notNull(),
  storagePath: text('storage_path').notNull(),
  originalFilename: text('original_filename').notNull(),
  declaredMimeType: text('declared_mime_type').notNull(),
  detectedMimeType: text('detected_mime_type'),
  sizeCheckPassed: boolean('size_check_passed').notNull(),
  typeCheckPassed: boolean('type_check_passed').notNull(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  unique('document_versions_document_version_unique').on(table.documentId, table.versionNumber),
  // Idempotency key for re-uploads within one document (T-27).
  unique('document_versions_document_sha256_unique').on(table.documentId, table.sha256),
  // Lookup for sharing one physical file across projects (T-26).
  index('document_versions_sha256_idx').on(table.sha256),
  index('document_versions_document_idx').on(table.documentId),
  check('document_versions_sha256_format', sql`${table.sha256} ~ '^[0-9a-f]{64}$'`),
  check('document_versions_byte_size_positive', sql`${table.byteSize} > 0`),
  // Only uploads that passed both server-side checks are ever persisted.
  check('document_versions_checks_passed', sql`${table.sizeCheckPassed} = true and ${table.typeCheckPassed} = true`)
]);

/**
 * M3 proof revisions (design section 5.7). One row per registered revision of
 * one design of one film supply order. revision_no is unique per
 * (order, design_key) and never reused; the artwork file itself is an
 * append-only document_versions row, so a revision's bytes are immutable and
 * its sha256 is the revision hash every approval is bound to.
 */
export const artworkRevisions = pgTable('artwork_revisions', {
  id: uuid('id').primaryKey(),
  filmSupplyOrderId: uuid('film_supply_order_id').notNull().references(() => filmSupplyOrders.id, { onDelete: 'cascade' }),
  designKey: text('design_key').notNull(),
  revisionNo: integer('revision_no').notNull(),
  fileDocumentVersionId: uuid('file_document_version_id').notNull().references(() => documentVersions.id),
  lotMarking: text('lot_marking'),
  note: text('note'),
  /**
   * R1-9 / T-28: a superseding revision is a controlled change request, not
   * just new bytes. These columns are all null together for legacy revisions
   * and first revisions; the API requires all of them whenever the revision
   * enters CHANGE_REVIEW. The evidence names the external request; the impact
   * and actual-cost facts are explicit and zero is never inferred.
   */
  changeRequestedOrganization: approvalOrganization('change_requested_organization'),
  changeReason: text('change_reason'),
  changeEvidenceDocumentVersionId: uuid('change_evidence_document_version_id')
    .references(() => documentVersions.id),
  impactSchedule: text('impact_schedule'),
  impactQuantity: numeric('impact_quantity', { precision: 14, scale: 3 }),
  impactAmount: numeric('impact_amount', { precision: 14, scale: 2 }),
  actualCost: numeric('actual_cost', { precision: 14, scale: 2 }),
  printedChangeApprovedByUserId: uuid('printed_change_approved_by_user_id')
    .references(() => users.id),
  printedChangeApprovedAt: timestamp('printed_change_approved_at', { withTimezone: true }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  unique('artwork_revisions_order_design_revision_unique').on(table.filmSupplyOrderId, table.designKey, table.revisionNo),
  index('artwork_revisions_order_design_idx').on(table.filmSupplyOrderId, table.designKey),
  index('artwork_revisions_file_version_idx').on(table.fileDocumentVersionId),
  check('artwork_revisions_revision_no_positive', sql`${table.revisionNo} > 0`),
  check('artwork_revisions_design_key_not_blank', sql`length(btrim(${table.designKey})) > 0`),
  check('artwork_revisions_change_request_fields_pair', sql`(
    ${table.changeRequestedOrganization} is null and ${table.changeReason} is null
    and ${table.changeEvidenceDocumentVersionId} is null and ${table.impactSchedule} is null
    and ${table.impactQuantity} is null and ${table.impactAmount} is null
    and ${table.actualCost} is null
  ) or (
    ${table.changeRequestedOrganization} is not null and ${table.changeReason} is not null
    and ${table.changeEvidenceDocumentVersionId} is not null and ${table.impactSchedule} is not null
    and ${table.impactQuantity} is not null and ${table.impactAmount} is not null
    and ${table.actualCost} is not null
  )`),
  check('artwork_revisions_change_reason_not_blank', sql`${table.changeReason} is null or length(btrim(${table.changeReason})) > 0`),
  check('artwork_revisions_lot_change_marking_required', sql`${table.changeRequestedOrganization} is null or (${table.lotMarking} is not null and length(btrim(${table.lotMarking})) > 0)`),
  check('artwork_revisions_impact_schedule_not_blank', sql`${table.impactSchedule} is null or length(btrim(${table.impactSchedule})) > 0`),
  check('artwork_revisions_impact_quantity_nonnegative', sql`${table.impactQuantity} is null or ${table.impactQuantity} >= 0`),
  check('artwork_revisions_impact_amount_nonnegative', sql`${table.impactAmount} is null or ${table.impactAmount} >= 0`),
  check('artwork_revisions_actual_cost_nonnegative', sql`${table.actualCost} is null or ${table.actualCost} >= 0`),
  check('artwork_revisions_printed_change_approval_pair', sql`(${table.printedChangeApprovedAt} is null) = (${table.printedChangeApprovedByUserId} is null)`)
]);

/**
 * M3 approval events (design section 5.7). Append-only (migration 0007): an
 * approval is an external fact recorded by an internal user — recorded_by is
 * always that internal recorder, never the external approver, whose identity is
 * only ever recorded as text. approved_file_sha256 is the exact revision hash
 * the decision was about, so a decision can never silently attach to different
 * bytes. Corrections and withdrawals are new REVOKE or superseding APPROVE
 * events; UPDATE and DELETE are rejected by trigger (T-12).
 */
export const artworkApprovalEvents = pgTable('artwork_approval_events', {
  id: uuid('id').primaryKey(),
  artworkRevisionId: uuid('artwork_revision_id').notNull().references(() => artworkRevisions.id),
  organization: approvalOrganization('organization').notNull(),
  decision: approvalDecision('decision').notNull(),
  externalApproverName: text('external_approver_name'),
  externalApproverOrg: text('external_approver_org'),
  recordedByUserId: uuid('recorded_by_user_id').notNull().references(() => users.id),
  evidenceDocumentVersionId: uuid('evidence_document_version_id').notNull().references(() => documentVersions.id),
  /**
   * M7 security fix S2: the per-organization identifier of the approval message
   * or signature segment (a message id, a signature block hash). Two
   * organizations may cite the same file version; only this identifier tells
   * their two decisions apart, so it must never repeat across organizations on
   * one revision. Nullable because the rows written before migration 0014 have
   * no identifier.
   */
  evidenceIdentifier: text('evidence_identifier'),
  /**
   * M8-OPERATOR FIX 4: what the identifier check did with the cited evidence.
   * 'verified_in_document' — found in the stored text; 'pending_manual_verification'
   * — binary evidence (PDF/image) whose identifier a human must confirm, which
   * never completes the dual approval on its own; 'not_applicable' — a decision
   * (REVOKE) that never contributes to an approval. Null for the rows written
   * before this column existed; null reads as checked-and-counted, the pre-M8
   * behaviour, so history is not retroactively invalidated.
   */
  evidenceIdentifierStatus: text('evidence_identifier_status'),
  evidenceSource: approvalEvidenceSource('evidence_source').notNull(),
  approvedFileSha256: text('approved_file_sha256').notNull(),
  /** When the external organization actually decided; recorded_at is when we wrote it down. */
  eventTime: timestamp('event_time', { withTimezone: true }).notNull(),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow(),
  supersedesEventId: uuid('supersedes_event_id').references((): AnyPgColumn => artworkApprovalEvents.id)
}, (table) => [
  check('artwork_approval_events_sha256_format', sql`${table.approvedFileSha256} ~ '^[0-9a-f]{64}$'`),
  // M8-OPERATOR FIX 4: the identifier status is a closed vocabulary, so nothing
  // outside the API can mark an approval as verified by hand.
  check('artwork_approval_events_evidence_identifier_status_vocabulary', sql`${table.evidenceIdentifierStatus} is null or ${table.evidenceIdentifierStatus} in ('verified_in_document', 'pending_manual_verification', 'not_applicable')`),
  index('artwork_approval_events_revision_idx').on(table.artworkRevisionId),
  index('artwork_approval_events_organization_idx').on(table.organization),
  index('artwork_approval_events_supersedes_idx').on(table.supersedesEventId)
]);

/**
 * M8-OPER2 FIX 2: the manual verification of a PDF/image approval's evidence
 * identifier. Binary evidence can never prove a quoted identifier by substring
 * (M8-OPERATOR FIX 4), so its approval event is recorded with
 * evidence_identifier_status='pending_manual_verification' and stays out of the
 * dual-approval gate until a human — the representative only — records here what
 * they saw in the original evidence.
 *
 * This table is deliberately separate from artwork_approval_events: an approval
 * event is an external decision (organization, decision, revision hash), while
 * a verification is an internal human check OF that decision — reusing the
 * approval table would need sentinel organizations and decisions that mean
 * nothing. The record is append-only (migration 0017): a verification is never
 * edited or removed, a correction is a new row, and the latest one for the
 * approval event is the one the gate reads.
 */
export const evidenceManualVerifications = pgTable('evidence_manual_verifications', {
  id: uuid('id').primaryKey(),
  /** The pending approval event this verification is about (never rewritten). */
  approvalEventId: uuid('approval_event_id').notNull().references(() => artworkApprovalEvents.id),
  artworkRevisionId: uuid('artwork_revision_id').notNull().references(() => artworkRevisions.id),
  /** The evidence version the human looked at; must be the approval's own. */
  evidenceDocumentVersionId: uuid('evidence_document_version_id').notNull().references(() => documentVersions.id),
  /** The revision hash the verification is bound to; must equal the approval's. */
  approvedFileSha256: text('approved_file_sha256').notNull(),
  result: text('result').notNull(),
  /** Who performed the verification, as an explicit recorded fact. */
  verifierName: text('verifier_name').notNull(),
  /** When the human actually checked; recorded_at is when we wrote it down. */
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
  /** The basis of the decision: what in the evidence matched (or did not). */
  reasonNote: text('reason_note').notNull(),
  recordedByUserId: uuid('recorded_by_user_id').notNull().references(() => users.id),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('evidence_manual_verifications_result_vocabulary', sql`${table.result} in ('confirmed', 'rejected')`),
  check('evidence_manual_verifications_sha256_format', sql`${table.approvedFileSha256} ~ '^[0-9a-f]{64}$'`),
  check('evidence_manual_verifications_verifier_name_not_blank', sql`length(btrim(${table.verifierName})) > 0`),
  check('evidence_manual_verifications_reason_not_blank', sql`length(btrim(${table.reasonNote})) > 0`),
  index('evidence_manual_verifications_approval_event_idx').on(table.approvalEventId),
  index('evidence_manual_verifications_revision_idx').on(table.artworkRevisionId)
]);

export const filmSupplyOrderLines = pgTable('film_supply_order_lines', {
  id: uuid('id').primaryKey(),
  filmSupplyOrderId: uuid('film_supply_order_id').notNull().references(() => filmSupplyOrders.id, { onDelete: 'cascade' }),
  lineNumber: integer('line_number').notNull(),
  description: text('description').notNull(),
  orderedQuantity: numeric('ordered_quantity', { precision: 14, scale: 3 }).notNull(),
  unit: measureUnit('unit').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  unique('film_supply_order_lines_order_line_unique').on(table.filmSupplyOrderId, table.lineNumber),
  // FK target for deliveries: pins a delivery to (order, line, unit) in one constraint.
  unique('film_supply_order_lines_order_line_unit_unique').on(table.filmSupplyOrderId, table.id, table.unit),
  check('film_supply_order_lines_unit_is_film', sql`${table.unit} in ('rolls', 'meters', 'sheets')`),
  check('film_supply_order_lines_quantity_positive', sql`${table.orderedQuantity} > 0`),
  index('film_supply_order_lines_order_idx').on(table.filmSupplyOrderId)
]);

export const filmDeliveries = pgTable('film_deliveries', {
  id: uuid('id').primaryKey(),
  filmSupplyOrderId: uuid('film_supply_order_id').notNull(),
  filmSupplyOrderLineId: uuid('film_supply_order_line_id').notNull(),
  unit: measureUnit('unit').notNull(),
  deliveredQuantity: numeric('delivered_quantity', { precision: 14, scale: 3 }).notNull(),
  deliverySequence: integer('delivery_sequence').notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull(),
  carrierReference: text('carrier_reference'),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  // (order, line, unit) must match the referenced line exactly, so a delivery can
  // never disagree with its line about order or unit.
  foreignKey({
    name: 'film_deliveries_line_fk',
    columns: [table.filmSupplyOrderId, table.filmSupplyOrderLineId, table.unit],
    foreignColumns: [filmSupplyOrderLines.filmSupplyOrderId, filmSupplyOrderLines.id, filmSupplyOrderLines.unit]
  }),
  unique('film_deliveries_line_sequence_unique').on(table.filmSupplyOrderLineId, table.deliverySequence),
  check('film_deliveries_unit_is_film', sql`${table.unit} in ('rolls', 'meters', 'sheets')`),
  check('film_deliveries_quantity_positive', sql`${table.deliveredQuantity} > 0`),
  index('film_deliveries_order_idx').on(table.filmSupplyOrderId),
  index('film_deliveries_line_idx').on(table.filmSupplyOrderLineId)
]);

export const fillingOrders = pgTable('filling_orders', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().references(() => projects.id),
  code: text('code').notNull().unique(),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  deletedAt: timestamp('deleted_at', { withTimezone: true })
}, (table) => [
  index('filling_orders_project_idx').on(table.projectId)
]);

export const fillingOrderLines = pgTable('filling_order_lines', {
  id: uuid('id').primaryKey(),
  fillingOrderId: uuid('filling_order_id').notNull().references(() => fillingOrders.id, { onDelete: 'cascade' }),
  lineNumber: integer('line_number').notNull(),
  description: text('description').notNull(),
  orderedQuantity: numeric('ordered_quantity', { precision: 14, scale: 3 }).notNull(),
  unit: measureUnit('unit').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  unique('filling_order_lines_order_line_unique').on(table.fillingOrderId, table.lineNumber),
  unique('filling_order_lines_order_line_unit_unique').on(table.fillingOrderId, table.id, table.unit),
  check('filling_order_lines_unit_is_filling', sql`${table.unit} in ('pods', 'pieces')`),
  check('filling_order_lines_quantity_positive', sql`${table.orderedQuantity} > 0`),
  index('filling_order_lines_order_idx').on(table.fillingOrderId)
]);

export const fillingDeliveries = pgTable('filling_deliveries', {
  id: uuid('id').primaryKey(),
  fillingOrderId: uuid('filling_order_id').notNull(),
  fillingOrderLineId: uuid('filling_order_line_id').notNull(),
  unit: measureUnit('unit').notNull(),
  deliveredQuantity: numeric('delivered_quantity', { precision: 14, scale: 3 }).notNull(),
  deliverySequence: integer('delivery_sequence').notNull(),
  deliveredAt: timestamp('delivered_at', { withTimezone: true }).notNull(),
  carrierReference: text('carrier_reference'),
  note: text('note'),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  foreignKey({
    name: 'filling_deliveries_line_fk',
    columns: [table.fillingOrderId, table.fillingOrderLineId, table.unit],
    foreignColumns: [fillingOrderLines.fillingOrderId, fillingOrderLines.id, fillingOrderLines.unit]
  }),
  unique('filling_deliveries_line_sequence_unique').on(table.fillingOrderLineId, table.deliverySequence),
  check('filling_deliveries_unit_is_filling', sql`${table.unit} in ('pods', 'pieces')`),
  check('filling_deliveries_quantity_positive', sql`${table.deliveredQuantity} > 0`),
  index('filling_deliveries_order_idx').on(table.fillingOrderId),
  index('filling_deliveries_line_idx').on(table.fillingOrderLineId)
]);

/**
 * Commission readiness is written only by the explicit evaluate endpoint, never
 * as a side effect of a delivery: recording a film delivery must not create any
 * filling delivery or commission row (T-14). M5 (T-36) narrows what the
 * endpoint may observe: a delivery counts for readiness only once its verified
 * delivery evidence is bound, so readiness stays MISSING_DATA or
 * PENDING_VERIFICATION while deliveries are pending confirmation.
 */
export const commissionReadiness = pgTable('commission_readiness', {
  id: uuid('id').primaryKey(),
  projectId: uuid('project_id').notNull().unique().references(() => projects.id),
  filmDeliveryRecorded: boolean('film_delivery_recorded').notNull().default(false),
  fillingDeliveryRecorded: boolean('filling_delivery_recorded').notNull().default(false),
  sevenPoOfficiallyRegistered: boolean('seven_po_officially_registered').notNull().default(false),
  /** Every recorded film delivery is backed by verified delivery evidence. */
  filmDeliveryConfirmed: boolean('film_delivery_confirmed').notNull().default(false),
  /** Every recorded filling delivery is backed by verified delivery evidence. */
  fillingDeliveryConfirmed: boolean('filling_delivery_confirmed').notNull().default(false),
  /** The explicit readiness state; READY is the only commission-calculable one. */
  readinessState: commissionReadinessState('readiness_state').notNull().default('MISSING_DATA'),
  isReady: boolean('is_ready').notNull().default(false),
  readyAt: timestamp('ready_at', { withTimezone: true }),
  evaluatedAt: timestamp('evaluated_at', { withTimezone: true }).notNull(),
  evaluatedByUserId: uuid('evaluated_by_user_id').notNull().references(() => users.id),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('commission_readiness_ready_requires_ready_at', sql`(${table.isReady} = false) or (${table.readyAt} is not null)`),
  // The boolean flag and the state vocabulary agree with each other.
  check('commission_readiness_state_matches_is_ready', sql`(${table.readinessState} = 'READY') = (${table.isReady} = true)`)
]);

/**
 * M5 delivery confirmations (design sections 5.5 and 6.4). Deliveries are
 * append-only, so a confirmation is its own append-only row: one row binds one
 * verified evidence document version to one delivery, recording who confirmed
 * the receipt and when. Rows are never rewritten (migration 0012); readiness
 * evaluation reads them and writes nothing.
 */
export const deliveryConfirmations = pgTable('delivery_confirmations', {
  id: uuid('id').primaryKey(),
  /** Which side of the film/filling boundary this delivery belongs to. */
  deliveryKind: deliveryConfirmationKind('delivery_kind').notNull(),
  filmDeliveryId: uuid('film_delivery_id').references(() => filmDeliveries.id),
  fillingDeliveryId: uuid('filling_delivery_id').references(() => fillingDeliveries.id),
  evidenceDocumentVersionId: uuid('evidence_document_version_id').notNull().references(() => documentVersions.id),
  confirmedByUserId: uuid('confirmed_by_user_id').notNull().references(() => users.id),
  confirmedAt: timestamp('confirmed_at', { withTimezone: true }).notNull().defaultNow(),
  note: text('note')
}, (table) => [
  // Exactly one delivery is named, and it must be of the declared kind.
  check('delivery_confirmations_single_delivery', sql`(${table.deliveryKind} = 'film' and ${table.filmDeliveryId} is not null and ${table.fillingDeliveryId} is null) or (${table.deliveryKind} = 'filling' and ${table.filmDeliveryId} is null and ${table.fillingDeliveryId} is not null)`),
  unique('delivery_confirmations_film_delivery_unique').on(table.filmDeliveryId),
  unique('delivery_confirmations_filling_delivery_unique').on(table.fillingDeliveryId),
  index('delivery_confirmations_film_delivery_idx').on(table.filmDeliveryId),
  index('delivery_confirmations_filling_delivery_idx').on(table.fillingDeliveryId),
  index('delivery_confirmations_evidence_idx').on(table.evidenceDocumentVersionId)
]);

/**
 * M4 maker purchase orders (design section 5.8). A maker PO is the frozen
 * paper the F1 film maker receives: `snapshot` is the immutable JSON the maker
 * is sent (order, items with quantities, specs, artwork file hashes, amounts
 * and the recipient address) and `snapshot_sha256` is its server-computed
 * digest. The CEO approves exactly that digest; registering manual send
 * evidence recomputes the digest from current order data and refuses the send
 * (voiding the snapshot) when the two disagree. Status transitions are
 * server-enforced; the event history lives in the append-only maker_po_events.
 */
export const makerPurchaseOrders = pgTable('maker_purchase_orders', {
  id: uuid('id').primaryKey(),
  filmSupplyOrderId: uuid('film_supply_order_id').notNull().references(() => filmSupplyOrders.id, { onDelete: 'cascade' }),
  /**
   * Immutable snapshot content: order identity, items with quantities, specs,
   * artwork file hashes, amounts and the recipient address. Rewritten only by
   * a CEO approval, which re-freezes current order data and stamps its hash.
   */
  snapshot: jsonb('snapshot').notNull(),
  /** Server-computed sha256 over the canonical JSON of `snapshot`. Never a client value. */
  snapshotSha256: text('snapshot_sha256').notNull(),
  status: makerPurchaseOrderStatus('status').notNull().default('DRAFT'),
  ceoApprovedByUserId: uuid('ceo_approved_by_user_id').references(() => users.id),
  ceoApprovedAt: timestamp('ceo_approved_at', { withTimezone: true }),
  /**
   * M8-HARDEN FIX B2: soft-delete support for the one-active-paper rule. It is
   * null for every row the application writes — replacement is the explicit
   * CANCELLED status, never a deletion — and the partial unique index below
   * carries it so a future soft-delete path cannot revive the uniqueness hole.
   */
  deletedAt: timestamp('deleted_at', { withTimezone: true }),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('maker_purchase_orders_sha256_format', sql`${table.snapshotSha256} ~ '^[0-9a-f]{64}$'`),
  // The approval stamp is a pair: who approved and when are recorded together.
  check('maker_purchase_orders_ceo_approval_pair', sql`(${table.ceoApprovedAt} is null) = (${table.ceoApprovedByUserId} is null)`),
  // Every status except DRAFT and the replacement exit is only reachable
  // through a CEO approval; CANCELLED can be recorded on unapproved paper.
  check('maker_purchase_orders_status_requires_ceo_approval', sql`${table.status} in ('DRAFT', 'CANCELLED') or ${table.ceoApprovedAt} is not null`),
  // M8-HARDEN FIX B2: exactly one live maker PO per film order, enforced by the
  // database so two concurrent creates cannot both win (the API pre-check is
  // only the friendly path). Replacement paper is possible because the index
  // ignores rows that left the active set.
  uniqueIndex('maker_purchase_orders_active_order_unique')
    .on(table.filmSupplyOrderId)
    .where(sql`${table.deletedAt} is null and ${table.status} <> 'CANCELLED'`),
  index('maker_purchase_orders_order_idx').on(table.filmSupplyOrderId),
  index('maker_purchase_orders_status_idx').on(table.status)
]);

/**
 * M4 maker PO event log (design section 5.8). Append-only (migration 0010),
 * exactly like audit_events / deliveries / document_versions /
 * artwork_approval_events: a voided snapshot is a new SNAPSHOT_VOIDED event, a
 * refused send is a new SEND_REJECTED event, and UPDATE/DELETE are rejected by
 * trigger. Evidence columns (evidence_document_version_id, sender_address,
 * recipients, sent_at, attachment_hashes) record the manual-send facts as the
 * server verified them; verification_status says whether the evidence itself
 * passed verification (VERIFIED) or the event carries no verified external
 * evidence (UNVERIFIED — a sent_at-only registration, a CEO approval, a void
 * or a rejection).
 */
export const makerPoEvents = pgTable('maker_po_events', {
  id: uuid('id').primaryKey(),
  makerPurchaseOrderId: uuid('maker_purchase_order_id').notNull().references(() => makerPurchaseOrders.id, { onDelete: 'cascade' }),
  eventType: makerPoEventType('event_type').notNull(),
  /** The evidence document version this event is proven by, when one exists. */
  evidenceDocumentVersionId: uuid('evidence_document_version_id').references(() => documentVersions.id),
  senderAddress: text('sender_address'),
  /** Array of recipient addresses as proven by the send evidence. */
  recipients: jsonb('recipients'),
  /** When the maker actually received the mail, taken from the evidence. */
  sentAt: timestamp('sent_at', { withTimezone: true }),
  /** Array of sha256 hashes of the sent attachments, including the evidence itself. */
  attachmentHashes: jsonb('attachment_hashes'),
  verificationStatus: makerPoEventVerificationStatus('verification_status').notNull().default('UNVERIFIED'),
  /**
   * M8-HARDEN FIX C1: how the send evidence was verified. `eml_header_check`
   * names the original .eml of the production-order mail whose headers were
   * checked against the frozen paper; null on events written before the
   * evidence was content-verified (the legacy rows the audit lists) and on
   * events that carry no external evidence at all.
   */
  verificationMethod: text('verification_method'),
  /** Machine-readable check list of the EML verification (FIX C1). */
  verificationChecks: jsonb('verification_checks'),
  /** Why a PENDING_MANUAL_VERIFICATION event is waiting for a human (FIX C1/C2). */
  verificationNote: text('verification_note'),
  /**
   * M8-OPERATOR FIX 2: true only for a MAKER_PO_ACCEPT_RECORDED_PROVISIONAL
   * event — an acceptance a staff member wrote down that the representative has
   * not confirmed yet. A provisional event never moves the maker PO out of its
   * status and never satisfies the acceptance; only the admin acceptance
   * evidence does, and it names the provisional record that preceded it.
   */
  provisional: boolean('provisional').notNull().default(false),
  recordedByUserId: uuid('recorded_by_user_id').notNull().references(() => users.id),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  // A provisional event is exactly a provisional acceptance, nothing else.
  check('maker_po_events_provisional_pair', sql`${table.provisional} = false or ${table.eventType} = 'MAKER_PO_ACCEPT_RECORDED_PROVISIONAL'`),
  index('maker_po_events_po_idx').on(table.makerPurchaseOrderId),
  index('maker_po_events_type_idx').on(table.eventType),
  index('maker_po_events_evidence_idx').on(table.evidenceDocumentVersionId)
]);

/**
 * M8-HARDEN FIX C1: the representative's manual verification of a send event
 * whose evidence could not be auto-verified (verificationStatus
 * PENDING_MANUAL_VERIFICATION).
 *
 * Same shape and same rules as evidence_manual_verifications (migration 0017):
 * a separate append-only table rather than a new row in maker_po_events — a
 * maker PO event is an external fact about the paper (approval, send, void,
 * refusal), while this is an internal human check OF one send event, and the
 * event table's own vocabulary has no honest way to say "a human looked at
 * this". Storing the EML is not proof of delivery; this record is the only
 * place a delivery is asserted, always with the verifier's name, the time they
 * checked and the reason.
 */
export const makerPoSendManualVerifications = pgTable('maker_po_send_manual_verifications', {
  id: uuid('id').primaryKey(),
  /** The pending send event this verification is about (never rewritten). */
  makerPoEventId: uuid('maker_po_event_id').notNull().references(() => makerPoEvents.id),
  /** The paper the send event belongs to; must be the event's own. */
  makerPurchaseOrderId: uuid('maker_purchase_order_id').notNull().references(() => makerPurchaseOrders.id),
  result: text('result').notNull(),
  /** Who performed the verification, as an explicit recorded fact. */
  verifierName: text('verifier_name').notNull(),
  /** When the human actually checked; recorded_at is when we wrote it down. */
  verifiedAt: timestamp('verified_at', { withTimezone: true }).notNull(),
  /** The basis of the decision: what the human checked and concluded. */
  reasonNote: text('reason_note').notNull(),
  recordedByUserId: uuid('recorded_by_user_id').notNull().references(() => users.id),
  recordedAt: timestamp('recorded_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('maker_po_send_manual_verifications_result_vocabulary', sql`${table.result} in ('confirmed', 'rejected')`),
  check('maker_po_send_manual_verifications_verifier_name_not_blank', sql`length(btrim(${table.verifierName})) > 0`),
  check('maker_po_send_manual_verifications_reason_not_blank', sql`length(btrim(${table.reasonNote})) > 0`),
  index('maker_po_send_manual_verifications_event_idx').on(table.makerPoEventId),
  index('maker_po_send_manual_verifications_po_idx').on(table.makerPurchaseOrderId)
]);

export const filmSupplyOrdersRelations = relations(filmSupplyOrders, ({ many, one }) => ({
  lines: many(filmSupplyOrderLines),
  deliveries: many(filmDeliveries),
  makerPurchaseOrders: many(makerPurchaseOrders),
  project: one(projects, { fields: [filmSupplyOrders.projectId], references: [projects.id] }),
  sevenPurchaseOrder: one(sevenPurchaseOrders, { fields: [filmSupplyOrders.sevenPurchaseOrderId], references: [sevenPurchaseOrders.id] })
}));

export const makerPurchaseOrdersRelations = relations(makerPurchaseOrders, ({ many, one }) => ({
  events: many(makerPoEvents),
  filmSupplyOrder: one(filmSupplyOrders, { fields: [makerPurchaseOrders.filmSupplyOrderId], references: [filmSupplyOrders.id] }),
  ceoApprovedBy: one(users, { fields: [makerPurchaseOrders.ceoApprovedByUserId], references: [users.id] }),
  createdBy: one(users, { fields: [makerPurchaseOrders.createdByUserId], references: [users.id] }),
  sendManualVerifications: many(makerPoSendManualVerifications)
}));

export const makerPoEventsRelations = relations(makerPoEvents, ({ one }) => ({
  makerPurchaseOrder: one(makerPurchaseOrders, { fields: [makerPoEvents.makerPurchaseOrderId], references: [makerPurchaseOrders.id] }),
  evidenceDocumentVersion: one(documentVersions, { fields: [makerPoEvents.evidenceDocumentVersionId], references: [documentVersions.id] }),
  recordedBy: one(users, { fields: [makerPoEvents.recordedByUserId], references: [users.id] })
}));

export const documentsRelations = relations(documents, ({ many, one }) => ({
  versions: many(documentVersions),
  project: one(projects, { fields: [documents.projectId], references: [projects.id] }),
  preOrderReference: one(preOrderReferences, { fields: [documents.preOrderReferenceId], references: [preOrderReferences.id] }),
  sevenPurchaseOrder: one(sevenPurchaseOrders, { fields: [documents.sevenPurchaseOrderId], references: [sevenPurchaseOrders.id] })
}));

export const documentVersionsRelations = relations(documentVersions, ({ one }) => ({
  document: one(documents, { fields: [documentVersions.documentId], references: [documents.id] })
}));

export const artworkRevisionsRelations = relations(artworkRevisions, ({ many, one }) => ({
  approvalEvents: many(artworkApprovalEvents),
  filmSupplyOrder: one(filmSupplyOrders, { fields: [artworkRevisions.filmSupplyOrderId], references: [filmSupplyOrders.id] }),
  fileDocumentVersion: one(documentVersions, { fields: [artworkRevisions.fileDocumentVersionId], references: [documentVersions.id] })
}));

export const artworkApprovalEventsRelations = relations(artworkApprovalEvents, ({ one }) => ({
  revision: one(artworkRevisions, { fields: [artworkApprovalEvents.artworkRevisionId], references: [artworkRevisions.id] }),
  evidenceDocumentVersion: one(documentVersions, { fields: [artworkApprovalEvents.evidenceDocumentVersionId], references: [documentVersions.id] }),
  recordedBy: one(users, { fields: [artworkApprovalEvents.recordedByUserId], references: [users.id] })
}));

export const evidenceManualVerificationsRelations = relations(evidenceManualVerifications, ({ one }) => ({
  approvalEvent: one(artworkApprovalEvents, { fields: [evidenceManualVerifications.approvalEventId], references: [artworkApprovalEvents.id] }),
  revision: one(artworkRevisions, { fields: [evidenceManualVerifications.artworkRevisionId], references: [artworkRevisions.id] }),
  evidenceDocumentVersion: one(documentVersions, { fields: [evidenceManualVerifications.evidenceDocumentVersionId], references: [documentVersions.id] }),
  recordedBy: one(users, { fields: [evidenceManualVerifications.recordedByUserId], references: [users.id] })
}));

export const makerPoSendManualVerificationsRelations = relations(makerPoSendManualVerifications, ({ one }) => ({
  makerPoEvent: one(makerPoEvents, { fields: [makerPoSendManualVerifications.makerPoEventId], references: [makerPoEvents.id] }),
  makerPurchaseOrder: one(makerPurchaseOrders, { fields: [makerPoSendManualVerifications.makerPurchaseOrderId], references: [makerPurchaseOrders.id] }),
  recordedBy: one(users, { fields: [makerPoSendManualVerifications.recordedByUserId], references: [users.id] })
}));

export const fillingOrdersRelations = relations(fillingOrders, ({ many, one }) => ({
  lines: many(fillingOrderLines),
  deliveries: many(fillingDeliveries),
  project: one(projects, { fields: [fillingOrders.projectId], references: [projects.id] })
}));

export const deliveryConfirmationsRelations = relations(deliveryConfirmations, ({ one }) => ({
  filmDelivery: one(filmDeliveries, { fields: [deliveryConfirmations.filmDeliveryId], references: [filmDeliveries.id] }),
  fillingDelivery: one(fillingDeliveries, { fields: [deliveryConfirmations.fillingDeliveryId], references: [fillingDeliveries.id] }),
  evidenceDocumentVersion: one(documentVersions, { fields: [deliveryConfirmations.evidenceDocumentVersionId], references: [documentVersions.id] }),
  confirmedBy: one(users, { fields: [deliveryConfirmations.confirmedByUserId], references: [users.id] })
}));

/**
 * P2 R30 (0025): the セブン化学発注書 quantity and amount, one row per seven PO.
 * A separate table on purpose: every existing read of seven_purchase_orders
 * (some return the row to staff) stays free of amounts by construction. The
 * API writes and returns total_amount/currency to admin only.
 */
export const sevenPoOrderFacts = pgTable('seven_po_order_facts', {
  sevenPurchaseOrderId: uuid('seven_purchase_order_id').primaryKey()
    .references(() => sevenPurchaseOrders.id, { onDelete: 'cascade' }),
  orderedQuantity: numeric('ordered_quantity', { precision: 14, scale: 3 }),
  orderedUnit: measureUnit('ordered_unit'),
  totalAmount: numeric('total_amount', { precision: 14, scale: 2 }),
  currency: text('currency'),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  updatedByUserId: uuid('updated_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('seven_po_order_facts_quantity_pair', sql`(${table.orderedQuantity} is null) = (${table.orderedUnit} is null)`),
  check('seven_po_order_facts_quantity_positive', sql`${table.orderedQuantity} is null or ${table.orderedQuantity} > 0`),
  check('seven_po_order_facts_amount_pair', sql`(${table.totalAmount} is null) = (${table.currency} is null)`),
  check('seven_po_order_facts_amount_nonnegative', sql`${table.totalAmount} is null or ${table.totalAmount} >= 0`),
  check('seven_po_order_facts_currency_format', sql`${table.currency} is null or ${table.currency} ~ '^[A-Z]{3}$'`)
]);

/**
 * P2 R33 minimum (0026): the maker master's recipient mail addresses. The maker
 * is the accounts row with role 'maker'. Rows are deactivated, never deleted.
 */
export const makerRecipientAddresses = pgTable('maker_recipient_addresses', {
  id: uuid('id').primaryKey(),
  accountId: uuid('account_id').notNull().references(() => accounts.id, { onDelete: 'cascade' }),
  email: text('email').notNull(),
  label: text('label'),
  isDefault: boolean('is_default').notNull().default(false),
  isActive: boolean('is_active').notNull().default(true),
  createdByUserId: uuid('created_by_user_id').notNull().references(() => users.id),
  updatedByUserId: uuid('updated_by_user_id').notNull().references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('maker_recipient_addresses_email_format', sql`${table.email} ~ '^[^@[:space:]]+@[^@[:space:]]+\\.[^@[:space:]]+$' and length(${table.email}) <= 254`),
  check('maker_recipient_addresses_email_lowercase', sql`${table.email} = lower(${table.email})`),
  check('maker_recipient_addresses_label_length', sql`${table.label} is null or (length(btrim(${table.label})) > 0 and length(${table.label}) <= 100)`),
  check('maker_recipient_addresses_default_is_active', sql`${table.isDefault} = false or ${table.isActive} = true`),
  uniqueIndex('maker_recipient_addresses_account_email_unique').on(table.accountId, table.email),
  uniqueIndex('maker_recipient_addresses_one_default').on(table.accountId).where(sql`${table.isDefault} = true`)
]);

/**
 * P2 R05 (0027): durable Idempotency-Key answers, per (user, key), 24 hours.
 * Only the API reads it; see apps/api/src/idempotency.ts.
 */
export const idempotencyKeys = pgTable('idempotency_keys', {
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  idempotencyKey: text('idempotency_key').notNull(),
  fingerprint: text('fingerprint').notNull(),
  state: text('state').notNull(),
  responseStatus: smallint('response_status'),
  responseBody: text('response_body'),
  responseContentType: text('response_content_type'),
  leaseExpiresAt: timestamp('lease_expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  completedAt: timestamp('completed_at', { withTimezone: true }),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull()
}, (table) => [
  primaryKey({ name: 'idempotency_keys_pk', columns: [table.userId, table.idempotencyKey] }),
  check('idempotency_keys_key_format', sql`${table.idempotencyKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'`),
  check('idempotency_keys_state_vocabulary', sql`${table.state} in ('pending', 'completed')`),
  index('idempotency_keys_expires_at_idx').on(table.expiresAt)
]);

/**
 * P2 R32 (0028): the stored maker PO number MPO-{JST year}-{seq}, company-wide
 * per year. Assigned by the AFTER INSERT trigger on maker_purchase_orders under
 * the kanei:maker_po_display_number advisory lock; backfilled with P1's rank.
 */
export const makerPoDisplayNumbers = pgTable('maker_po_display_numbers', {
  makerPurchaseOrderId: uuid('maker_purchase_order_id').primaryKey()
    .references(() => makerPurchaseOrders.id, { onDelete: 'cascade' }),
  year: integer('year').notNull(),
  seq: integer('seq').notNull(),
  displayNumber: text('display_number').notNull(),
  assignedAt: timestamp('assigned_at', { withTimezone: true }).notNull().defaultNow()
}, (table) => [
  check('maker_po_display_numbers_year_range', sql`${table.year} between 2000 and 2999`),
  check('maker_po_display_numbers_seq_positive', sql`${table.seq} > 0`),
  uniqueIndex('maker_po_display_numbers_year_seq_unique').on(table.year, table.seq),
  uniqueIndex('maker_po_display_numbers_display_number_unique').on(table.displayNumber)
]);
