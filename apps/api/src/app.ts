import { Hono, type Context } from 'hono';
import type { AuditEntityType } from './audit-entity-types.js';
import { deleteCookie, setCookie } from 'hono/cookie';
import { randomBytes } from 'node:crypto';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { and, asc, desc, eq, gt, inArray, isNotNull, isNull, lt, ne, notInArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { expectedProjectMiddleware, ProjectArchivedError, ProjectLockBusyError, withProjectWriteGuard } from './project-context.js';
import { orderFactsViewForRole, parseCalendarDate, registerP2Routes } from './p2-routes.js';
import { registerP4Routes } from './p4-routes.js';
import { registerP5Routes } from './p5-routes.js';
import { registerUserRoutes } from './user-routes.js';
import { registerExportRoutes } from './export-routes.js';
import { registerSearchRoutes } from './search-routes.js';
import { registerRecordsRoutes } from './records-routes.js';
import { auditCursorFingerprint, decodeAuditCursor, encodeAuditCursor, type AuditCursor } from './audit-cursor.js';
import { decimalPlaces, hasMalformedUuidInput, hasUnsafePostgresText } from './input-validation.js';
import {
  buildMakerPoSnapshot,
  canPerform,
  canWriteSevenPoOfficialDate,
  classifyMakerPoCancellation,
  computeMakerPoSnapshotSha256,
  makerPoSnapshotWithoutApprovalEvidence,
  type MakerPoSnapshotApprovalEvidence,
  deriveOrderApprovalGate,
  evaluateApprovalEvidenceBinding,
  evaluateApprovalEvidenceIdentifierForBytes,
  evaluateCommissionReadiness,
  evaluateDeliveryEvidence,
  evaluateFilmReceiptClosure,
  filmReceiptClosureBasis,
  type FilmReceiptClosureBasis,
  evaluateMakerPoAcceptEvidence,
  evaluateMakerPoApproval,
  evaluateMakerPoCancellation,
  evaluateMakerPoCancellationAckGate,
  evaluateMakerPoCreationGate,
  evaluateMakerPoSendEvidence,
  evaluateMakerPoSendTransition,
  evaluateMakerPoSentAtCurrency,
  evaluatePaymentGate,
  evaluateCeoApprovalFacts,
  CEO_APPROVAL_FACT_MESSAGES,
  evaluateEvidenceSenderDomain,
  evidenceSenderDomainWarning,
  senderDomainRequiresManualVerification,
  senderManualCheckReason,
  parseStoredEvidenceSenderDomainCheck,
  approvalEvidenceSenderFacts,
  type EvidenceSenderDomainCheck,
  evaluateRevisionRegistrationGate,
  evaluateSevenPoChecklist,
  evaluateSevenPoPrecedenceGate,
  extractStoredEmlMessageId,
  evaluatePaymentTermsChange,
  PAYMENT_TERMS_ATTENTION_CLOSED_STATES,
  paymentTermsAttention,
  PAYMENT_TERMS_LABELS_JA,
  evaluateApprovalEvidenceIssuer,
  normalizedEvidenceText,
  TEXT_LIKE_EVIDENCE_MIME_TYPES,
  APPROVAL_ORGANIZATION_ISSUER,
  validateMakerPoAmounts,
  validateMakerPoRecipientAddress,
  UNIT_LABELS_JA,
  makerChainTransitionRefusal,
  normalizePaymentTerms,
  validatePaymentTermsInput,
  FILM_SUPPLY_ORDER_EXCEPTION_STATES,
  FILM_SUPPLY_ORDER_STATES,
  fillingDeliveryConfirmationState,
  hasApprovalHistoryForDesign,
  isArtworkBoundDocumentType,
  isCommissionCalculationAllowed,
  isExceptionFilmSupplyOrderState,
  isLegacyHoldReleaseTarget,
  isOfficialArtifactDocumentType,
  isOrderBoundSubmissionDocumentType,
  isFrozenFilmOrderStatus,
  isTerminalFilmSupplyOrderState,
  japaneseStatusSurface,
  resolveCancellationReview,
  toQuantityString,
  transitionFilmSupplyOrder,
  transitionMakerPurchaseOrder,
  validateApprovalDecision,
  validateApprovalEvidenceSource,
  validateApprovalOrganization,
  validateDocumentType,
  validateEvidenceVerificationResult,
  validateIssuerEntity,
  validateMakerPoStatus,
  validateProjectRoute,
  validateQuantity,
  validateUnit,
  type ApprovalEventView,
  type ApprovalOrganization,
  type ArtworkRevisionView,
  type EvidenceVerificationView,
  type DocumentType,
  type FilmSupplyOrderState,
  type FilmOrderStatus,
  type IssuerEntity,
  type MakerPoEvidenceDocument,
  type MakerPoSnapshot,
  type MakerPoSnapshotArtworkFile,
  type MakerPoSnapshotDeliveryTerms,
  type MeasureUnit,
  type NormalFilmSupplyOrderState,
  type PaymentTerms,
  type UnitDomain,
  type EvidenceIdentifierStatus,
  planAutoAdvance,
  isAutoOnlyManualTarget,
  MANUAL_NEXT_STEP,
  FILM_SUPPLY_ORDER_STATUS_LABELS,
  formatQuantityDisplay,
  formatAmountDisplay,
  makerPoDisplayNumber,
  jstYear,
  unitDisplayVocabulary,
  UNIT_SYMBOLS_JA,
  evaluateSelfVerification,
  QUANTITY_MAX,
  type AutoAdvanceFacts,
  type AutoAdvanceStep,
  type UserRole
} from '@kanei/core';
import { isProjectAccountId, isProjectRouteCode, validateProjectCreateText } from '@kanei/core/project-input';
import {
  accounts,
  artworkApprovalEvents,
  artworkRevisions,
  auditEvents,
  commissionReadiness,
  deliveryConfirmations,
  documentVersions,
  documents,
  evidenceManualVerifications,
  filmDeliveries,
  filmSupplyOrderLines,
  filmSupplyOrders,
  fillingDeliveries,
  fillingOrderLines,
  fillingOrders,
  makerPoEvents,
  makerPoSendManualVerifications,
  makerPurchaseOrders,
  makerPoDisplayNumbers,
  makerRecipientAddresses,
  sevenPoOrderFacts,
  preOrderReferences,
  projectAssignments,
  projects,
  sevenPurchaseOrders,
  sessions,
  users
} from '@kanei/db/schema';
import { isStoredPasswordHash, uuidv7 } from '@kanei/db';
import { getSessionUser, issueToken, readSessionToken, sessionTokenHashForRole, toActor, type AppDatabase } from './auth.js';
import {
  computeSha256,
  documentMaxBytes,
  documentStorageRoot,
  evaluateDocumentContent,
  writeStoredFile,
  type DocumentContentCheck
} from './document-storage.js';
import { generateInitialPassword, hashPassword, verifyPassword } from './password.js';
import { checkOwnPasswordTicket, issueOwnPasswordTicket } from './own-password.js';
import {
  LOGIN_FAILURE_LIMIT,
  LOGIN_FAILURE_WINDOW_MS,
  LOGIN_IP_FAILURE_LIMIT,
  LOGIN_MAX_LOCK_MS,
  resolveClientAddress as resolveTrustedClientAddress,
  loginGuardIdentity,
  loginGuardSourceEntity,
  loginIpDelayDurationMs,
  loginLockDurationMs
} from './login-guard.js';
import { sameLoginName } from './name-keys.js';
import { buildAuditViewForRole, type AuditHistoryRow } from './audit-view.js';
import {
  classifyDatabaseError,
  databaseErrorLogFields,
  ERROR_MESSAGES_JA,
  isDatabaseError,
  normalizeRefusalBody
} from './error-codes.js';
import {
  DbIdempotencyStore,
  IDEMPOTENCY_HEADER,
  isValidIdempotencyKey,
  roleScopedIdempotencyKey,
  sha256Hex,
  type IdempotencyBackend,
  type StoredResponse
} from './idempotency.js';
import {
  buildMakerPoEventViewForRole,
  buildMakerPoViewForRole,
  type MakerPoEventRecord,
  type MakerPoRecord
} from './maker-po-view.js';

export interface AppOptions {
  db: AppDatabase;
  /** P7 csv (test hooks): the CSV export snapshot's idle / lifetime limits; defaults 300 s / 15 min. */
  exportSnapshotIdleTimeoutMs?: number | undefined;
  exportSnapshotMaxLifetimeMs?: number | undefined;
  secureCookies?: boolean;
  allowedOrigins?: readonly string[];
  trustedProxyCidrs?: readonly string[];
  /** True only when operators explicitly configured relay CIDRs. */
  trustedProxyConfigured?: boolean;
  /** P0 R04/L1: the port this API listens on, reported by /api/health. */
  port?: number;
  /** P0 R04: the longest a login may take before it answers LOGIN_TIMEOUT. */
  loginTimeoutMs?: number;
  /** P0 R04: the longest the /api/health database probe waits. */
  healthDbTimeoutMs?: number;
  /** P2 R05: the idempotency store (the idempotency_keys table by default). */
  idempotencyStore?: IdempotencyBackend;
}

interface AuthContext {
  Variables: { user: NonNullable<Awaited<ReturnType<typeof getSessionUser>>> };
}

/** Opaque keyset cursor for the project's film-order table read. */
interface FilmOrderCursor {
  projectId: string;
  /** Exact database timestamp text; Date would lose database microseconds. */
  createdAt: string;
  id: string;
}

/** Accept the timestamp shapes PostgreSQL emits and common ISO-8601 input. */
const FILM_ORDER_CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}(?:\.(\d{1,6}))?(Z|[+-]\d{2}(?::?\d{2})?)$/;

/**
 * `new Date` is deliberately permissive about non-existent calendar dates and
 * displacements that PostgreSQL later rejects. Validate the exact text without
 * constructing a Date so cursor parsing stays 422 instead of reaching SQL.
 */
function isPostgreSqlTimestamptzText(value: string): boolean {
  const match = value.match(FILM_ORDER_CURSOR_TIMESTAMP);
  if (!match) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  const fractionText = match[1] ?? '0';
  const fraction = Number(fractionText.padEnd(6, '0'));
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const isLeapYear = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, isLeapYear ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  if (day > daysInMonth) return false;
  if (minute > 59 || second > 59) return false;
  if (hour > 24) return false;
  if (hour === 24 && !(minute === 0 && second === 0 && fraction === 0)) return false;

  const zone = match[2]!;
  if (zone === 'Z') return true;
  const offsetMatch = zone.match(/^([+-])(\d{2})(?::?(\d{2}))?$/);
  if (!offsetMatch) return false;
  const offsetHours = Number(offsetMatch[2]);
  const offsetMinutes = Number(offsetMatch[3] ?? '0');
  if (offsetMinutes > 59) return false;
  return offsetHours < 15 || (offsetHours === 15 && offsetMinutes <= 59);
}

/**
 * The cursor is opaque to clients and self-scoped to one project. Table order
 * is (created_at, id), so the same key can never move between pages when rows
 * arrive with the same timestamp.
 */
function encodeFilmOrderCursor(projectId: string, cursorCreatedAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ projectId, createdAt: cursorCreatedAt, id }), 'utf8').toString('base64url');
}

function decodeFilmOrderCursor(value: string): FilmOrderCursor | null {
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof decoded !== 'object' || decoded === null) return null;
    const cursor = decoded as Record<string, unknown>;
    if (typeof cursor.projectId !== 'string' || !isUuid(cursor.projectId)) return null;
    if (typeof cursor.id !== 'string' || !isUuid(cursor.id)) return null;
    if (typeof cursor.createdAt !== 'string') return null;
    if (!FILM_ORDER_CURSOR_TIMESTAMP.test(cursor.createdAt)) return null;
    if (!isPostgreSqlTimestamptzText(cursor.createdAt)) return null;
    return { projectId: cursor.projectId, createdAt: cursor.createdAt, id: cursor.id };
  } catch {
    return null;
  }
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
/** p7/seven: the signed-in person's own password change. */
const OWN_PASSWORD_PATH = '/api/me/password';
const OWN_PASSWORD_CONFIRM_PATH = '/api/me/password/confirm';
// The timing filler for a username that has no active account (unknown, stopped
// or deleted): a stored value of exactly the shape hashPassword writes
// (`scrypt:` + a 16-byte salt + `:` + a 64-byte key, canonical base64, 120
// characters), all zero bytes. verifyPassword takes it through one full scrypt,
// as for a real account, so the response time does not tell whether the name
// exists. No password derives an all-zero key, so it cannot authenticate.
// p7/sigterm8 (p7-sigterm7-accept H-1): the value of before had a 32-byte salt
// and a 226-byte key; the strict verifyPassword of p7/sigterm7 refuses that
// shape before scrypt, which made unknown names fast and real names slow.
// Exported for tests/login-decoy-sigterm8.test.ts only.
export const UNKNOWN_ACCOUNT_PASSWORD_HASH = `scrypt:${Buffer.alloc(16).toString('base64')}:${Buffer.alloc(64).toString('base64')}`;

const ALL_FILM_SUPPLY_ORDER_STATES: readonly string[] = [
  ...FILM_SUPPLY_ORDER_STATES,
  ...FILM_SUPPLY_ORDER_EXCEPTION_STATES
];

interface OrderLineInput {
  lineNumber: number;
  description: string;
  orderedQuantity: string;
  unit: MeasureUnit;
}

/** Thrown when two release calls race; the loser answers without writing. */
class HoldReleaseStateConflict extends Error {}

class FilmOrderTransitionConflict extends Error {}
/** Y2: FILM_DELIVERED is the fact that delivery rows were recorded, not just a status choice. */
class DeliveryRowsRequired extends Error {}
class HoldReleaseOriginUnknown extends Error {}
class HoldReleaseTargetInvalid extends Error {}
class HoldReleaseEvidenceMismatch extends Error {}
class CancellationReviewStateConflict extends Error {}
class CancellationReviewEvidenceMismatch extends Error {}
class CancellationReviewResolutionInvalid extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

class OfficialRegistrationForbidden extends Error {}

/** P1 R23: an automatic step lost its conditional update (the order moved). */
class AutoAdvanceConflict extends Error {}

/** P1 R23: one applied automatic step, with the audit row that records it. */
interface AppliedAutoStep extends AutoAdvanceStep {
  auditEventId: string;
}

/** P1 R24: the snapshot the representative saw is not the one approval would freeze. */
class MakerPoSnapshotChangedUnderLock extends Error {
  constructor(readonly expected: string, readonly current: string) {
    super('maker PO snapshot changed under lock');
  }
}
class OfficialRegistrationRace extends Error {}
class OfficialRegistrationReviewPending extends Error {}
class OfficialRegistrationNotVerified extends Error {}

const REASON_MAX_LENGTH = 1000;
const REASON_RAW_MAX_LENGTH = 10000;

/**
 * Remove control/format/variation/combing-mark and non-space blanks before
 * measuring actual visible content. Ordinary spaces remain separators; every
 * other space separator becomes one, so NBSP cannot masquerade as visibility.
 */
function normalizeRequiredReason(
  value: unknown,
  maxLength = REASON_MAX_LENGTH
): { ok: true; text: string } | { ok: false; tooLong: boolean } {
  if (typeof value !== 'string') return { ok: false, tooLong: false };
  if (value.length > REASON_RAW_MAX_LENGTH) return { ok: false, tooLong: true };
  // Storage preserves visible combining marks for scripts such as Thai and
  // Hindi. A separate validation copy strips marks that are not attached to a
  // visible base character, so combining-only strings cannot pass.
  const stored = (value as string)
    .normalize('NFC')
    .replace(/\p{Zs}/gu, ' ')
    .replace(/[\p{C}\u{115F}-\u{11FF}\u{3164}\u{2800}\u{FFA0}]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const visibleText = stored.replace(/\p{M}/gu, '');
  const visibleLength = [...visibleText].length;
  if (visibleLength === 0) return { ok: false, tooLong: false };
  if (visibleLength > maxLength) return { ok: false, tooLong: true };
  return { ok: true, text: stored };
}

/**
 * P0 R01: a film order's payment term is a required, explicit choice. Omitting
 * it (or sending an empty value) is PAYMENT_TERMS_REQUIRED; an unknown value is
 * UNKNOWN_PAYMENT_TERMS. 'undetermined' stays a valid, deliberate answer.
 */
function requiredPaymentTermsInput(value: unknown):
  | { ok: true; value: PaymentTerms }
  | { ok: false; code: string; message: string } {
  if (value === undefined || value === null || value === '') {
    return {
      ok: false,
      code: 'PAYMENT_TERMS_REQUIRED',
      message: '支払条件を選んでください（前払い・納品後払い・未定）'
    };
  }
  return validatePaymentTermsInput(value);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSTGRES_INTEGER_MAX = 2_147_483_647;
// SQLSTATEs that can only mean "the caller's value is unusable": 22003 number out
// of range, 22007/22008/22009 date and timestamp forms and ranges, 22021 NUL or
// invalid byte sequence, 22P02 malformed text representation, 54000 a value too
// large for an index row. Anything else (23xxx constraints, connection errors)
// is not input and keeps its own answer.
export const DB_INPUT_SQLSTATES: ReadonlySet<string> = new Set(['22003', '22007', '22008', '22009', '22021', '22P02', '54000']);

/**
 * The owner's 2026-11-25 project-master rule uses the same vocabulary as project
 * creation: read-only roles are named by what they are, and staff are named by
 * the representative-only boundary instead of a generic forbidden answer.
 */
function projectMasterWriteRefusal(user: { role: UserRole }): { error: string; code: 'READ_ONLY_ROLE' | 'CEO_ONLY' } {
  return user.role === 'viewer' || user.role === 'auditor'
    ? { error: '閲覧・監査の権限では案件を変更できません', code: 'READ_ONLY_ROLE' }
    : { error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' };
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

function optionalUuidInput(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === undefined || value === null) return { ok: true, value: null };
  if (value === '') return { ok: true, value: null };
  if (typeof value !== 'string' || value.length === 0 || !isUuid(value)) return { ok: false };
  return { ok: true, value };
}

const ISO_DATE_WITH_OFFSET_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/;

function isIsoDateWithOffset(value: unknown): value is string {
  return typeof value === 'string' && ISO_DATE_WITH_OFFSET_PATTERN.test(value);
}

function postgresErrorCode(value: unknown): string | null {
  let current: unknown = value;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; cause?: unknown };
    if (typeof candidate.code === 'string') return candidate.code;
    current = candidate.cause;
  }
  return null;
}

function isPostgresDeadlockError(value: unknown): boolean {
  return postgresErrorCode(value) === '40P01';
}

function filmSupplyOrderStateForValue(value: unknown): NormalFilmSupplyOrderState | undefined {
  if (typeof value !== 'string') return undefined;
  const index = (FILM_SUPPLY_ORDER_STATES as readonly string[]).indexOf(value);
  return index >= 0 ? FILM_SUPPLY_ORDER_STATES[index] : undefined;
}

type OrderLineValidation =
  | { ok: true; line: OrderLineInput }
  | { ok: false; code: string; message: string };

/** Database executor that can read: the pool or one open transaction. */
type MakerPoQueryExecutor = Pick<AppDatabase, 'select'>;

/** Database executor that can read and append audit/event rows. */
type MakerPoReadWriteExecutor = MakerPoQueryExecutor & AuditEventWriter;

/** Database executor that can write audit rows: the pool or one open transaction. */
type AuditEventWriter = Pick<AppDatabase, 'insert'>;

/** One open transaction of the maker-PO write paths (reads, writes, audit rows). */
type MakerPoTxExecutor = Parameters<Parameters<AppDatabase['transaction']>[0]>[0];

/**
 * One audit_events row: what happened, to which entity, and in which project.
 * The project is not derivable from the entity at read time without one EXISTS
 * per audited entity family, so the caller — which already holds the project it
 * is acting on — states it here and the row carries it (migration 0013).
 */
interface AuditEventInput {
  projectId: string | null;
  id?: string;
  actorUserId: string | null;
  action: string;
  entityType: AuditEntityType;
  entityId: string;
  beforeState?: unknown;
  afterState?: unknown;
  occurredAt: Date;
  requestMetadata?: unknown;
}

function auditEventRow(input: AuditEventInput) {
  return {
    id: input.id ?? uuidv7(input.occurredAt),
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    action: input.action,
    entityType: input.entityType,
    entityId: input.entityId,
    beforeState: input.beforeState ?? null,
    afterState: input.afterState ?? null,
    occurredAt: input.occurredAt,
    requestMetadata: input.requestMetadata ?? null
  };
}

/** Appends one audit_events row, always stamped with the project it belongs to. */
export async function recordAuditEvent(writer: AuditEventWriter, input: AuditEventInput): Promise<void> {
  await writer.insert(auditEvents).values(auditEventRow(input));
}

/**
 * p8/small Q7 (owner decision 2026-12-06, DECISIONS.md Q7 (a), G11 / rehearsal F9): the project's first
 * 発注 (film supply order) makes the project 「有効」 (DRAFT → ACTIVE), in the caller's transaction, with its
 * PROJECT_ACTIVATED audit row. One conditional update decides it: only a non-deleted DRAFT project with no
 * other film supply order (deleted ones count: "first" means the first ever) changes. A project that already
 * had orders before this rule (an old project) is not touched here — bringing those to ACTIVE is a separate,
 * approved step on the production day. The order routes already hold the project write guard (advisory lock
 * and ARCHIVED re-check, project-context.ts), and the row lock of the update orders two first orders: the
 * second one finds ACTIVE and changes nothing. Returns whether the project was activated.
 */
async function activateProjectOnFirstOrder(tx: MakerPoTxExecutor, input: {
  projectId: string;
  orderId: string;
  actorUserId: string;
  now: Date;
  auditId: string;
  operation: 'film_order:create' | 'supply_order:create';
}): Promise<boolean> {
  const [activated] = await tx.update(projects)
    .set({ status: 'ACTIVE', updatedAt: input.now })
    .where(and(
      eq(projects.id, input.projectId),
      eq(projects.status, 'DRAFT'),
      isNull(projects.deletedAt),
      sql`not exists (select 1 from ${filmSupplyOrders} where ${filmSupplyOrders.projectId} = ${input.projectId} and ${filmSupplyOrders.id} <> ${input.orderId})`
    ))
    .returning({ code: projects.code, name: projects.name });
  if (!activated) return false;
  // The same keys as PROJECT_ARCHIVED / PROJECT_RESUMED (id, code, name, status).
  const facts = { id: input.projectId, code: activated.code, name: activated.name };
  await recordAuditEvent(tx, {
    id: input.auditId,
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    action: 'PROJECT_ACTIVATED',
    entityType: 'project',
    entityId: input.projectId,
    beforeState: { ...facts, status: 'DRAFT' },
    afterState: { ...facts, status: 'ACTIVE' },
    occurredAt: input.now,
    requestMetadata: { operation: input.operation, automatic: true, rule: 'first_film_supply_order', filmSupplyOrderId: input.orderId }
  });
  return true;
}

/**
 * A maker PO transition lost its row-level race (T-25): another transaction
 * moved the PO between the read and the conditional update. The transaction is
 * rolled back and the caller receives 422 MAKER_PO_STATE_CHANGED, so exactly
 * one of two simultaneous transition requests is ever effective.
 */
class MakerPoStateConflict extends Error {}

/** P0 R01: the payment term read under the order lock closes the G6 gate. */
class PaymentGateClosedUnderLock extends Error {
  constructor(readonly paymentTerms: string) {
    super('payment gate closed under lock');
  }
}

/**
 * P4 H7② (conductor decision): 発注コード is numbered by the server when the
 * request leaves it blank — `{案件コード}-FILM-{3 digits}`, one sequence per
 * project code (001, 002, …; after 999 the number simply grows: 1000). A typed
 * code is kept exactly as typed (unchanged behaviour).
 *
 * Idempotency: until P4 the `code` unique constraint stopped a double submit
 * without a key (the second insert was 409 DUPLICATE). A numbered code would
 * let that second submit create a second order, so the numbering path requires
 * an Idempotency-Key (400 IDEMPOTENCY_KEY_REQUIRED; the web always sends one).
 */
type OrderCodeInput =
  | { ok: true; mode: 'manual'; code: string }
  | { ok: true; mode: 'auto' }
  | { ok: false; status: 400 | 422; body: { error: string; code: string } };

function readOrderCodeInput(raw: unknown, idempotencyKey: string | undefined): OrderCodeInput {
  if (raw === undefined || raw === null || (typeof raw === 'string' && raw.trim().length === 0)) {
    if (idempotencyKey === undefined || idempotencyKey.length === 0) {
      return {
        ok: false,
        status: 400,
        body: {
          error: '発注コードを自動で付けるには送信の識別キーが必要です。画面を再読み込みしてからやり直してください',
          code: 'IDEMPOTENCY_KEY_REQUIRED'
        }
      };
    }
    return { ok: true, mode: 'auto' };
  }
  if (typeof raw !== 'string') return { ok: false, status: 422, body: { error: '発注コードが必要です', code: 'ORDER_CODE_REQUIRED' } };
  return { ok: true, mode: 'manual', code: raw };
}

/** The next free `{projectCode}-FILM-NNN`, serialized per prefix inside the creating transaction. */
async function allocateFilmOrderCode(tx: MakerPoTxExecutor, projectCode: string): Promise<string> {
  const prefix = `${projectCode}-FILM-`;
  // Same transaction as the insert: two numbering creates of one project wait
  // for each other, so they never read the same maximum. A typed code that
  // happens to take the number is still refused by the unique constraint (409).
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`kanei:film_order_code:${prefix}`}))`);
  const rows = await tx.select({ code: filmSupplyOrders.code }).from(filmSupplyOrders)
    .where(sql`starts_with(${filmSupplyOrders.code}, ${prefix})`);
  let max = 0;
  for (const row of rows) {
    const rest = row.code.slice(prefix.length);
    if (/^\d{3,9}$/.test(rest)) max = Math.max(max, Number(rest));
  }
  return `${prefix}${String(max + 1).padStart(3, '0')}`;
}

/** P4 review M-1: the send time the evidence was judged by lies too far ahead of the server clock. */
class SentAtInFutureUnderEvidence extends Error {
  constructor(readonly gate: Extract<ReturnType<typeof evaluateMakerPoSentAtCurrency>, { ok: false }>) {
    super('judged sentAt in the future');
  }
}

/** P4 H4①: the approval card / queue blockers for missing 金額・希望納期 (one per fact). */
function ceoApprovalFactBlockers(
  amounts: { currency?: unknown; totalAmount?: unknown } | null,
  requestedDeliveryDate: string | null
): Array<{ code: string; message: string }> {
  const gate = evaluateCeoApprovalFacts({ amounts, requestedDeliveryDate });
  if (gate.ok) return [];
  return gate.missing.map((fact) => {
    const code = fact === 'totalAmount' ? 'AMOUNT_REQUIRED' as const : 'DELIVERY_DATE_REQUIRED' as const;
    return { code, message: CEO_APPROVAL_FACT_MESSAGES[code] };
  });
}

/** P4 H4①: 金額 or 希望納期 missing on the row the approval holds locked. */
class CeoApprovalFactsMissingUnderLock extends Error {
  constructor(readonly gate: Extract<ReturnType<typeof evaluateCeoApprovalFacts>, { ok: false }>) {
    super('ceo approval facts missing under lock');
  }
}

/** P0 review M2: the term the representative saw is not the term on the order. */
class PaymentTermsChangedUnderLock extends Error {
  constructor(readonly expected: string, readonly current: string) {
    super('payment terms changed under lock');
  }
}

/**
 * Progressive maker-PO work re-reads the film order under the transaction's
 * row lock before its mirror. If the order was frozen or moved concurrently,
 * the whole paper transition rolls back rather than leaving a progressive paper
 * ahead of a stale/closed order.
 */
async function mirrorMakerPoFilmOrderTransition(
  tx: MakerPoTxExecutor,
  input: {
    projectId: string;
    actorUserId: string;
    filmSupplyOrderId: string;
    expectedStatus: FilmOrderStatus;
    nextStatus: FilmOrderStatus;
    operation: string;
    reason: string;
    occurredAt: Date;
  }
): Promise<boolean> {
  const [lockedOrder] = await tx.select().from(filmSupplyOrders)
    .where(eq(filmSupplyOrders.id, input.filmSupplyOrderId)).limit(1).for('update');
  if (!lockedOrder || lockedOrder.deletedAt || String(lockedOrder.status) !== String(input.expectedStatus)) {
    throw new MakerPoStateConflict();
  }
  if (isFrozenFilmOrderStatus(lockedOrder.status)) throw new MakerPoStateConflict();
  if (!transitionFilmSupplyOrder(lockedOrder.status, input.nextStatus).ok) return false;

  const mirrored = await tx.update(filmSupplyOrders)
    .set({ status: input.nextStatus, updatedAt: input.occurredAt })
    .where(and(
      eq(filmSupplyOrders.id, lockedOrder.id),
      eq(filmSupplyOrders.status, lockedOrder.status)
    ))
    .returning({ id: filmSupplyOrders.id });
  if (mirrored.length === 0) throw new MakerPoStateConflict();
  await recordAuditEvent(tx, {
    projectId: input.projectId,
    actorUserId: input.actorUserId,
    action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
    entityType: 'film_supply_order',
    entityId: lockedOrder.id,
    beforeState: { status: lockedOrder.status },
    afterState: { status: input.nextStatus },
    occurredAt: input.occurredAt,
    requestMetadata: { operation: input.operation, reason: input.reason }
  });
  return true;
}

/**
 * Every maker-paper write takes the order lock first and the paper lock second.
 * This keeps recovery endpoints (order → paper) and progressive endpoints from
 * acquiring the same resources in opposite orders.
 */
async function lockMakerPoOrderForProgressive(
  tx: MakerPoTxExecutor,
  input: { filmSupplyOrderId: string; expectedStatus: FilmOrderStatus }
) {
  const [lockedOrder] = await tx.select().from(filmSupplyOrders)
    .where(eq(filmSupplyOrders.id, input.filmSupplyOrderId)).limit(1).for('update');
  if (!lockedOrder || lockedOrder.deletedAt || String(lockedOrder.status) !== String(input.expectedStatus)) {
    throw new MakerPoStateConflict();
  }
  if (isFrozenFilmOrderStatus(lockedOrder.status)) throw new MakerPoStateConflict();
  return lockedOrder;
}

/**
 * M8-HARDEN FIX B2: the create lost the one-active-maker-PO unique index
 * (maker_purchase_orders_active_order_unique). The driver reports SQLSTATE
 * 23505 and names the constraint, and drizzle wraps the driver error, so both
 * the code and the constraint name are read through the cause chain.
 */
function makerPoActiveUniqueViolation(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (candidate.constraint === 'maker_purchase_orders_active_order_unique') return true;
    if (candidate.code === '23505'
      && (candidate.constraint === undefined || typeof candidate.constraint !== 'string')) return true;
    current = candidate.cause;
  }
  return false;
}

/**
 * A receipt assumption lost its row-level race: the order moved away from
 * FILM_DELIVERED between the read and the conditional update. The transaction
 * is rolled back and the caller receives 422
 * RECEIPT_ASSUMPTION_STATE_CHANGED, so the assumption is recorded exactly once
 * and only from FILM_DELIVERED.
 */
class ReceiptAssumptionStateConflict extends Error {}

/** P4 server2 (web2a review M-2): the closure basis decided under the order lock refused the request. */
/**
 * p6 X3: the display name of an inline send-evidence .eml — the uploaded file's own name, as the
 * documents intake keeps it. Display metadata only (the storage path never derives from it): the
 * last path segment, control characters removed, trimmed, at most 200 characters. Anything else
 * (absent, not a string, empty once cleaned) → null, and the version keeps the per-paper key name.
 */
export function sendEvidenceDisplayFilename(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const lastSegment = value.replace(/^[\s\S]*[\\/]/, '');
  // p6 int round 2 (review L-4): every control (Cc: C0, DEL, C1) and format character (Cf: bidi
  // overrides and isolates, zero-width, BOM) and the line / paragraph separators — none is visible, and
  // a bidi override can make 「invoice‮lme.exe」 read as another name.
  const cleaned = lastSegment.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim();
  if (cleaned.length === 0) return null;
  return Array.from(cleaned).slice(0, 200).join('');
}

/** p6 X5: staff's evidence-free closure while receipt evidence waits for the representative (decided under the lock). */
class ReceiptEvidenceAwaitingRepresentative extends Error {}

function receiptEvidenceAwaitingRefusal(from: unknown) {
  return {
    error: '受領証跡が代表の確認を待っています。証跡なしでの完了は代表だけが記録できます。代表の確認を待ってください',
    code: 'RECEIPT_EVIDENCE_AWAITING_REPRESENTATIVE',
    from
  };
}

class ReceiptClosureRefusedUnderLock extends Error {
  constructor(readonly code: string, readonly refusal: string) {
    super(code);
  }
}

/**
 * Validates one order line against the unit vocabulary of its domain. Unit
 * validation runs first so a cross-domain unit is reported as
 * UNIT_DOMAIN_MISMATCH even when other fields are also invalid.
 */
function validateOrderLineInput(domain: UnitDomain, raw: any): OrderLineValidation {
  const unitCheck = validateUnit(raw?.unit, domain);
  if (!unitCheck.ok) return { ok: false, code: unitCheck.code, message: unitCheck.message };

  const quantityCheck = validateQuantity(raw?.orderedQuantity);
  if (!quantityCheck.ok) return { ok: false, code: quantityCheck.code, message: quantityCheck.message };

  if (typeof raw?.lineNumber !== 'number' || !Number.isInteger(raw.lineNumber) || raw.lineNumber <= 0
    || raw.lineNumber > POSTGRES_INTEGER_MAX) {
    return { ok: false, code: 'INVALID_LINE_NUMBER', message: 'lineNumber must be a positive integer' };
  }
  if (typeof raw?.description !== 'string' || raw.description.length === 0) {
    return { ok: false, code: 'DESCRIPTION_REQUIRED', message: 'description is required' };
  }
  return {
    ok: true,
    line: {
      lineNumber: raw.lineNumber,
      description: raw.description,
      orderedQuantity: toQuantityString(quantityCheck.quantity),
      unit: unitCheck.unit
    }
  };
}

// Writes go through drizzle, which serializes a Date with toISOString(). From
// year 10000 that is "+010000-…", which PostgreSQL cannot read (22009), so the
// serializer-safe range is CE year 1 through 9999-12-31T23:59:59.999Z. It is a
// transport boundary, not a business range.
function isValidPersistableDate(date: Date): boolean {
  return date.getTime() >= -62_135_596_800_000 && date.getTime() <= 253_402_300_799_999;
}

function parseOptionalDate(value: unknown): { ok: true; date: Date | null } | { ok: false } {
  if (value === null || value === undefined) return { ok: true, date: null };
  if (typeof value !== 'string') return { ok: false };
  const date = new Date(value);
  return Number.isNaN(date.getTime()) || !isValidPersistableDate(date) ? { ok: false } : { ok: true, date };
}

function parseRequiredDate(value: unknown): { ok: true; date: Date } | { ok: false } {
  if (typeof value !== 'string') return { ok: false };
  const date = new Date(value);
  return Number.isNaN(date.getTime()) || !isValidPersistableDate(date) ? { ok: false } : { ok: true, date };
}

function parseStrictRequiredDate(value: unknown): { ok: true; date: Date } | { ok: false } {
  if (!isIsoDateWithOffset(value)) return { ok: false };
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return { ok: false };
  // Date accepts calendar overflows (Feb 30 becomes Mar 2). Compare the
  // calendar fields in the instant named by the input offset (JST 00:30 is a
  // real local date even though its UTC instant falls on the prior day).
  const [calendar] = value.split('T');
  const [year, month, day] = calendar!.split('-').map(Number);
  const offsetMatch = /(?:Z|([+-])(\d{2}):(\d{2}))$/.exec(value);
  if (!offsetMatch) return { ok: false };
  // For `Z`, the sign/minute groups are undefined; compute their values only
  // for numeric offsets so an UTC suffix can never produce NaN.
  const offsetMinutes = offsetMatch[1] === undefined
    ? 0
    : (offsetMatch[1] === '-' ? -1 : 1)
      * ((Number(offsetMatch[2]) * 60) + Number(offsetMatch[3]));
  const localInstant = new Date(date.getTime() + (offsetMinutes * 60_000));
  if (localInstant.getUTCFullYear() !== year
    || localInstant.getUTCMonth() + 1 !== month
    || localInstant.getUTCDate() !== day) {
    return { ok: false };
  }
  return { ok: true, date };
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Browser CSRF defense for this cookie+JSON API: SameSite=Lax blocks ordinary
 * cross-site POST cookies, and any browser-supplied Origin must be this API or
 * one explicit deployment origin. Non-browser clients may omit Origin.
 */
export function isBrowserOriginAllowed(
  request: Request,
  options: { allowedOrigins?: readonly string[]; trustProxy?: boolean } = {}
): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  try {
    const originUrl = new URL(origin);
    const forwardedHost = options.trustProxy
      ? request.headers.get('x-forwarded-host')
      : null;
    const forwardedProto = options.trustProxy
      ? request.headers.get('x-forwarded-proto')
      : null;
    const host = forwardedHost ?? request.headers.get('host');
    const protocol = forwardedProto?.split(',')[0]?.trim()
      ?? new URL(request.url).protocol.replace(/:$/, '');
    if (host && `${originUrl.protocol.replace(/:$/, '')}://${host}` === `${protocol}://${host}`) {
      return origin === `${protocol}://${host}` || options.allowedOrigins?.includes(origin) === true;
    }
  } catch {
    return false;
  }
  return options.allowedOrigins?.includes(origin) ?? false;
}

function clientAddress(
  context: { req: { raw: Request }; env?: unknown },
  trustedCidrs: readonly string[]
) {
  const incoming = (context as {
    env?: { incoming?: { socket?: { remoteAddress?: string } } };
  }).env?.incoming;
  return resolveTrustedClientAddress({
    peerAddress: incoming?.socket?.remoteAddress ?? null,
    forwardedFor: context.req.raw.headers.get('x-forwarded-for'),
    trustedCidrs
  });
}

/** Executor that can read inside the pool or one open transaction. */
type TransitionQueryExecutor = Pick<AppDatabase, 'select'>;

/**
 * Reads the normal status recorded by the latest append-only transition into an
 * exception. Callers must already hold the order row lock when this decides a
 * release, so a concurrent re-hold cannot change the origin under them.
 */
async function loadExceptionOrigin(
  executor: TransitionQueryExecutor,
  orderId: string,
  exceptionState: 'ON_HOLD' | 'CANCELLATION_REVIEW'
): Promise<NormalFilmSupplyOrderState | undefined> {
  const [event] = await executor.select({
    beforeState: auditEvents.beforeState,
    afterState: auditEvents.afterState
  }).from(auditEvents)
    .where(and(
      eq(auditEvents.entityType, 'film_supply_order'),
      eq(auditEvents.entityId, orderId),
      eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
      sql`${auditEvents.afterState} ->> 'status' = ${exceptionState}`
    ))
    .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
    .limit(1);
  if ((event?.afterState as { status?: unknown } | null)?.status !== exceptionState) return undefined;
  return filmSupplyOrderStateForValue((event?.beforeState as { status?: unknown } | null)?.status);
}

/** Reads a request body up to `cap` bytes; null when it is larger (P0 R05 idempotency). */
async function readCappedBody(request: Request, cap: number): Promise<Uint8Array | null> {
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > cap) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * P0 R01 / P4 server2 review L-1: the one definition of "a maker PO that locks
 * the payment terms" (policy P-5) — not logically deleted, not cancelled, and
 * carrying the representative's approval stamp. The PATCH that changes the
 * terms, the project order list (`paymentTermsEditable`) and the queue's
 * `blocked` rows all read it, so the screen can never show a lock the PATCH
 * would not apply (or the reverse).
 */
/**
 * P4 server2 review3/review4 M-1: the confirmation's evidence is the maker's
 * acceptance of the paper — the document is bound to a maker PO, or its bytes
 * (SHA-256) equal a version of a maker-PO-bound document of the same project.
 * Read side of the refusal in the confirmation handler (legacy confirmations).
 */
function evidenceFromMakerPoSql() {
  return sql<boolean>`(${documents.makerPurchaseOrderId} is not null or exists (
    select 1 from document_versions mv join documents md on md.id = mv.document_id
    where md.project_id = ${documents.projectId} and md.maker_purchase_order_id is not null and mv.sha256 = ${documentVersions.sha256}))`;
}

/**
 * P4 H14 / p6 X5: receipt evidence of a film order (acceptance_evidence of that
 * order, not bound to a maker paper nor a same-bytes copy of a maker-bound one)
 * uploaded by someone who is not the representative. With an unconfirmed
 * delivery beside it, the representative's queue shows 「納品の確認」 (P-4: the
 * uploader never confirms on it) — and, since p6 X5, staff may not close the
 * order evidence-free while it waits. One definition for both.
 */
function nonAdminReceiptEvidenceExistsSql(filmSupplyOrderId: SQL) {
  return sql`exists (select 1 from documents d join document_versions v on v.document_id = d.id join users u on u.id = v.created_by_user_id
          where d.film_supply_order_id = ${filmSupplyOrderId} and d.document_type = 'acceptance_evidence'
            and d.maker_purchase_order_id is null and u.role::text <> 'admin'
            and not exists (select 1 from document_versions mv join documents md on md.id = mv.document_id
              where md.project_id = d.project_id and md.maker_purchase_order_id is not null and mv.sha256 = v.sha256))`;
}

export function liveApprovedPaperOf(filmSupplyOrderIds: string[]) {
  return and(
    inArray(makerPurchaseOrders.filmSupplyOrderId, filmSupplyOrderIds),
    isNull(makerPurchaseOrders.deletedAt),
    ne(makerPurchaseOrders.status, 'CANCELLED'),
    isNotNull(makerPurchaseOrders.ceoApprovedAt)
  );
}

export function createApp({
  db: sourceDb,
  secureCookies = false,
  allowedOrigins = [],
  trustedProxyCidrs = ['127.0.0.1/32', '::1/128'],
  trustedProxyConfigured = false,
  port = 3081,
  loginTimeoutMs = 15_000,
  healthDbTimeoutMs = 2_000,
  idempotencyStore,
  exportSnapshotIdleTimeoutMs,
  exportSnapshotMaxLifetimeMs
}: AppOptions) {
  // Every route transaction rechecks the target project under one advisory
  // lock; this wrapper is the production write guard and needs no extra pool.
  const db = withProjectWriteGuard(sourceDb) as AppDatabase;
  const idempotencyBackend = idempotencyStore ?? new DbIdempotencyStore(db);
  const app = new Hono<AuthContext>();

  // P0 R09: the outermost layer guarantees every refusal (status >= 400) is a
  // JSON body with a stable `code` and a Japanese `error` without English core
  // messages, enum or field names, or internal URLs (see error-codes.ts).
  app.use('*', async (context, next) => {
    await next();
    const response = context.res;
    if (response.status < 400) return;
    let body: Record<string, unknown> | null = null;
    if ((response.headers.get('content-type') ?? '').includes('application/json')) {
      try {
        const parsed: unknown = await response.clone().json();
        if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
          body = parsed as Record<string, unknown>;
        }
      } catch {
        body = null;
      }
    }
    const normalized = normalizeRefusalBody(response.status, body ?? {});
    if (body !== null && normalized.error === body.error && normalized.code === body.code) return;
    try {
      response.headers.delete('content-length');
    } catch {
      // Immutable headers: the replacement below still carries its own length.
    }
    const headers = new Headers(response.headers);
    headers.delete('content-length');
    headers.set('content-type', 'application/json; charset=UTF-8');
    context.res = new Response(JSON.stringify(normalized), { status: response.status, headers });
  });

  app.notFound((context) => context.json({
    error: '指定された操作は存在しません',
    code: 'ROUTE_NOT_FOUND'
  }, 404));

  app.use('*', async (context, next) => {
    if (['GET', 'HEAD', 'OPTIONS'].includes(context.req.method)) return next();
    if (isBrowserOriginAllowed(context.req.raw, { allowedOrigins, trustProxy: trustedProxyCidrs.length > 0 })) return next();
    return context.json({
      error: 'オリジンが許可されていません',
      code: 'CSRF_ORIGIN_REJECTED'
    }, 403);
  });

  // P0 R05: a write may carry an Idempotency-Key. The first completed answer
  // for (user, key) is replayed to a repeat of the same request, and a
  // repeat that arrives while the first is still running waits for it — so a
  // same-tick double submit writes once. P2 R05: kept in idempotency_keys, so
  // a restart, another API process or a new login still replays it. See
  // idempotency.ts for the limits.
  app.use('*', async (context, next) => {
    if (!['POST', 'PATCH', 'PUT', 'DELETE'].includes(context.req.method)) return next();
    const key = context.req.header(IDEMPOTENCY_HEADER);
    if (key === undefined) return next();
    // A password answer is never cached under an Idempotency-Key: a replay
    // would show the same secret again, even with no-store on the HTTP answer.
    // Authentication and role errors still take their normal path, without
    // filling the idempotency store.
    // p7/seven: the own-password change answers a new one-time password too; the route itself refuses the key.
    if (context.req.path === OWN_PASSWORD_PATH || context.req.path === OWN_PASSWORD_CONFIRM_PATH) return next();
    if (/^\/api\/users(?:\/[^/]+)?\/(?:password-reset)?$/.test(context.req.path) || context.req.path === '/api/users') {
      const user = await getSessionUser(context.req.raw, db);
      if (user && canPerform(toActor(user), 'user_account:manage', 'F1').allowed) {
        return context.json({
          error: 'はじめのパスワードは一度だけ表示します。画面からもう一度新しい操作として送ってください',
          code: 'USER_ONE_TIME_KEY_FORBIDDEN'
        }, 400);
      }
      return next();
    }
    if (!isValidIdempotencyKey(key)) {
      return context.json({
        error: '送信の識別キーが正しくありません。画面を再読み込みしてからやり直してください',
        code: 'IDEMPOTENCY_KEY_INVALID'
      }, 400);
    }
    if (context.req.path.startsWith('/api/auth/')) return next();
    const token = readSessionToken(context.req.raw);
    if (!token) return next();
    // Only a real session is cached (a fake cookie can neither fill the store
    // nor replay), and a body above the upload limit is never buffered here.
    const bodyCap = Math.ceil(documentMaxBytes() * 1.4) + 64 * 1024;
    const declaredLength = Number(context.req.header('content-length') ?? NaN);
    if (Number.isFinite(declaredLength) && declaredLength > bodyCap) return next();
    const sessionUser = await getSessionUser(context.req.raw, db);
    if (!sessionUser) return next();
    // Bodies are fingerprinted by content, read from a clone with a hard cap
    // (an over-cap body is simply not cached). Review M4: a multipart retry
    // carries a fresh boundary, so the boundary is removed before hashing —
    // the same fields and file give the same fingerprint, a different file a
    // different one (IDEMPOTENCY_KEY_REUSED instead of a silent replay).
    const capped = await readCappedBody(context.req.raw.clone(), bodyCap);
    if (capped === null) return next();
    const contentType = context.req.header('content-type') ?? '';
    const boundary = /multipart\/[^;]+;.*?boundary="?([^";]+)"?/i.exec(contentType)?.[1];
    const bodyHash = boundary
      ? sha256Hex(Buffer.from(capped).toString('latin1').split(boundary).join('<boundary>'))
      : sha256Hex(capped);
    const fingerprint = `${sha256Hex(`${context.req.method} ${context.req.path}`)}:${bodyHash}`;
    const replay = (stored: StoredResponse) => new Response(stored.body, {
      status: stored.status,
      headers: {
        ...(stored.contentType ? { 'content-type': stored.contentType } : {}),
        'idempotent-replayed': 'true'
      }
    });
    // A database failure here is thrown: app.onError answers 503 DB_UNAVAILABLE.
    // P4 N8: the scope is (user, role) — an answer given under another role
    // (for example the representative's, with amounts) is never replayed.
    const scopedKey = roleScopedIdempotencyKey(String(sessionUser.role), key);
    let lookup = await idempotencyBackend.begin(sessionUser.id, scopedKey, fingerprint);
    for (let waits = 0; lookup.kind === 'wait' && waits < 3; waits += 1) {
      const first = await lookup.pending;
      if (first) return replay(first);
      lookup = await idempotencyBackend.begin(sessionUser.id, scopedKey, fingerprint);
    }
    if (lookup.kind === 'mismatch') {
      return context.json({
        error: '同じ送信の識別キーで別の内容が送られました。画面を再読み込みしてからやり直してください',
        code: 'IDEMPOTENCY_KEY_REUSED'
      }, 422);
    }
    if (lookup.kind === 'replay') return replay(lookup.response);
    // Review M1 / P2 review M-1: whether the first request was recorded is
    // unknown (its process stopped, or its answer could not be stored) — never
    // run it a second time. P2 review M-2: its own code, because the client
    // must reload and check (a new key), unlike IDEMPOTENCY_IN_PROGRESS.
    if (lookup.kind === 'unknown') {
      return context.json({
        error: '前回の送信の結果を確認できませんでした。画面を再読み込みして、記録されたかどうかを確認してください',
        code: 'IDEMPOTENCY_OUTCOME_UNKNOWN'
      }, 409);
    }
    // Still running elsewhere after the waits: never run the write a second
    // time without the key (fail closed). P2 review M-2: the client keeps the
    // SAME key and retries later — the retry replays once the first completes.
    if (lookup.kind !== 'execute') {
      return context.json({
        error: '同じ送信をまだ処理しています。少し待ってから、同じ画面のままもう一度送信してください',
        code: 'IDEMPOTENCY_IN_PROGRESS'
      }, 409);
    }
    try {
      await next();
    } catch (error) {
      await lookup.complete(null);
      throw error;
    }
    const response = context.res;
    let answer: StoredResponse | null = null;
    try {
      answer = {
        status: response.status,
        body: await response.clone().text(),
        contentType: response.headers.get('content-type')
      };
    } catch {
      answer = null;
    }
    // Stored before the answer leaves, so a retry after it always replays.
    await lookup.complete(answer);
  });

  // Any row-lock deadlock is a retryable concurrency conflict, not a server
  // fault. PostgreSQL rolls the transaction back before this handler runs.
  app.onError(async (error, context) => {
    if (error instanceof ProjectArchivedError) {
      return context.json({ error: ERROR_MESSAGES_JA.PROJECT_ARCHIVED!, code: 'PROJECT_ARCHIVED' }, 409);
    }
    if (error instanceof ProjectLockBusyError) {
      context.header('retry-after', '1');
      return context.json({ error: ERROR_MESSAGES_JA.TOO_MANY_REQUESTS!, code: 'TOO_MANY_REQUESTS' }, 429);
    }
    if (isPostgresDeadlockError(error)) {
      return context.json({
        error: '発注状態の処理でロック競合が発生しました',
        code: 'FILM_ORDER_LOCK_CONFLICT'
      }, 409);
    }
    // P0 R04: an unreachable or timed-out database answers fast with its own
    // code, so the screen can show an outage instead of a bug or a logout.
    const databaseFailure = classifyDatabaseError(error);
    if (databaseFailure) {
      // p7/sigterm4 item 8: the class, the SQLSTATE and the error names only (the message holds the query and its values).
      console.error(`[api] ${databaseFailure} ${databaseErrorLogFields(error)}`);
      context.header('retry-after', '30');
      return context.json({ error: ERROR_MESSAGES_JA[databaseFailure]!, code: databaseFailure }, 503);
    }
    // P0 R05: a unique violation is the caller's duplicate, not a server fault.
    if (postgresErrorCode(error) === '23505') {
      return context.json(await duplicateRefusal(context.req.raw, error), 409);
    }
    // A remaining 22xxx input classification is the caller's malformed value.
    // Keep SQL and bound values out of both response and this concise log.
    if (DB_INPUT_SQLSTATES.has(postgresErrorCode(error) ?? '')) {
      console.error(`[api] DB_INPUT_REJECTED sqlstate=${postgresErrorCode(error)} path=${context.req.path}`);
      return context.json({
        error: ERROR_MESSAGES_JA.VALIDATION_FAILED,
        code: 'DB_INPUT_REJECTED'
      }, 422);
    }
    // Hono's default handler does not run after an onError rethrow with the
    // node-server adapter; logging here restores observability and preserves a
    // stable JSON body without leaking stack or SQL details.
    // p7/sigterm4 item 8: a database error is logged by SQLSTATE and error names, not as the error (whose message and `params` hold
    // the query and its bound values); any other error as before.
    if (isDatabaseError(error)) console.error(`[api] INTERNAL_ERROR database ${databaseErrorLogFields(error)}`);
    else console.error(error);
    return context.json({ error: 'サーバーエラーが発生しました', code: 'INTERNAL_ERROR' }, 500);
  });

  // P0 R04 / L1: the API answers its real port, and whether the database
  // answers within a short probe. `status` stays the API's own liveness, so the
  // container healthcheck keeps its meaning; `db` tells an outage apart.
  // The probe result is reused for 5 s so an unauthenticated flood cannot take
  // pool slots from real requests.
  // Review M5: single-flight — while one probe runs, every other health
  // request waits for that same probe, so at most one pool slot is ever used.
  let healthProbe: { state: 'ok' | 'down'; at: number } | null = null;
  let healthProbeInFlight: Promise<'ok' | 'down'> | null = null;
  async function probeDatabase(): Promise<'ok' | 'down'> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        db.execute(sql`select 1`),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('health probe timeout')), healthDbTimeoutMs); })
      ]);
      return 'ok';
    } catch {
      return 'down';
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  // P1 integration (M2): every write is checked against the project its screen was drawn for.
  app.use('/api/*', expectedProjectMiddleware(db as unknown as Parameters<typeof expectedProjectMiddleware>[0], {
    signedIn: async (request) => (await getSessionUser(request, db)) !== null,
    mayOpen: async (request, projectId) => {
      const user = await getSessionUser(request, db);
      return user !== null && canPerform(toActor(user), 'project:read', 'F1', projectId).allowed;
    }
  }));
  // p7/health: readiness, not just liveness. A database that is down or slower
  // than the probe deadline answers 503 with status 'error', so a container
  // healthcheck, the cutover script and any monitor agree. The body is fixed
  // fields only — never the connection string, host or the driver's message.
  function healthAnswer(context: Context, state: 'ok' | 'down') {
    context.header('Cache-Control', 'no-store');
    return state === 'ok'
      ? context.json({ status: 'ok', app: 'api', port, db: 'ok' }, 200)
      : context.json({ status: 'error', app: 'api', port, db: 'down' }, 503);
  }
  app.get('/api/health', async (context) => {
    if (healthProbe && Date.now() - healthProbe.at < 5_000) {
      return healthAnswer(context, healthProbe.state);
    }
    healthProbeInFlight ??= probeDatabase().then((state) => {
      healthProbe = { state, at: Date.now() };
      return state;
    }).finally(() => { healthProbeInFlight = null; });
    return healthAnswer(context, await healthProbeInFlight);
  });

  // P0 R04: a login answers within loginTimeoutMs. A database that accepts the
  // connection but never answers would otherwise leave the button spinning.
  app.post('/api/auth/login', async (context) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = { passed: false };
    const work = handleLogin(context, deadline);
    work.catch(() => undefined);
    const timedOut = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => { deadline.passed = true; resolve('timeout'); }, loginTimeoutMs);
    });
    try {
      const winner = await Promise.race([work, timedOut]);
      if (winner === 'timeout') {
        return context.json({
          error: 'ログイン処理が時間内に終わりませんでした。数分後にもう一度お試しください',
          code: 'LOGIN_TIMEOUT'
        }, 503);
      }
      return winner;
    } finally {
      if (timer) clearTimeout(timer);
    }
  });

  /**
   * The login lock (identity = login name + client address, and the forwarded source when a trusted
   * proxy is configured). Shared by the login and by p7/seven's own-password change, so a wrong
   * current password counts exactly like a wrong login password, in the same bucket: a session thief
   * cannot use the change form to guess the password past the login lock. Call inside a transaction.
   */
  async function loginGuardGate(tx: Pick<AppDatabase, 'execute' | 'select'>, input: {
    enforceSourceLimit: boolean; sourceEntityId: string; guardEntityId: string; remoteAddress: string; now: Date;
  }): Promise<{ locked: true; retryAfterSeconds: number } | { locked: false; sourceFailureCount: number; identityFailureCount: number }> {
    const { enforceSourceLimit, sourceEntityId, guardEntityId, remoteAddress, now } = input;
    let sourceFailures: Array<{ occurredAt: Date; entityId: string }> = [];
    if (enforceSourceLimit) {
      // Only a trusted forwarded source rotates identities; serialize the
      // source first so username rotation cannot bypass its count.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${sourceEntityId}, 215469))`);
        const sourceEvents = await tx.select({
        action: auditEvents.action,
        occurredAt: auditEvents.occurredAt,
        entityId: auditEvents.entityId
      }).from(auditEvents)
        .where(and(
          eq(auditEvents.entityType, 'login_guard'),
          sql`${auditEvents.occurredAt} > now() - interval '${sql.raw(String(Math.round(LOGIN_FAILURE_WINDOW_MS / 1000)))} seconds'`,
          sql`${auditEvents.requestMetadata} ->> 'remoteAddress' = ${remoteAddress}`
        ))
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id));
      const sourceResetAt = sourceEvents
        .filter((event) => event.action === 'LOGIN_GUARD_RESET' && event.entityId === sourceEntityId)
        .map((event) => event.occurredAt)
        .sort((left, right) => right.getTime() - left.getTime())[0];
      sourceFailures = sourceEvents.filter((event) =>
        event.action === 'LOGIN_FAILED'
        && (!sourceResetAt || event.occurredAt > sourceResetAt)
      );
      if (sourceFailures.length >= LOGIN_IP_FAILURE_LIMIT) {
        const ipLatest = sourceFailures[0]?.occurredAt ?? now;
        const ipRetry = ipLatest.getTime() + loginIpDelayDurationMs(sourceFailures.length) - now.getTime();
        if (ipRetry > 0) return { locked: true as const, retryAfterSeconds: Math.max(1, Math.ceil(ipRetry / 1000)) };
      }
    }

    await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${guardEntityId}, 215468))`);
    const identityEvents = await tx.select({
      action: auditEvents.action,
      occurredAt: auditEvents.occurredAt,
      entityId: auditEvents.entityId
    }).from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'login_guard'),
        eq(auditEvents.entityId, guardEntityId),
        sql`${auditEvents.occurredAt} > now() - interval '${sql.raw(String(Math.round(LOGIN_FAILURE_WINDOW_MS / 1000)))} seconds'`
      ))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id));
    const identityResetAt = identityEvents
      .filter((event) => event.action === 'LOGIN_GUARD_RESET')
      .map((event) => event.occurredAt)
      .sort((left, right) => right.getTime() - left.getTime())[0];
    const recentFailures = identityEvents.filter((event) =>
      event.action === 'LOGIN_FAILED'
      && (!identityResetAt || event.occurredAt > identityResetAt)
    );
    const latestFailureAt = recentFailures[0]?.occurredAt;
    if (recentFailures.length >= LOGIN_FAILURE_LIMIT && latestFailureAt) {
      const lockDuration = loginLockDurationMs(recentFailures.length);
      const retryAfterMs = latestFailureAt.getTime() + lockDuration - now.getTime();
      if (retryAfterMs > 0) return { locked: true as const, retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    return { locked: false, sourceFailureCount: sourceFailures.length, identityFailureCount: recentFailures.length };
  }

  async function handleLogin(context: Context<AuthContext>, deadline: { passed: boolean }): Promise<Response> {
    const body = await context.req.json().catch(() => null) as {
      username?: unknown;
      password?: unknown;
    } | null;
    if (typeof body?.username !== 'string' || typeof body?.password !== 'string') {
      return context.json({ error: 'ユーザー名とパスワードが必要です', code: 'CREDENTIALS_REQUIRED' }, 400);
    }
    // A malformed username is input rejection, not a credential failure: it must
    // not query users or create a login_guard audit row.
    if (hasUnsafePostgresText(body.username)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }

    const client = clientAddress(context, trustedProxyCidrs);
    const remoteAddress = client.address;
    const enforceSourceLimit = client.source === 'forwarded' && trustedProxyConfigured;
    const guardEntityId = loginGuardIdentity(body.username, remoteAddress);
    const sourceEntityId = loginGuardSourceEntity(remoteAddress);
    const now = new Date();

    // p8/login-ci Q4: the login name is matched whatever its letter case, by the
    // same lower() that 0036's unique index holds, so at most one row answers.
    const [user] = await db.select().from(users).where(sameLoginName(users.username, body.username)).limit(1);
    // Unknown, stopped and deleted accounts perform the same scrypt work as
    // existing accounts (the decoy has the exact stored shape, see its comment).
    // This keeps response timing from becoming a username oracle.
    // p8/lows-signals (p7-sigterm8-accept L-A): an active account whose stored
    // value does not have the shape hashPassword writes goes through the decoy
    // too. verifyPassword answers false for such a value before any scrypt, so
    // its fast answer told that the name exists.
    const credentialMatches = user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash)
      ? await verifyPassword(body.password, user.passwordHash)
      : await verifyPassword(body.password, UNKNOWN_ACCOUNT_PASSWORD_HASH);
    // p7/sigterm9 (p7-sigterm8-accept L-B, defense in depth): whether the account
    // may sign in is decided again, apart from the password check, so a password
    // check that answers true for the decoy (or any future slip in the ternary
    // above) cannot open a session for an unknown, stopped or deleted account.
    // It is plain field reads after the one scrypt: no early return, same timing.
    // p8/lows-signals (L-A): nor for an account whose stored value is malformed.
    const accountUsable = user !== undefined && user.isActive && user.deletedAt === null && isStoredPasswordHash(user.passwordHash);

    // The guard lookup, password work, and append-only failure write share one
    // identity lock. Parallel guesses cannot all pass the count check.
    const outcome = await db.transaction(async (tx) => {
      const gate = await loginGuardGate(tx, { enforceSourceLimit, sourceEntityId, guardEntityId, remoteAddress, now });
      if (gate.locked) return { outcome: 'locked' as const, retryAfterSeconds: gate.retryAfterSeconds };

      // A session needs both: the password check and the account check.
      if (!credentialMatches || !accountUsable || user === undefined) {
        await recordAuditEvent(tx, {
          projectId: null,
          actorUserId: null,
          action: 'LOGIN_FAILED',
          entityType: 'login_guard',
          entityId: guardEntityId,
          beforeState: null,
          afterState: {
            reason: 'invalid_credentials_or_inactive_user',
            observedAt: now.toISOString(),
            sourceFailureCount: gate.sourceFailureCount + 1,
            identityFailureCount: gate.identityFailureCount + 1
          },
          occurredAt: now,
          requestMetadata: { operation: 'auth:login_failed', remoteAddress }
        });
        return { outcome: 'invalid_credentials' as const };
      }
      return { outcome: 'authenticated' as const, userId: user.id, role: user.role, displayName: user.displayName };
    });
    if (outcome.outcome === 'locked') {
      return context.json({
        error: '試行回数が多いため、しばらくしてから再試行してください',
        code: 'LOGIN_TEMPORARILY_LOCKED',
        retryAfterSeconds: outcome.retryAfterSeconds
      }, 429);
    }
    if (outcome.outcome === 'invalid_credentials') {
      return context.json({ error: '認証情報が正しくありません', code: 'INVALID_CREDENTIALS' }, 401);
    }

    // The caller already answered LOGIN_TIMEOUT: no session is created for a
    // login nobody will receive.
    if (deadline.passed) return context.json({ error: ERROR_MESSAGES_JA.LOGIN_TIMEOUT!, code: 'LOGIN_TIMEOUT' }, 503);
    const { token, tokenHash } = issueToken();
    const expiresAt = new Date(Date.now() + SESSION_TTL_MS);
    await db.insert(sessions).values({
      id: uuidv7(),
      userId: outcome.userId,
      tokenHash: sessionTokenHashForRole(tokenHash, outcome.role),
      expiresAt
    });
    setCookie(context, 'kanei_mvp_session', token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: secureCookies,
      path: '/',
      expires: expiresAt
    });
    return context.json({ id: outcome.userId, role: outcome.role, displayName: outcome.displayName }, 201);
  }

  app.post('/api/auth/logout', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (user) {
      const token = readSessionToken(context.req.raw);
      if (token) {
        await db.update(sessions).set({ revokedAt: new Date() })
          .where(and(eq(sessions.userId, user.id), isNull(sessions.revokedAt)));
      }
    }
    deleteCookie(context, 'kanei_mvp_session', { path: '/' });
    return context.json({ status: 'logged_out' }, 200);
  });

  /**
   * p7/seven (BOOTSTRAP_ADMIN.md オーナー判断まち 1): the signed-in person changes their OWN password.
   * Every role (admin・staff・viewer・auditor) uses these paths; there is no target id, so no one
   * changes another person's password here (the representative's reset of others stays
   * POST /api/users/:id/password-reset).
   *
   * fix1 (p7-seven-accept1 M-1, owner decision 2 (a)): two steps, so a lost answer never leaves a
   * password nobody knows (see own-password.ts for the ticket).
   *
   * Step 1 — POST /api/me/password `{ currentPassword }`:
   * - the current password is checked; a wrong one is a LOGIN_FAILED row of the login lock for
   *   (login name, client address) — the same count, window and lock as the login (loginGuardGate);
   *   while locked → 429. This is the only step that counts;
   * - the new password follows the rule of every password in this system: the server makes it
   *   (generateInitialPassword, 24 characters) and shows it once — but it is NOT in effect yet:
   *   nothing is written (no hash, no session change, no audit row). The answer carries a ticket
   *   (10 minutes) for step 2.
   * Step 2 — POST /api/me/password/confirm `{ confirmToken, newPassword }`:
   * - the person types the new password back; the lock is checked (429 while locked) but a typing
   *   mistake is not counted (the ticket already proves the current password);
   * - under the user row lock, the ticket is checked against the hash stored NOW: a password changed
   *   meanwhile (another tab's confirm, a reset) → 409 PASSWORD_CHANGE_TICKET_INVALID, a typed value
   *   that is not the shown one → 422 NEW_PASSWORD_MISMATCH;
   * - on success, in one transaction: the hash, every session of this person revoked (this one too),
   *   one USER_PASSWORD_CHANGED audit row (no value, no hash; revokedSessionCount counts the sessions
   *   that were still valid), and a new session issued like the login (new token, new cookie).
   * Neither step takes an Idempotency-Key (400 USER_ONE_TIME_KEY_FORBIDDEN): step 1 answers a
   * password and step 2 a cookie, which a replay must never repeat. Both answers: private, no-store.
   */
  async function ownPasswordCaller(context: Context<AuthContext>, allowedKeys: readonly string[]) {
    context.header('Cache-Control', 'private, no-store');
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return { ok: false as const, response: context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401) };
    if (context.req.header('Idempotency-Key') !== undefined) {
      return { ok: false as const, response: context.json({ error: ERROR_MESSAGES_JA.USER_ONE_TIME_KEY_FORBIDDEN!, code: 'USER_ONE_TIME_KEY_FORBIDDEN' }, 400) };
    }
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => !allowedKeys.includes(key))) {
      return { ok: false as const, response: context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED', field: 'body' }, 422) };
    }
    const [self] = await db.select({ username: users.username, passwordHash: users.passwordHash })
      .from(users).where(eq(users.id, user.id)).limit(1);
    if (!self) return { ok: false as const, response: context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401) };
    const client = clientAddress(context, trustedProxyCidrs);
    const remoteAddress = client.address;
    return {
      ok: true as const, user, body, self, remoteAddress,
      guard: {
        enforceSourceLimit: client.source === 'forwarded' && trustedProxyConfigured,
        sourceEntityId: loginGuardSourceEntity(remoteAddress),
        guardEntityId: loginGuardIdentity(self.username, remoteAddress),
        remoteAddress
      }
    };
  }

  function ownPasswordLocked(context: Context<AuthContext>, retryAfterSeconds: number) {
    context.header('Retry-After', String(retryAfterSeconds));
    return context.json({ error: '試行回数が多いため、しばらくしてから再試行してください', code: 'LOGIN_TEMPORARILY_LOCKED', retryAfterSeconds }, 429);
  }

  app.post(OWN_PASSWORD_PATH, async (context) => {
    const caller = await ownPasswordCaller(context, ['currentPassword']);
    if (!caller.ok) return caller.response;
    const current = caller.body.currentPassword;
    if (typeof current !== 'string' || current.length === 0 || current.length > 1024) {
      return context.json({ error: ERROR_MESSAGES_JA.CURRENT_PASSWORD_REQUIRED!, code: 'CURRENT_PASSWORD_REQUIRED', field: 'currentPassword' }, 422);
    }
    const credentialMatches = await verifyPassword(current, caller.self.passwordHash);
    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      const gate = await loginGuardGate(tx, { ...caller.guard, now });
      if (gate.locked) return { outcome: 'locked' as const, retryAfterSeconds: gate.retryAfterSeconds };
      if (!credentialMatches) {
        await recordAuditEvent(tx, {
          projectId: null,
          actorUserId: null,
          action: 'LOGIN_FAILED',
          entityType: 'login_guard',
          entityId: caller.guard.guardEntityId,
          beforeState: null,
          afterState: {
            reason: 'invalid_current_password',
            observedAt: now.toISOString(),
            sourceFailureCount: gate.sourceFailureCount + 1,
            identityFailureCount: gate.identityFailureCount + 1
          },
          occurredAt: now,
          requestMetadata: { operation: 'auth:password_change_failed', remoteAddress: caller.remoteAddress }
        });
        return { outcome: 'invalid' as const };
      }
      return { outcome: 'checked' as const };
    });
    if (outcome.outcome === 'locked') return ownPasswordLocked(context, outcome.retryAfterSeconds);
    if (outcome.outcome === 'invalid') {
      return context.json({ error: ERROR_MESSAGES_JA.CURRENT_PASSWORD_INCORRECT!, code: 'CURRENT_PASSWORD_INCORRECT', field: 'currentPassword' }, 422);
    }
    const newPassword = generateInitialPassword();
    const { ticket, expiresAt } = issueOwnPasswordTicket({ userId: caller.user.id, currentHash: caller.self.passwordHash, newPassword, now });
    return context.json({ pendingPassword: newPassword, confirmToken: ticket, expiresAt: expiresAt.toISOString(), inEffect: false }, 200);
  });

  app.post(OWN_PASSWORD_CONFIRM_PATH, async (context) => {
    const caller = await ownPasswordCaller(context, ['confirmToken', 'newPassword']);
    if (!caller.ok) return caller.response;
    const { confirmToken } = caller.body;
    const typed = typeof caller.body.newPassword === 'string' ? caller.body.newPassword.trim() : '';
    if (typeof confirmToken !== 'string' || confirmToken.length === 0 || confirmToken.length > 512) {
      return context.json({ error: ERROR_MESSAGES_JA.PASSWORD_CHANGE_TICKET_INVALID!, code: 'PASSWORD_CHANGE_TICKET_INVALID', field: 'confirmToken' }, 409);
    }
    if (typed.length === 0 || typed.length > 1024) {
      return context.json({ error: ERROR_MESSAGES_JA.NEW_PASSWORD_MISMATCH!, code: 'NEW_PASSWORD_MISMATCH', field: 'newPassword' }, 422);
    }
    const { token, tokenHash } = issueToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
    const outcome = await db.transaction(async (tx) => {
      const gate = await loginGuardGate(tx, { ...caller.guard, now });
      if (gate.locked) return { outcome: 'locked' as const, retryAfterSeconds: gate.retryAfterSeconds };
      // The row lock orders this switch against another tab's switch, a reset or a stop of the same person;
      // the ticket is checked against the hash read UNDER the lock, so the loser of two switches is refused.
      const [target] = await tx.select({ id: users.id, role: users.role, isActive: users.isActive, deletedAt: users.deletedAt, passwordHash: users.passwordHash })
        .from(users).where(eq(users.id, caller.user.id)).limit(1).for('update');
      if (!target || !target.isActive || target.deletedAt !== null) return { outcome: 'gone' as const };
      const check = checkOwnPasswordTicket(confirmToken, { userId: caller.user.id, currentHash: target.passwordHash, typedPassword: typed, now });
      if (!check.ok) return { outcome: check.reason };
      // fix2 (N-5): scrypt only for a ticket that passed (under the lock) — a broken, foreign, expired, used
      // ticket or a typo costs no hash. The order gate → row lock → ticket → hash keeps the lock and race rules.
      const newHash = await hashPassword(typed);
      await tx.update(users).set({ passwordHash: newHash, updatedAt: now }).where(eq(users.id, caller.user.id));
      // Every session is revoked; the count names only those still valid (L-5: expired rows are not "logins").
      const revoked = await tx.update(sessions).set({ revokedAt: now })
        .where(and(eq(sessions.userId, caller.user.id), isNull(sessions.revokedAt)))
        .returning({ id: sessions.id, expiresAt: sessions.expiresAt });
      const revokedSessionCount = revoked.filter((row) => row.expiresAt.getTime() > now.getTime()).length;
      await tx.insert(sessions).values({
        id: uuidv7(now), userId: caller.user.id, tokenHash: sessionTokenHashForRole(tokenHash, target.role), expiresAt
      });
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: caller.user.id,
        action: 'USER_PASSWORD_CHANGED',
        entityType: 'user_account',
        entityId: caller.user.id,
        beforeState: null,
        afterState: { id: caller.user.id, passwordChanged: true, revokedSessionCount },
        occurredAt: now,
        requestMetadata: { operation: 'auth:password_change', remoteAddress: caller.remoteAddress }
      });
      return { outcome: 'changed' as const, revokedSessionCount };
    });
    if (outcome.outcome === 'locked') return ownPasswordLocked(context, outcome.retryAfterSeconds);
    if (outcome.outcome === 'gone') return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    if (outcome.outcome === 'mismatch') {
      return context.json({ error: ERROR_MESSAGES_JA.NEW_PASSWORD_MISMATCH!, code: 'NEW_PASSWORD_MISMATCH', field: 'newPassword' }, 422);
    }
    if (outcome.outcome !== 'changed') {
      return context.json({
        error: outcome.outcome === 'expired'
          ? '切りかえの期限（10 分）が切れました。パスワードは変わっていません。いまのパスワードを入れて、はじめからやりなおしてください'
          : ERROR_MESSAGES_JA.PASSWORD_CHANGE_TICKET_INVALID!,
        code: 'PASSWORD_CHANGE_TICKET_INVALID',
        reason: outcome.outcome === 'expired' ? 'expired' : 'changed_or_invalid',
        field: 'confirmToken'
      }, 409);
    }
    setCookie(context, 'kanei_mvp_session', token, {
      httpOnly: true,
      sameSite: 'Lax',
      secure: secureCookies,
      path: '/',
      expires: expiresAt
    });
    return context.json({ changed: true, revokedSessionCount: outcome.revokedSessionCount }, 200);
  });

  app.get('/api/me', async (context) => {
    // P4 server2 review2 L-1: the caller's own identity is never kept by a browser or a shared proxy (every answer).
    context.header('Cache-Control', 'private, no-store');
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    // P2 R29: the stored display language (null = not chosen; the screen keeps the role default).
    // P4 server2: the caller's own display name (never another user's; no login name).
    const [preference] = await db.select({ displayLanguage: users.displayLanguage, displayName: users.displayName }).from(users)
      .where(eq(users.id, user.id)).limit(1);
    return context.json({
      id: user.id,
      role: user.role,
      displayName: preference?.displayName ?? null,
      assignedProjectIds: user.assignedProjectIds,
      displayLanguage: preference?.displayLanguage ?? null
    });
  });

  app.post('/api/projects', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);

    const decision = canPerform(toActor(user), 'project:create', 'F1');
    if (!decision.allowed) {
      // P2 read-only contract plus the 2026-11-25 owner decision: project
      // creation is representative-only. Staff get CEO_ONLY, not FORBIDDEN,
      // so the screen and the API name the same rule.
      return user.role === 'viewer' || user.role === 'auditor'
        ? context.json({ error: '閲覧・監査の権限では案件を登録できません', code: 'READ_ONLY_ROLE' }, 403)
        : context.json({ error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' }, 403);
    }

    const body = await context.req.json().catch(() => null) as any;
    const routeCheck = validateProjectRoute(body?.route);
    if (!routeCheck.ok) {
      return context.json({ error: 'M0ではF1案件のみ作成できます', code: routeCheck.code }, 422);
    }
    if (
      typeof body?.code !== 'string' || body.code.length === 0 ||
      typeof body?.name !== 'string' || body.name.length === 0 ||
      typeof body?.endCustomerAccountId !== 'string' ||
      typeof body?.sevenAccountId !== 'string' ||
      typeof body?.makerAccountId !== 'string'
    ) {
      return context.json({ error: '必須項目が不足しています', code: 'PROJECT_FIELDS_REQUIRED' }, 422);
    }

    const textCheck = validateProjectCreateText({ code: body.code, name: body.name });
    if (!textCheck.ok) {
      return context.json({ error: ERROR_MESSAGES_JA[textCheck.code]!, code: textCheck.code }, 422);
    }

    const accountIds = Array.from(new Set([
      body.endCustomerAccountId,
      body.sevenAccountId,
      body.makerAccountId
    ]));
    if (accountIds.length !== 3) return context.json({ error: '3種類の取引先が必要です', code: 'PROJECT_ACCOUNTS_REQUIRED' }, 422);
    if (!accountIds.every((id) => isProjectAccountId(id))) {
      // The existing account answer: malformed and unknown ids are indistinguishable
      // to the caller, and neither reaches the database's UUID column.
      return context.json({ error: '取引先が無効です', code: 'PROJECT_ACCOUNT_INVALID' }, 422);
    }

    const projectId = uuidv7();
    const now = new Date();
    const project = {
      id: projectId,
      code: textCheck.input.code,
      name: textCheck.input.name,
      businessUnit: 'F1' as const,
      route: routeCheck.route,
      leadSource: 'KANEI',
      status: 'DRAFT' as const,
      endCustomerAccountId: body.endCustomerAccountId,
      sevenAccountId: body.sevenAccountId,
      makerAccountId: body.makerAccountId,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now
    };

    // Lock in one ID order with the account lifecycle route, so a stop cannot slip between
    // this route's read and insert: either creation wins first or it is refused as inactive.
    const outcome = await db.transaction(async (tx): Promise<
      { ok: true; project: typeof project } | { ok: false; status: 422; body: Record<string, unknown> }
    > => {
      const rows = await tx.select().from(accounts)
        .where(inArray(accounts.id, [...accountIds].sort()))
        .orderBy(asc(accounts.id))
        .for('update');
      if (rows.length !== 3 || rows.some((row) => !row.isActive || row.deletedAt)) {
        return { ok: false, status: 422, body: { error: '取引先が無効です', code: 'PROJECT_ACCOUNT_INVALID' } };
      }
      const roleById = new Map(rows.map((row) => [row.id, row.role] as const));
      const validRoles = roleById.get(body.endCustomerAccountId) === 'end_customer'
        && roleById.get(body.sevenAccountId) === 'seven'
        && roleById.get(body.makerAccountId) === 'maker';
      if (!validRoles) return { ok: false, status: 422, body: { error: '取引先役割が正しくありません', code: 'PROJECT_ACCOUNT_ROLE_INVALID' } };
      await tx.insert(projects).values(project);
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'PROJECT_CREATED',
        entityType: 'project',
        entityId: projectId,
        afterState: project,
        occurredAt: now,
        requestMetadata: { businessUnit: 'F1', route: 'F1', operation: 'project:create' }
      });
      return { ok: true, project };
    });
    if (!outcome.ok) return context.json(outcome.body, outcome.status);

    return context.json(outcome.project, 201);
  });

  // M8-UI3 + p7/projedit: the list the operator UI reads. Default answers only
  // runnable projects (never soft-deleted and never ARCHIVED). The representative
  // may explicitly ask for stopped projects to review and restart them; staff,
  // viewer and auditor cannot widen their own list.
  app.get('/api/projects', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);

    const includeArchived = context.req.query('includeArchived') === 'true';
    if (includeArchived && user.role !== 'admin') {
      return context.json(projectMasterWriteRefusal(user), 403);
    }

    const selectorColumns = {
      id: projects.id,
      code: projects.code,
      name: projects.name,
      status: projects.status
    };
    const live = and(isNull(projects.deletedAt), sql`${projects.status}::text <> 'ARCHIVED'`);
    const rows = user.role === 'admin'
      ? await db.select(selectorColumns).from(projects)
          .where(includeArchived ? isNull(projects.deletedAt) : live)
          .orderBy(asc(projects.code))
      : await db.select(selectorColumns).from(projects)
          .innerJoin(projectAssignments, eq(projectAssignments.projectId, projects.id))
          .where(and(eq(projectAssignments.userId, user.id), live))
          .orderBy(asc(projects.code));

    context.header('Cache-Control', 'private, no-store');
    return context.json({ projects: rows });
  });

  // p7/projedit: the route resolver for an archived project. The default list
  // stays clean; this named read repeats project:read and lets a formerly open
  // /p/{code} address show its retained record and ARCHIVED banner.
  app.get('/api/projects/by-code/:projectCode', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const code = context.req.param('projectCode');
    if (!isProjectRouteCode(code)) {
      return context.json({ error: '経路パラメータ（projectCode）が正しくありません', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    // Resolve first, then repeat the by-id permission order: an absent code and a
    // code the caller cannot open both answer 403 for non-admin. Deleted rows are
    // visible only to a caller whose project:read would otherwise succeed, and
    // they then take the same 404 branch as GET /:projectId.
    const [project] = await db.select({
      id: projects.id, code: projects.code, name: projects.name, status: projects.status, deletedAt: projects.deletedAt
    }).from(projects).where(eq(projects.code, code)).limit(1);
    const projectId = project?.id ?? uuidv7();
    const decision = canPerform(toActor(user), 'project:read', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    context.header('Cache-Control', 'private, no-store');
    return context.json({
      id: project.id, code: project.code, name: project.name, status: project.status
    });
  });

  app.get('/api/projects/:projectId', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'project:read', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    context.header('Cache-Control', 'private, no-store');
    return context.json(project);
  });

  app.patch('/api/projects/:projectId', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const decision = canPerform(toActor(user), 'project:update', 'F1', projectId);
    if (!decision.allowed) return context.json(projectMasterWriteRefusal(user), 403);

    const body = await context.req.json().catch(() => null) as any;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'name')) {
      return context.json({ error: '新しい案件名（name）を指定してください', code: 'PROJECT_UPDATE_INVALID' }, 422);
    }
    if (Object.hasOwn(body, 'route') || Object.hasOwn(body, 'businessUnit') || Object.hasOwn(body, 'code')) {
      return context.json({ error: '案件コードと種類は変更できません', code: 'ROUTE_IMMUTABLE' }, 422);
    }
    if (typeof body.name === 'string' && hasUnsafePostgresText(body.name)) {
      return context.json({ error: ERROR_MESSAGES_JA.PROJECT_NAME_INVALID!, code: 'PROJECT_NAME_INVALID' }, 422);
    }

    const outcome = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(projects)
        .where(eq(projects.id, projectId)).limit(1).for('update');
      if (!current || current.deletedAt) return null;
      const textCheck = validateProjectCreateText({ code: current.code, name: body.name });
      if (!textCheck.ok) return { refusal: textCheck.code };
      if (textCheck.input.name === current.name) return { changed: false as const, current };
      const updatedAt = new Date();
      const updated = { ...current, name: textCheck.input.name, updatedAt };
      await tx.update(projects).set({ name: textCheck.input.name, updatedAt }).where(eq(projects.id, projectId));
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(updatedAt),
        actorUserId: user.id,
        action: 'PROJECT_RENAMED',
        entityType: 'project',
        entityId: projectId,
        beforeState: { id: projectId, code: current.code, name: current.name, status: current.status },
        afterState: { id: projectId, code: current.code, name: textCheck.input.name, status: current.status },
        occurredAt: updatedAt,
        requestMetadata: { operation: 'project:update', fields: ['name'] }
      });
      return { changed: true as const, current: updated };
    });
    if (outcome === null) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    if ('refusal' in outcome) return context.json({ error: ERROR_MESSAGES_JA[outcome.refusal]!, code: outcome.refusal }, 422);
    context.header('Cache-Control', 'private, no-store');
    return context.json({
      id: outcome.current.id, code: outcome.current.code, name: outcome.current.name,
      status: outcome.current.status, changed: outcome.changed
    });
  });

  app.patch('/api/projects/:projectId/activation', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const decision = canPerform(toActor(user), 'project:update', 'F1', projectId);
    if (!decision.allowed) return context.json(projectMasterWriteRefusal(user), 403);

    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'isActive') || typeof body.isActive !== 'boolean') {
      return context.json({ error: '使用停止・再開（isActive）には true か false を指定してください', code: 'PROJECT_UPDATE_INVALID', field: 'isActive' }, 422);
    }

    const wanted = body.isActive;
    const outcome = await db.transaction(async (tx) => {
      const [current] = await tx.select().from(projects)
        .where(eq(projects.id, projectId)).limit(1).for('update');
      if (!current || current.deletedAt) return null;
      const archived = current.status === 'ARCHIVED';
      if (archived === !wanted) return { changed: false as const, project: current };
      if (wanted) {
        // Resume has the same account-lifecycle rule as creation. Lock in the same
        // ID order, so a concurrent customer stop either wins first (resume is
        // refused) or loses (it then refuses because the project is not archived).
        const accountIds = [current.endCustomerAccountId, current.sevenAccountId, current.makerAccountId].sort();
        const accountRows = await tx.select()
          .from(accounts)
          .where(inArray(accounts.id, accountIds))
          .orderBy(asc(accounts.id))
          .for('update');
        const roleById = new Map(accountRows.map((row) => [row.id, row.role] as const));
        const activeAccounts = accountRows.length === 3
          && accountRows.every((row) => row.isActive && !row.deletedAt)
          && roleById.get(current.endCustomerAccountId) === 'end_customer'
          && roleById.get(current.sevenAccountId) === 'seven'
          && roleById.get(current.makerAccountId) === 'maker';
        if (!activeAccounts) return { refusal: 'PROJECT_ACCOUNT_INVALID' as const, project: current };
      }
      // p8/small Q7: a project can now be ACTIVE (its first order). There is no previous-status column, so a
      // resume returns to the status the latest PROJECT_ARCHIVED row recorded before the stop (append-only);
      // anything else — no such row, or a project stopped while DRAFT — resumes as DRAFT, as before.
      let resumed: 'DRAFT' | 'ACTIVE' = 'DRAFT';
      if (wanted) {
        const [lastArchive] = await tx.select({ beforeState: auditEvents.beforeState }).from(auditEvents)
          .where(and(eq(auditEvents.projectId, projectId), eq(auditEvents.entityId, projectId), eq(auditEvents.action, 'PROJECT_ARCHIVED')))
          .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
          .limit(1);
        if ((lastArchive?.beforeState as { status?: unknown } | null | undefined)?.status === 'ACTIVE') resumed = 'ACTIVE';
      }
      const status = wanted ? resumed : 'ARCHIVED' as const;
      const updatedAt = new Date();
      await tx.update(projects).set({ status, updatedAt }).where(eq(projects.id, projectId));
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(updatedAt),
        actorUserId: user.id,
        action: wanted ? 'PROJECT_RESUMED' : 'PROJECT_ARCHIVED',
        entityType: 'project',
        entityId: projectId,
        beforeState: { id: projectId, code: current.code, name: current.name, status: current.status },
        afterState: { id: projectId, code: current.code, name: current.name, status },
        occurredAt: updatedAt,
        requestMetadata: { operation: 'project:update', isActive: wanted }
      });
      return { changed: true as const, project: { ...current, status, updatedAt } };
    });
    if (!outcome) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    if ('refusal' in outcome) return context.json({ error: ERROR_MESSAGES_JA[outcome.refusal]!, code: outcome.refusal }, 422);
    context.header('Cache-Control', 'private, no-store');
    return context.json({
      id: outcome.project.id, code: outcome.project.code, name: outcome.project.name,
      status: outcome.project.status, changed: outcome.changed
    });
  });

  app.post('/api/ceo-approvals', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const decision = canPerform(toActor(user), 'ceo_approve', 'F1');
    if (!decision.allowed) {
      return context.json({ error: '代表者のみ承認できます', code: 'CEO_ONLY' }, 403);
    }
    return context.json({ status: 'M2_RESERVED' }, 202);
  });

  // ---------------------------------------------------------------- M1: seven
  // purchase orders and pre-order references (design section 5.6)
  app.post('/api/projects/:projectId/seven-purchase-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'seven_po:create', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (hasMalformedUuidInput(body, ['preOrderReferenceId'], { rejectEmpty: true })) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (typeof body?.poNumber !== 'string' || body.poNumber.length === 0) {
      return context.json({ error: '発注番号が必要です', code: 'PO_NUMBER_REQUIRED' }, 422);
    }
    const receivedAt = parseOptionalDate(body?.originalReceivedAt);
    if (!receivedAt.ok) return context.json({ error: '原本受領日が不正です', code: 'INVALID_DATE' }, 422);
    const registeredAt = parseOptionalDate(body?.officialRegisteredAt);
    if (!registeredAt.ok) return context.json({ error: '公式登録日が不正です', code: 'INVALID_DATE' }, 422);

    if (typeof body?.preOrderReferenceId === 'string') {
      const [reference] = await db.select().from(preOrderReferences)
        .where(and(eq(preOrderReferences.id, body.preOrderReferenceId), eq(preOrderReferences.projectId, projectId)))
        .limit(1);
      if (!reference) return context.json({ error: '先行発注参照が見つかりません', code: 'PRE_ORDER_REFERENCE_NOT_FOUND' }, 422);
    }

    const now = new Date();
    const poId = uuidv7(now);
    const purchaseOrder = {
      id: poId,
      projectId,
      poNumber: body.poNumber,
      preOrderReferenceId: typeof body?.preOrderReferenceId === 'string' ? body.preOrderReferenceId : null,
      originalReceivedAt: receivedAt.date,
      officialRegisteredAt: registeredAt.date,
      promotedAt: null,
      promotedByUserId: null,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.insert(sevenPurchaseOrders).values(purchaseOrder);
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'SEVEN_PO_CREATED',
        entityType: 'seven_purchase_order',
        entityId: poId,
        afterState: purchaseOrder,
        occurredAt: now,
        requestMetadata: { operation: 'seven_po:create' }
      });
    });
    return context.json(purchaseOrder, 201);
  });

  app.post('/api/seven-purchase-orders/:poId/register-official', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [current] = await db.select().from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, poId)).limit(1);
    if (!current) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 404);
    const isOverwrite = current.officialRegisteredAt !== null;
    const decision = canPerform(
      toActor(user),
      isOverwrite ? 'seven_po:register_overwrite' : 'seven_po:register',
      'F1',
      current.projectId
    );
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const registeredAt = parseRequiredDate(body?.officialRegisteredAt);
    if (!registeredAt.ok) return context.json({ error: '公式登録日が必要です', code: 'OFFICIAL_REGISTRATION_REQUIRED' }, 422);

    const actor = toActor(user);
    const initiallyUnregistered = current.officialRegisteredAt === null;
    let written: typeof current | null = null;
    let operation: string | null = null;
    try {
      await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sevenPurchaseOrders)
          .where(eq(sevenPurchaseOrders.id, poId)).limit(1).for('update');
        if (!locked) throw new OfficialRegistrationRace();
        if (initiallyUnregistered && locked.officialRegisteredAt !== null) {
          throw new OfficialRegistrationRace();
        }
        const decision = canWriteSevenPoOfficialDate(
          actor,
          locked.officialRegisteredAt,
          'F1',
          locked.projectId
        );
        if (!decision.allowed) {
          throw new OfficialRegistrationForbidden();
        }
        const isOverwrite = locked.officialRegisteredAt !== null;
        operation = isOverwrite ? 'seven_po:register_overwrite' : 'seven_po:register';
        const updated = { officialRegisteredAt: registeredAt.date, updatedAt: new Date() };
        const updateFilter = isOverwrite
          ? eq(sevenPurchaseOrders.id, poId)
          : and(
            eq(sevenPurchaseOrders.id, poId),
            isNull(sevenPurchaseOrders.officialRegisteredAt)
          );
        const updatedRows = await tx.update(sevenPurchaseOrders).set(updated)
          .where(updateFilter)
          .returning();
        if (updatedRows.length === 0) throw new OfficialRegistrationRace();
        written = updatedRows[0]!;
        await recordAuditEvent(tx, {
          projectId: locked.projectId,
          id: uuidv7(updated.updatedAt),
          actorUserId: user.id,
          action: 'SEVEN_PO_OFFICIALLY_REGISTERED',
          entityType: 'seven_purchase_order',
          entityId: poId,
          beforeState: locked,
          afterState: written,
          occurredAt: updated.updatedAt,
          requestMetadata: { operation }
        });
    });
    } catch (error) {
      if (error instanceof OfficialRegistrationForbidden) {
        return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
      }
      if (error instanceof OfficialRegistrationRace) {
        return context.json({
          error: '公式登録日が別の記録で登録されました',
          code: 'OFFICIAL_DATE_ALREADY_REGISTERED'
        }, 409);
      }
      throw error;
    }
    return context.json(written!);
  });

  app.post('/api/projects/:projectId/pre-order-references', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'pre_order:create', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (typeof body?.referenceCode !== 'string' || body.referenceCode.length === 0) {
      return context.json({ error: '参照コードが必要です', code: 'REFERENCE_CODE_REQUIRED' }, 422);
    }
    const receivedAt = parseOptionalDate(body?.originalReceivedAt);
    if (!receivedAt.ok) return context.json({ error: '原本受領日が不正です', code: 'INVALID_DATE' }, 422);

    const now = new Date();
    const referenceId = uuidv7(now);
    const reference = {
      id: referenceId,
      projectId,
      referenceCode: body.referenceCode,
      note: optionalText(body?.note),
      originalReceivedAt: receivedAt.date,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.insert(preOrderReferences).values(reference);
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'PRE_ORDER_REFERENCE_CREATED',
        entityType: 'pre_order_reference',
        entityId: referenceId,
        afterState: reference,
        occurredAt: now,
        requestMetadata: { operation: 'pre_order:create' }
      });
    });
    return context.json(reference, 201);
  });

  app.post('/api/pre-order-references/:preOrderId/promote', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const preOrderId = context.req.param('preOrderId');
    if (!isUuid(preOrderId)) {
      return context.json({
        error: '経路パラメータ（preOrderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [reference] = await db.select().from(preOrderReferences).where(eq(preOrderReferences.id, preOrderId)).limit(1);
    if (!reference) return context.json({ error: '先行発注参照が見つかりません', code: 'PRE_ORDER_REFERENCE_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'pre_order:promote', 'F1', reference.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (typeof body?.poNumber !== 'string' || body.poNumber.length === 0) {
      return context.json({ error: '発注番号が必要です', code: 'PO_NUMBER_REQUIRED' }, 422);
    }
    const receivedAt = parseOptionalDate(body?.originalReceivedAt);
    if (!receivedAt.ok) return context.json({ error: '原本受領日が不正です', code: 'INVALID_DATE' }, 422);
    const registeredAt = parseOptionalDate(body?.officialRegisteredAt);
    if (!registeredAt.ok) return context.json({ error: '公式登録日が不正です', code: 'INVALID_DATE' }, 422);

    const now = new Date();
    const poId = uuidv7(now);
    const purchaseOrder = {
      id: poId,
      projectId: reference.projectId,
      poNumber: body.poNumber,
      preOrderReferenceId: reference.id,
      originalReceivedAt: receivedAt.date ?? reference.originalReceivedAt,
      officialRegisteredAt: registeredAt.date,
      promotedAt: now,
      promotedByUserId: user.id,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.insert(sevenPurchaseOrders).values(purchaseOrder);
      await recordAuditEvent(tx, {
        projectId: reference.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'PRE_ORDER_PROMOTED',
        entityType: 'seven_purchase_order',
        entityId: poId,
        afterState: { ...purchaseOrder, promotedFromPreOrderId: reference.id },
        occurredAt: now,
        requestMetadata: { operation: 'pre_order:promote' }
      });
    });
    return context.json(purchaseOrder, 201);
  });

  // --------------------------------------------- M1: film supply orders (design
  // sections 5 and 6.1). Units are film vocabulary only.
  app.post('/api/projects/:projectId/film-supply-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'film_order:create', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (hasMalformedUuidInput(body, ['sevenPurchaseOrderId'], { rejectEmpty: true })) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    // P4 H7②: a blank code is numbered by the server (Idempotency-Key required).
    const codeInput = readOrderCodeInput(body?.code, context.req.header(IDEMPOTENCY_HEADER));
    if (!codeInput.ok) return context.json(codeInput.body, codeInput.status);
    const rawLines = Array.isArray(body?.lines) ? body.lines : [];
    const lines: OrderLineInput[] = [];
    for (const rawLine of rawLines) {
      const lineCheck = validateOrderLineInput('film', rawLine);
      if (!lineCheck.ok) return context.json({ error: lineCheck.message, code: lineCheck.code }, 422);
      lines.push(lineCheck.line);
    }
    // M7-SEC3 FIX 3: the G6 transaction terms are recorded at creation and are
    // read again by the maker purchase order approval. P0 R01: the term is a
    // required, explicit choice — 'undetermined' must be picked on purpose, so
    // an omitted term is refused instead of silently closing G6.
    const paymentTermsCheck = requiredPaymentTermsInput(body?.paymentTerms);
    if (!paymentTermsCheck.ok) {
      return context.json({ error: paymentTermsCheck.message, code: paymentTermsCheck.code }, 422);
    }

    // P2 R30: 希望納期・納品予定日 may be stated at creation (optional, calendar dates).
    const deliveryDates: { requestedDeliveryDate: string | null; plannedDeliveryDate: string | null } = {
      requestedDeliveryDate: null,
      plannedDeliveryDate: null
    };
    for (const key of ['requestedDeliveryDate', 'plannedDeliveryDate'] as const) {
      if (body?.[key] === undefined) continue;
      const parsed = parseCalendarDate(body[key]);
      if (!parsed.ok) {
        return context.json({
          error: '日付は「年-月-日」（例: 2026-12-01）の実在する日付で入力してください。変更する日付を 1 つ以上送ってください',
          code: 'DELIVERY_DATE_INVALID'
        }, 422);
      }
      deliveryDates[key] = parsed.value;
    }

    let sevenPurchaseOrderId: string | null = null;
    if (typeof body?.sevenPurchaseOrderId === 'string') {
      const [po] = await db.select().from(sevenPurchaseOrders)
        .where(and(eq(sevenPurchaseOrders.id, body.sevenPurchaseOrderId), eq(sevenPurchaseOrders.projectId, projectId)))
        .limit(1);
      if (!po) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 422);
      sevenPurchaseOrderId = po.id;
    }

    const now = new Date();
    const orderId = uuidv7(now);
    const order = {
      id: orderId,
      projectId,
      code: codeInput.mode === 'manual' ? codeInput.code : '',
      status: 'DRAFT' as const,
      sevenPurchaseOrderId,
      paymentTerms: paymentTermsCheck.value,
      holdReason: null,
      exceptionNote: null,
      ...deliveryDates,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    let autoAdvanced: AppliedAutoStep[] = [];
    let projectActivated = false;
    // p8/small Q7: the creation row first, then the project's activation (same time, ids drawn and sorted).
    const [createdAuditId, activatedAuditId] = [uuidv7(now), uuidv7(now)].sort() as [string, string];
    await db.transaction(async (tx) => {
      if (codeInput.mode === 'auto') order.code = await allocateFilmOrderCode(tx, project.code);
      await tx.insert(filmSupplyOrders).values(order);
      if (lines.length > 0) {
        const insertedLines = await tx.insert(filmSupplyOrderLines).values(lines.map((line) => ({
          id: uuidv7(now),
          filmSupplyOrderId: orderId,
          lineNumber: line.lineNumber,
          description: line.description,
          orderedQuantity: line.orderedQuantity,
          unit: line.unit
        }))).returning();
        // F-00: the deliveries screen reconstructs choices from audit events,
        // not direct order reads. Every line created with the order must emit
        // the same append-only event as a line added later.
        for (const line of insertedLines) {
          await recordAuditEvent(tx, {
            projectId,
            actorUserId: user.id,
            action: 'FILM_SUPPLY_ORDER_LINE_CREATED',
            entityType: 'film_supply_order_line',
            entityId: line.id,
            afterState: line,
            occurredAt: now,
            requestMetadata: { operation: 'film_order:create', filmSupplyOrderId: orderId }
          });
        }
      }
      await recordAuditEvent(tx, {
        projectId,
        id: createdAuditId,
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_CREATED',
        entityType: 'film_supply_order',
        entityId: orderId,
        afterState: { ...order, lineCount: lines.length, codeSource: codeInput.mode },
        occurredAt: now,
        requestMetadata: { operation: 'film_order:create' }
      });
      projectActivated = await activateProjectOnFirstOrder(tx, {
        projectId, orderId, actorUserId: user.id, now, auditId: activatedAuditId, operation: 'film_order:create'
      });
      // P1 R23: an order created against a registered and verified seven PO
      // is セブン化学発注書確認済 at once (same gate as the manual step).
      autoAdvanced = await applyAutoAdvance(tx, { orderId, actorUserId: user.id, trigger: 'film_order:create', now });
    });

    const createdLines = await db.select().from(filmSupplyOrderLines)
      .where(eq(filmSupplyOrderLines.filmSupplyOrderId, orderId));
    const createdStatus = autoAdvanced.length > 0 ? autoAdvanced[autoAdvanced.length - 1]!.to : order.status;
    return context.json({
      ...order,
      status: createdStatus,
      // P4 H7②: 'auto' when the server numbered the code, 'manual' when typed.
      codeSource: codeInput.mode,
      lines: createdLines,
      autoAdvanced,
      // p8/small Q7: true when this first order made the project 「有効」 (DRAFT → ACTIVE).
      projectActivated,
      // P0 R01 warning, now on the automatic step to SEVEN_PO_VERIFIED.
      warnings: undeterminedPaymentTermsWarnings(autoAdvanced, order.paymentTerms)
    }, 201);
  });

  // M7-SEC3 FIX 3: the G6 payment terms are the only mutable field on a film
  // supply order. P0 R01 (policy P-5): the assigned staff and the
  // representative may change them in any normal state until the
  // representative approves a maker purchase order for the order; after that
  // approval the terms are the ones the paper was approved against, so a
  // correction is a paper cancellation and a new approval. Every change is an
  // append-only audit row (before / after / order status / optional reason).
  app.patch('/api/film-supply-orders/:orderId/payment-terms', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) {
      return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    }

    const decision = canPerform(toActor(user), 'film_order:update_payment_terms', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const paymentTermsCheck = requiredPaymentTermsInput(body?.paymentTerms);
    if (!paymentTermsCheck.ok) {
      return context.json({ error: paymentTermsCheck.message, code: paymentTermsCheck.code }, 422);
    }
    let changeReason: string | null = null;
    if (body?.reason !== undefined && body?.reason !== null && body?.reason !== '') {
      const reasonCheck = normalizeRequiredReason(body.reason);
      if (!reasonCheck.ok) {
        return context.json({
          error: reasonCheck.tooLong
            ? `変更理由は${REASON_MAX_LENGTH}文字以下で入力してください`
            : '変更理由が空です。理由を書くか、欄を空のままにしてください',
          code: reasonCheck.tooLong ? 'PAYMENT_TERMS_REASON_TOO_LONG' : 'PAYMENT_TERMS_REASON_INVALID'
        }, 422);
      }
      changeReason = reasonCheck.text;
    }

    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      // The order row lock serializes this change with the CEO approval, which
      // re-reads the terms under the same lock: the approval can never certify
      // a term that changed while it was being decided.
      const [locked] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
      if (!locked || locked.deletedAt) return { kind: 'gone' as const };
      const [approvedPaper] = await tx.select({ id: makerPurchaseOrders.id, status: makerPurchaseOrders.status })
        .from(makerPurchaseOrders)
        .where(liveApprovedPaperOf([orderId]))
        .limit(1);
      const gate = evaluatePaymentTermsChange({
        orderStatus: String(locked.status),
        approvedPaperExists: approvedPaper !== undefined
      });
      if (!gate.ok) return { kind: 'locked' as const, gate, status: locked.status, makerPurchaseOrderId: approvedPaper?.id ?? null };

      const before = normalizePaymentTerms(locked.paymentTerms);
      if (before === paymentTermsCheck.value) return { kind: 'unchanged' as const, order: locked };
      const updated = { paymentTerms: paymentTermsCheck.value, updatedAt: now };
      await tx.update(filmSupplyOrders).set(updated).where(eq(filmSupplyOrders.id, orderId));
      await recordAuditEvent(tx, {
        projectId: locked.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED',
        entityType: 'film_supply_order',
        entityId: orderId,
        beforeState: { paymentTerms: before },
        afterState: { paymentTerms: paymentTermsCheck.value },
        occurredAt: now,
        requestMetadata: {
          operation: 'film_order:update_payment_terms',
          actorRole: user.role,
          orderStatus: locked.status,
          reason: changeReason
        }
      });
      // P1 R23: choosing the term on a 校了 order makes it 製造先発注準備完了.
      // The term is a fact of that one rule only, so no other step is taken here.
      const autoAdvanced = await applyAutoAdvance(tx, {
        orderId, actorUserId: user.id, trigger: 'film_order:update_payment_terms', now, onlyFrom: ['DUAL_APPROVED']
      });
      const status = autoAdvanced.length > 0 ? autoAdvanced[autoAdvanced.length - 1]!.to : locked.status;
      return { kind: 'updated' as const, order: { ...locked, ...updated, status }, autoAdvanced };
    });

    if (outcome.kind === 'gone') {
      return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    }
    if (outcome.kind === 'locked') {
      return context.json({
        error: outcome.gate.message,
        code: outcome.gate.code,
        reason: outcome.gate.reason,
        from: outcome.status,
        ...(outcome.makerPurchaseOrderId ? { makerPurchaseOrderId: outcome.makerPurchaseOrderId } : {})
      }, 422);
    }
    return context.json({
      ...outcome.order,
      paymentTermsLabel: PAYMENT_TERMS_LABELS_JA[normalizePaymentTerms(outcome.order.paymentTerms)],
      changed: outcome.kind === 'updated',
      autoAdvanced: outcome.kind === 'updated' ? outcome.autoAdvanced : []
    });
  });

  // P0 R01: the order list the dashboard's 「止まっている発注」 reads. Each open
  // order carries the reasons it needs attention; an 'undetermined' payment
  // term is one from creation on, because it will block the CEO approval.
  // Payment terms are public to every role on an assigned project (policy:
  // 決済条件は公開); amounts are not part of this answer.
  // P7 list: the source is film_supply_orders itself. `limit` + `cursor` are
  // opt-in keyset pagination; the default answer stays every live row, ordered
  // by code, for the existing reads. `order=desc` is the newest-first project
  // screen read and the cursor carries the project so it cannot cross lists.
  app.get('/api/projects/:projectId/film-supply-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'project:read', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    const [project] = await db.select({ id: projects.id, deletedAt: projects.deletedAt })
      .from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) {
      return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    }
    const onlyAttention = context.req.query('attention') === 'true';
    const rawOrder = context.req.query('order');
    const newestFirst = rawOrder === undefined ? false : rawOrder === 'desc';
    if (rawOrder !== undefined && rawOrder !== 'desc' && rawOrder !== 'asc') {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    let pageLimit: number | null = null;
    const rawLimit = context.req.query('limit');
    if (rawLimit !== undefined) {
      // Decimal integer syntax only: Number() admits exponent, hexadecimal,
      // sign-prefixed and whitespace-prefixed spellings with different meaning.
      if (!/^[1-9][0-9]*$/.test(rawLimit)) {
        return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
      }
      const requestedLimit = Number(rawLimit);
      if (requestedLimit > 100) {
        return context.json({
          error: ERROR_MESSAGES_JA.VALIDATION_FAILED,
          code: 'VALIDATION_FAILED'
        }, 422);
      }
      pageLimit = requestedLimit;
    }
    // Filtering after slicing can answer hasMore:true with a dead cursor.
    // The legacy all-rows attention read stays; paging it is refused instead.
    if (pageLimit !== null && onlyAttention) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    // The legacy default answer is ordered by code. Keyset continuation is the
    // newer newest-first contract, so its cursor never mixes two sort keys.
    if (pageLimit !== null && !newestFirst) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    let cursor: FilmOrderCursor | null = null;
    const rawCursor = context.req.query('cursor');
    if (rawCursor !== undefined) {
      if (pageLimit === null) {
        return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
      }
      cursor = decodeFilmOrderCursor(rawCursor);
      if (!cursor || cursor.projectId !== projectId) {
        return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
      }
    }
    const rows = await db.select({
      id: filmSupplyOrders.id,
      code: filmSupplyOrders.code,
      status: filmSupplyOrders.status,
      // The detail answer carries this identifier for staff, admin and auditor.
      // It is omitted below for viewer to keep the role's answer shape.
      sevenPurchaseOrderId: filmSupplyOrders.sevenPurchaseOrderId,
      paymentTerms: filmSupplyOrders.paymentTerms,
      // P2 R30: delivery dates are work facts (not amounts) — every reader of the list sees them.
      requestedDeliveryDate: filmSupplyOrders.requestedDeliveryDate,
      plannedDeliveryDate: filmSupplyOrders.plannedDeliveryDate,
      createdAt: filmSupplyOrders.createdAt,
      updatedAt: filmSupplyOrders.updatedAt,
      // The exact database text keeps sub-millisecond ties inside the cursor.
      cursorCreatedAt: sql<string>`${filmSupplyOrders.createdAt}::text`,
      lineCount: sql<number>`(
        select count(*)::int from ${filmSupplyOrderLines}
        where ${filmSupplyOrderLines.filmSupplyOrderId} = ${filmSupplyOrders.id}
      )`
    }).from(filmSupplyOrders)
      .where(and(
        eq(filmSupplyOrders.projectId, projectId),
        isNull(filmSupplyOrders.deletedAt),
        // Descending continuation asks for rows below the page's last key;
        // the legacy ascending read uses rows above it.
        cursor && newestFirst
          ? or(
              // Comparing the exact timestamp text as timestamptz preserves
              // microseconds; a Date parameter would round to milliseconds.
              sql`${filmSupplyOrders.createdAt} < ${cursor.createdAt}::timestamptz`,
              and(
                sql`${filmSupplyOrders.createdAt} = ${cursor.createdAt}::timestamptz`,
                lt(filmSupplyOrders.id, cursor.id)
              )
            )
          : cursor
            ? or(
                sql`${filmSupplyOrders.createdAt} > ${cursor.createdAt}::timestamptz`,
                and(
                  sql`${filmSupplyOrders.createdAt} = ${cursor.createdAt}::timestamptz`,
                  gt(filmSupplyOrders.id, cursor.id)
                )
              )
            : undefined
      ))
      .orderBy(...(newestFirst
        ? [desc(filmSupplyOrders.createdAt), desc(filmSupplyOrders.id)]
        : [asc(filmSupplyOrders.code), asc(filmSupplyOrders.id)]))
      // INT_MAX means "no page limit" for the legacy default answer; the
      // database's own integer range is the ceiling, not a product cap.
      .limit(pageLimit === null ? 2_147_483_647 : pageLimit + 1);
    const hasMore = pageLimit !== null && rows.length > pageLimit;
    const pageRows = pageLimit === null ? rows : rows.slice(0, pageLimit);
    const approvedPapers = rows.length === 0 ? [] : await db.select({ filmSupplyOrderId: makerPurchaseOrders.filmSupplyOrderId })
      .from(makerPurchaseOrders)
      .where(liveApprovedPaperOf(rows.map((row) => row.id)));
    const approvedOrderIds = new Set(approvedPapers.map((paper) => paper.filmSupplyOrderId));
    const orders = pageRows.map((row) => {
      const paymentTerms = normalizePaymentTerms(row.paymentTerms);
      // P4 server2: the same rule the representative queue's `blocked` applies.
      const attention = paymentTermsAttention({ orderStatus: String(row.status), paymentTerms: row.paymentTerms });
      const { cursorCreatedAt, ...order } = row;
      const responseOrder = user.role === 'viewer'
        // Viewer detail answers omit the seven-PO identifier; list follows.
        ? Object.fromEntries(Object.entries(order).filter(([key]) => key !== 'sevenPurchaseOrderId'))
        : order;
      return {
        ...responseOrder,
        paymentTerms,
        paymentTermsLabel: PAYMENT_TERMS_LABELS_JA[paymentTerms],
        paymentTermsEditable: evaluatePaymentTermsChange({
          orderStatus: String(row.status),
          approvedPaperExists: approvedOrderIds.has(row.id)
        }).ok,
        attention
      };
    });
    const lastRow = pageRows.at(-1);
    return context.json({
      orders: onlyAttention ? orders.filter((order) => order.attention.length > 0) : orders,
      count: orders.length,
      pagination: {
        hasMore,
        nextCursor: hasMore && lastRow && !onlyAttention
          ? encodeFilmOrderCursor(projectId, lastRow.cursorCreatedAt, lastRow.id)
          : null
      }
    });
  });

  app.post('/api/film-supply-orders/:orderId/lines', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order_line:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const lineCheck = validateOrderLineInput('film', body);
    if (!lineCheck.ok) return context.json({ error: lineCheck.message, code: lineCheck.code }, 422);

    const now = new Date();
    const lineId = uuidv7(now);
    const line = {
      id: lineId,
      filmSupplyOrderId: orderId,
      lineNumber: lineCheck.line.lineNumber,
      description: lineCheck.line.description,
      orderedQuantity: lineCheck.line.orderedQuantity,
      unit: lineCheck.line.unit
    };
    await db.transaction(async (tx) => {
      await tx.insert(filmSupplyOrderLines).values(line);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_LINE_CREATED',
        entityType: 'film_supply_order_line',
        entityId: lineId,
        afterState: line,
        occurredAt: now,
        requestMetadata: { operation: 'film_order_line:create', filmSupplyOrderId: orderId }
      });
    });
    return context.json(line, 201);
  });

  app.post('/api/film-supply-orders/:orderId/deliveries', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_delivery:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (hasMalformedUuidInput(body, ['filmSupplyOrderLineId'])) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const unitCheck = validateUnit(body?.unit, 'film');
    if (!unitCheck.ok) return context.json({ error: unitCheck.message, code: unitCheck.code }, 422);
    const quantityCheck = validateQuantity(body?.deliveredQuantity);
    if (!quantityCheck.ok) return context.json({ error: quantityCheck.message, code: quantityCheck.code }, 422);
    if (typeof body?.filmSupplyOrderLineId !== 'string' || body.filmSupplyOrderLineId.length === 0) {
      return context.json({ error: '明細IDが必要です', code: 'FILM_ORDER_LINE_REQUIRED' }, 422);
    }
    const deliveredAt = parseOptionalDate(body?.deliveredAt);
    if (!deliveredAt.ok) return context.json({ error: '納期日が不正です', code: 'INVALID_DATE' }, 422);
    if (body?.deliverySequence !== undefined
      && (typeof body.deliverySequence !== 'number' || !Number.isInteger(body.deliverySequence) || body.deliverySequence <= 0
        || body.deliverySequence > POSTGRES_INTEGER_MAX)) {
      return context.json({ error: '納品連番は正の整数です', code: 'INVALID_DELIVERY_SEQUENCE' }, 422);
    }

    const [line] = await db.select().from(filmSupplyOrderLines)
      .where(and(
        eq(filmSupplyOrderLines.id, body.filmSupplyOrderLineId),
        eq(filmSupplyOrderLines.filmSupplyOrderId, orderId)
      )).limit(1);
    if (!line) return context.json({ error: '明細が見つかりません', code: 'FILM_ORDER_LINE_NOT_FOUND' }, 422);
    if (unitCheck.unit !== line.unit) {
      return context.json({
        error: `納品単位は明細単位（${UNIT_LABELS_JA[line.unit as MeasureUnit] ?? '明細の単位'}）と一致させてください`,
        code: 'DELIVERY_UNIT_MISMATCH',
        lineUnit: line.unit,
        deliveredUnit: unitCheck.unit
      }, 422);
    }

    const [existing] = await db.select({ maxSequence: sql<number>`coalesce(max(${filmDeliveries.deliverySequence}), 0)` })
      .from(filmDeliveries)
      .where(eq(filmDeliveries.filmSupplyOrderLineId, line.id));
    const sequence = body?.deliverySequence ?? (existing?.maxSequence ?? 0) + 1;
    if (body?.deliverySequence !== undefined) {
      const [clash] = await db.select({ id: filmDeliveries.id })
        .from(filmDeliveries)
        .where(and(
          eq(filmDeliveries.filmSupplyOrderLineId, line.id),
          eq(filmDeliveries.deliverySequence, sequence)
        )).limit(1);
      if (clash) {
        return context.json({ error: '納品連番が重複しています', code: 'DELIVERY_SEQUENCE_EXISTS' }, 422);
      }
    }

    const now = new Date();
    const deliveryId = uuidv7(now);
    const delivery = {
      id: deliveryId,
      filmSupplyOrderId: orderId,
      filmSupplyOrderLineId: line.id,
      unit: unitCheck.unit,
      deliveredQuantity: toQuantityString(quantityCheck.quantity),
      deliverySequence: sequence,
      deliveredAt: deliveredAt.date ?? now,
      carrierReference: optionalText(body?.carrierReference),
      note: optionalText(body?.note),
      createdAt: now
    };

    await db.transaction(async (tx) => {
      await tx.insert(filmDeliveries).values(delivery);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILM_DELIVERY_RECORDED',
        entityType: 'film_delivery',
        entityId: deliveryId,
        afterState: delivery,
        occurredAt: now,
        requestMetadata: { operation: 'film_delivery:create', filmSupplyOrderId: orderId }
      });
    });

    const [created] = await db.select().from(filmDeliveries).where(eq(filmDeliveries.id, deliveryId)).limit(1);
    return context.json(created ?? delivery, 201);
  });

  app.post('/api/film-supply-orders/:orderId/transitions', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:transition', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は遷移できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }
    if (order.status === 'CANCELLATION_REVIEW') {
      return context.json({
        error: '取消レビューは専用の解決操作でのみ終了できます',
        code: 'CANCELLATION_REVIEW_RESOLUTION_REQUIRED',
        resolutionEndpoint: 'POST /api/film-supply-orders/:orderId/cancellation-review-resolve'
      }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (typeof body?.to !== 'string' || !ALL_FILM_SUPPLY_ORDER_STATES.includes(body.to)) {
      return context.json({ error: '遷移先状態が不正です', code: 'UNKNOWN_STATE' }, 422);
    }
    const target = body.to as FilmSupplyOrderState;

    // M7 security fix S1: the maker purchase-order chain is written only by the
    // dedicated M4 endpoints (CEO approval, send evidence, acceptance evidence).
    // Naming one of these states here would freeze paper nobody approved, record
    // a send nobody proved or an acceptance nobody verified.
    const makerChainRefusal = makerChainTransitionRefusal(target);
    if (!makerChainRefusal.ok) {
      return context.json({ error: makerChainRefusal.message, code: makerChainRefusal.code }, 422);
    }

    const transition = transitionFilmSupplyOrder(order.status, target);
    if (!transition.ok) {
      return context.json({ error: '許可されていない状態遷移です', code: 'INVALID_TRANSITION', from: order.status, to: target }, 422);
    }

    // P1 R23 (P-9): 校正ゲラ準備完了 / 校了確認待ち / 製造先発注準備完了 are
    // reached automatically once their facts exist; nobody presses them. The
    // states and every rule behind them stay — the automatic step is still one
    // normal step under the same gates. Change-review resolution is an exception
    // exit, not a step, and stays manual.
    if (isAutoOnlyManualTarget(order.status, target)) {
      return context.json({
        error: 'この段階は条件がそろうと自動で進みます。手で進める必要はありません',
        code: 'AUTO_TRANSITION_ONLY',
        from: order.status,
        to: target,
        autoAdvanceEndpoint: 'POST /api/film-supply-orders/:orderId/auto-advance'
      }, 422);
    }

    // M5: assuming a receipt without issue is never a generic transition. It is
    // a manual recording action with a required note and an evidence-free
    // acknowledgment, recorded by its own endpoint so nothing here can move an
    // order into the terminal state implicitly (design sections 5.5 and 13
    // item 1).
    if (target === 'FILM_RECEIPT_ASSUMED_NO_ISSUE') {
      return context.json({
        error: '受領確認（問題なしとみなす）は専用の記録操作でのみ行えます',
        code: 'RECEIPT_ASSUMPTION_ACTION_REQUIRED'
      }, 422);
    }

    if (target === 'SEVEN_PO_VERIFIED') {
      if (!order.sevenPurchaseOrderId) {
        return context.json({ error: 'セブン発注書の紐付けが必要です', code: 'SEVEN_PO_REQUIRED' }, 422);
      }
      const [po] = await db.select().from(sevenPurchaseOrders)
        .where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1);
      if (!po) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 422);
      // M7 security fix S4: the same precedence gate the official artifacts and
      // the supply-order registration use. The date axis is still evaluated
      // first and reads official_registered_at ONLY (T-06) — a recorded
      // checklist never substitutes for the missing date — and the authenticity
      // axis now also has to be open, so a PO nobody verified through the
      // checklist cannot move the order forward.
      const gate = evaluateSevenPoPrecedenceGate(po);
      if (!gate.ok) {
        return context.json({ error: gate.message, code: gate.code }, 422);
      }
    }

    // CHANGE_REVIEW's restart targets sit after the seven-PO verification
    // boundary. A legacy row that entered review before that boundary cannot
    // use review resolution to leapfrog the registered-and-verified PO gate.
    if (order.status === 'CHANGE_REVIEW'
      && (target === 'ARTWORK_RECEIVED' || target === 'PROOF_READY' || target === 'APPROVAL_PENDING')) {
      if (!order.sevenPurchaseOrderId) {
        return context.json({ error: 'セブン発注書の紐付けが必要です', code: 'SEVEN_PO_REQUIRED' }, 422);
      }
      const [po] = await db.select().from(sevenPurchaseOrders)
        .where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1);
      if (!po) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 422);
      const gate = evaluateSevenPoPrecedenceGate(po);
      if (!gate.ok) return context.json({ error: gate.message, code: gate.code }, 422);
    }

    // M3: leaving the approval chain for maker ordering requires the derived
    // dual-approval gate to be open right now, not just a status that was set
    // when both approvals existed (T-13). A revocation closes it again.
    //
    // M7-SEC3 FIX 2: DUAL_APPROVED is under the same live gate. The status is
    // the derived conclusion of the approval log — the dedicated approval
    // endpoint writes it the moment the gate closes — so naming it here is only
    // legitimate for the recovery path where the gate closed while the order sat
    // in an exception state and the automatic advance never fired. Without this
    // check any staff member could freeze "dual approved" onto an order nobody
    // approved twice.
    if (target === 'MAKER_PO_READY' || target === 'DUAL_APPROVED') {
      // Re-review N1: the manual recovery uses the same review-scoped gate as
      // the automatic steps — after a change review, 校了 needs re-approval.
      const { gate: approvalGate, reviewStartedAt } = await loadReviewScopedApprovalGate(db, orderId);
      if (!approvalGate.dualApproved) {
        return context.json({
          error: '全デザインの両組織承認が必要です',
          code: 'DUAL_APPROVAL_REQUIRED',
          missingApprovals: approvalGate.missingApprovals,
          ...(reviewStartedAt ? { reapprovalRequiredSince: reviewStartedAt } : {}),
          ...(target === 'DUAL_APPROVED'
            ? {
                dualApprovedRecordedOnlyViaApprovalEndpoint:
                  'POST /api/artwork-revisions/:revisionId/approvals'
              }
            : {})
        }, 422);
      }
    }

    const holdReasonCheck = target === 'ON_HOLD'
      ? normalizeRequiredReason(body?.holdReason ?? body?.reason)
      : { ok: true as const, text: null as string | null };
    if (target === 'ON_HOLD' && !holdReasonCheck.ok) {
      return context.json({
        error: holdReasonCheck.tooLong
          ? `保留理由は${REASON_MAX_LENGTH}文字以下で入力してください`
          : '保留理由は必須です',
        code: holdReasonCheck.tooLong ? 'HOLD_REASON_TOO_LONG' : 'HOLD_REASON_REQUIRED'
      }, 422);
    }

    // Y2: an order must carry at least one delivery row before it is called 納品済み.
    // The normal screen records those rows in the same submit; this only closes the
    // legacy/import hole where status moved while the evidence rows stayed at zero.
    if (target === 'FILM_DELIVERED') {
      const [deliveryRow] = await db.select({ id: filmDeliveries.id })
        .from(filmDeliveries)
        .where(eq(filmDeliveries.filmSupplyOrderId, orderId))
        .limit(1);
      if (!deliveryRow) {
        return context.json({
          error: '納品の記録がないため「納品済み」にできません。納品の明細を記録してから進めてください。',
          code: 'DELIVERY_ROWS_REQUIRED'
        }, 409);
      }
    }

    // P0 R12: the reason for moving on without the expected evidence used to be
    // a confirmation-only field that was thrown away. It is now kept in the
    // transition's audit row (optional; blank means none was given).
    let evidenceNote: string | null = null;
    if (body?.evidenceNote !== undefined && body?.evidenceNote !== null && body?.evidenceNote !== '') {
      const noteCheck = normalizeRequiredReason(body.evidenceNote);
      if (!noteCheck.ok && noteCheck.tooLong) {
        return context.json({
          error: `証跡がないまま進める理由は${REASON_MAX_LENGTH}文字以下で入力してください`,
          code: 'EVIDENCE_NOTE_TOO_LONG'
        }, 422);
      }
      evidenceNote = noteCheck.ok ? noteCheck.text : null;
    }

    const now = new Date();
    const holdReason = holdReasonCheck.ok ? holdReasonCheck.text : null;
    const updated = { status: target, holdReason, updatedAt: now };
    let autoAdvanced: AppliedAutoStep[] = [];
    try {
      await db.transaction(async (tx) => {
        const [current] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
        if (!current || current.deletedAt || current.status !== order.status) {
          throw new FilmOrderTransitionConflict();
        }
        if (!transitionFilmSupplyOrder(current.status, target).ok) {
          throw new FilmOrderTransitionConflict();
        }
        if (target === 'FILM_DELIVERED') {
          // Defense in depth only: the append-only delivery trigger makes this
          // branch unreachable today, because a row present at the precheck cannot
          // be deleted before this locked recheck. Keep it so the status fact is
          // still protected if the storage contract changes.
          const [lockedDeliveryRow] = await tx.select({ id: filmDeliveries.id })
            .from(filmDeliveries)
            .where(eq(filmDeliveries.filmSupplyOrderId, orderId))
            .limit(1).for('update');
          if (!lockedDeliveryRow) throw new DeliveryRowsRequired();
        }
        const updatedRows = await tx.update(filmSupplyOrders).set(updated)
          .where(and(
            eq(filmSupplyOrders.id, orderId),
            eq(filmSupplyOrders.status, current.status)
          ))
          .returning({ id: filmSupplyOrders.id });
        if (updatedRows.length === 0) throw new FilmOrderTransitionConflict();
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
          entityType: 'film_supply_order',
          entityId: orderId,
          beforeState: { status: current.status, holdReason: current.holdReason },
          afterState: { status: target, holdReason, ...(evidenceNote ? { evidenceNote } : {}) },
          occurredAt: now,
          requestMetadata: { operation: 'film_order:transition', holdReason, ...(evidenceNote ? { evidenceNote } : {}) }
        });
        // P1 R23: a manual step out of a normal state may make the next
        // automatic steps due (e.g. デザインデータ受領 with a proof already
        // registered). Exception exits land exactly where they were sent.
        if (!isExceptionFilmSupplyOrderState(current.status)) {
          autoAdvanced = await applyAutoAdvance(tx, { orderId, actorUserId: user.id, trigger: 'film_order:transition', now });
        }
      });
    } catch (error) {
      if (error instanceof AutoAdvanceConflict) {
        return context.json({
          error: '発注状態がすでに変わっています',
          code: 'FILM_ORDER_STATE_CHANGED',
          from: order.status,
          to: target
        }, 409);
      }
      if (error instanceof FilmOrderTransitionConflict) {
        return context.json({
          error: '発注状態がすでに変わっています',
          code: 'FILM_ORDER_STATE_CHANGED',
          from: order.status,
          to: target
        }, 409);
      }
      if (error instanceof DeliveryRowsRequired) {
        return context.json({
          error: '納品の記録がないため「納品済み」にできません。納品の明細を記録してから進めてください。',
          code: 'DELIVERY_ROWS_REQUIRED'
        }, 409);
      }
      throw error;
    }
    // P0 R01: an order that reaches the verified seven PO with its payment term
    // still 'undetermined' is moved on, but the answer warns that the CEO
    // approval will be refused until the term is chosen.
    const warnings = target === 'SEVEN_PO_VERIFIED' && normalizePaymentTerms(order.paymentTerms) === 'undetermined'
      ? [{
          code: 'PAYMENT_TERMS_UNDETERMINED',
          message: '支払条件が「未定」のままです。代表承認の前に「前払い」または「納品後払い」を選んでください'
        }]
      : [];
    const finalStatus = autoAdvanced.length > 0 ? autoAdvanced[autoAdvanced.length - 1]!.to : target;
    return context.json({
      ...order,
      ...updated,
      status: finalStatus,
      ...(evidenceNote ? { evidenceNote } : {}),
      warnings,
      autoAdvanced
    });
  });

  // P1 R23: the automatic steps, read (why is this order not moving?) and
  // applied (re-evaluate now — e.g. after a hold was released to an origin
  // whose facts already allow the next step, or for orders created before P1).
  async function loadAutoAdvanceTarget(context: any) {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return { response: context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401) };
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return {
        response: context.json({
          error: '経路パラメータ（orderId）はUUIDである必要があります',
          code: 'INVALID_PATH_PARAMETER'
        }, 400)
      };
    }
    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) {
      return { response: context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404) };
    }
    const decision = canPerform(toActor(user), 'film_order:transition', 'F1', order.projectId);
    if (!decision.allowed) return { response: context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403) };
    return { user, order };
  }

  app.get('/api/film-supply-orders/:orderId/auto-advance', async (context) => {
    const target = await loadAutoAdvanceTarget(context);
    if ('response' in target) return target.response;
    const { order } = target;
    const facts = await loadAutoAdvanceFacts(db, order, { lockSevenPo: false });
    const plan = planAutoAdvance(order.status, facts);
    const manualTarget = MANUAL_NEXT_STEP[plan.finalStatus as FilmOrderStatus] ?? null;
    return context.json({
      orderId: order.id,
      status: order.status,
      statusLabel: FILM_SUPPLY_ORDER_STATUS_LABELS[order.status as FilmOrderStatus] ?? null,
      plannedSteps: plan.steps,
      nextAutomatic: plan.nextAutomatic,
      manualNext: manualTarget
        ? { target: manualTarget, label: FILM_SUPPLY_ORDER_STATUS_LABELS[manualTarget] }
        : null
    });
  });

  app.post('/api/film-supply-orders/:orderId/auto-advance', async (context) => {
    const target = await loadAutoAdvanceTarget(context);
    if ('response' in target) return target.response;
    const { user, order } = target;
    const body = await context.req.json().catch(() => null) as unknown;
    const contextRefusal = projectContextRefusal(body, order.projectId);
    if (contextRefusal) return context.json(contextRefusal, 409);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は遷移できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }
    const now = new Date();
    try {
      const steps = await db.transaction(async (tx) => (
        applyAutoAdvance(tx, { orderId: order.id, actorUserId: user.id, trigger: 'film_order:auto_advance', now })
      ));
      return context.json({
        orderId: order.id,
        from: order.status,
        status: steps.length > 0 ? steps[steps.length - 1]!.to : order.status,
        steps
      });
    } catch (error) {
      if (error instanceof AutoAdvanceConflict) {
        return context.json({ error: '発注状態がすでに変わっています', code: 'FILM_ORDER_STATE_CHANGED' }, 409);
      }
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'FILM_ORDER_LOCK_CONFLICT' }, 409);
      }
      throw error;
    }
  });

  // Holds are a recovery side-channel, not a shortcut around the maker chain.
  // The API keeps the origin from the append-only transition audit row and lets
  // only the representative release the hold to that same normal state.
  app.post('/api/film-supply-orders/:orderId/hold-release', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:release_hold', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は解除できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    if (order.status !== 'ON_HOLD') {
      return context.json({ error: '保留中の発注ではありません', code: 'ORDER_NOT_ON_HOLD', from: order.status }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    const reasonCheck = normalizeRequiredReason(body?.reason);
    if (!reasonCheck.ok) {
      return context.json({
        error: reasonCheck.tooLong
          ? `保留解除理由は${REASON_MAX_LENGTH}字以下で入力してください`
          : '保留解除理由（reason）は必須です',
        code: reasonCheck.tooLong ? 'HOLD_RELEASE_REASON_TOO_LONG' : 'HOLD_RELEASE_REASON_REQUIRED'
      }, 422);
    }
    const reason = reasonCheck.text;
    const requestedResume = body?.resumeStatus;

    const now = new Date();
    let releasedStatus: NormalFilmSupplyOrderState | null = null;
    let holdEventId: string | null = null;
    try {
      await db.transaction(async (tx) => {
        const [current] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
        if (!current || current.deletedAt || current.status !== 'ON_HOLD') {
          throw new HoldReleaseStateConflict();
        }

        // The append-only hold event is read only after the order row is locked,
        // so a concurrent re-hold cannot change the origin this decision uses.
        const [holdEvent] = await tx.select({
          id: auditEvents.id,
          beforeState: auditEvents.beforeState,
          afterState: auditEvents.afterState
        }).from(auditEvents)
          .where(and(
            eq(auditEvents.entityType, 'film_supply_order'),
            eq(auditEvents.entityId, orderId),
            eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
            sql`${auditEvents.afterState} ->> 'status' = 'ON_HOLD'`
          ))
          .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
          .limit(1);
        const originState = (holdEvent?.afterState as { status?: unknown } | null)?.status === 'ON_HOLD'
          ? filmSupplyOrderStateForValue((holdEvent?.beforeState as { status?: unknown } | null)?.status)
          : undefined;

        let targetState: NormalFilmSupplyOrderState;
        let paperRecoveryToReady = false;
        if (originState) {
          targetState = originState;
          if (
            originState === 'APPROVED_FOR_MANUAL_SEND'
            || originState === 'MAKER_PO_SENT_MANUALLY'
            || originState === 'MAKER_PO_ACCEPTED'
          ) {
            const [activePaper] = await tx.select({ id: makerPurchaseOrders.id })
              .from(makerPurchaseOrders)
              .where(and(
                eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
                ne(makerPurchaseOrders.status, 'CANCELLED'),
                isNull(makerPurchaseOrders.deletedAt)
              ))
              .limit(1)
              .for('update');
            if (!activePaper) {
              targetState = 'MAKER_PO_READY';
              paperRecoveryToReady = true;
            }
          }
          if (!paperRecoveryToReady && requestedResume !== undefined && requestedResume !== targetState) {
            throw new HoldReleaseTargetInvalid();
          }
          // A cleaned maker origin may name either its historical origin or the
          // effective recovery target; both intentionally resolve to READY.
          if (
            paperRecoveryToReady
            && requestedResume !== undefined
            && requestedResume !== originState
            && requestedResume !== 'MAKER_PO_READY'
          ) {
            throw new HoldReleaseTargetInvalid();
          }
        } else {
          if (requestedResume === undefined || requestedResume === null) {
            throw new HoldReleaseOriginUnknown();
          }
          if (!isLegacyHoldReleaseTarget(requestedResume)) throw new HoldReleaseTargetInvalid();
          targetState = requestedResume;

          if (targetState === 'APPROVED_FOR_MANUAL_SEND'
            || targetState === 'MAKER_PO_SENT_MANUALLY'
            || targetState === 'MAKER_PO_ACCEPTED') {
            const [activePo] = await tx.select({ status: makerPurchaseOrders.status })
              .from(makerPurchaseOrders)
              .where(and(
                eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
                ne(makerPurchaseOrders.status, 'CANCELLED')
              ))
              .orderBy(desc(makerPurchaseOrders.createdAt), desc(makerPurchaseOrders.id))
              .limit(1);
            if (activePo?.status !== targetState) throw new HoldReleaseEvidenceMismatch();
          }
        }

        if (!transitionFilmSupplyOrder(current.status, targetState, targetState).ok) {
          throw new HoldReleaseTargetInvalid();
        }
        const updatedRows = await tx.update(filmSupplyOrders)
          .set({ status: targetState, holdReason: null, updatedAt: now })
          .where(and(
            eq(filmSupplyOrders.id, orderId),
            eq(filmSupplyOrders.status, 'ON_HOLD')
          ))
          .returning({ id: filmSupplyOrders.id });
        if (updatedRows.length === 0) throw new HoldReleaseStateConflict();
        releasedStatus = targetState;
        holdEventId = holdEvent?.id ?? null;
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'FILM_SUPPLY_ORDER_HOLD_RELEASED',
          entityType: 'film_supply_order',
          entityId: orderId,
          beforeState: { status: current.status, holdReason: current.holdReason },
          afterState: { status: targetState, holdReason: null },
          occurredAt: now,
          requestMetadata: {
            operation: 'film_order:release_hold',
            reason,
            holdEventId,
            ...(paperRecoveryToReady ? {
              originState,
              intendedReverseRecovery: 'no_active_maker_po_after_cleanup'
            } : {}),
            ...(originState ? {} : { legacyResumeStatus: targetState })
          }
        });
      });
    } catch (error) {
      if (error instanceof HoldReleaseStateConflict) {
        return context.json({ error: '保留状態がすでに変わりました', code: 'HOLD_RELEASE_STATE_CONFLICT' }, 409);
      }
      if (error instanceof HoldReleaseOriginUnknown) {
        return context.json({
          error: '保留直前の状態を確認できないため、復帰先（resumeStatus）の指定が必要です',
          code: 'HOLD_ORIGIN_UNKNOWN'
        }, 422);
      }
      if (error instanceof HoldReleaseTargetInvalid) {
        return context.json({
          error: '復帰先（resumeStatus）は直前状態、または整理済み maker origin 回復では MAKER_PO_READY のみ指定できます',
          code: 'HOLD_RESUME_STATUS_INVALID'
        }, 422);
      }
      if (error instanceof HoldReleaseEvidenceMismatch) {
        return context.json({
          error: '復帰先のメーカー発注状態に対応する有効な証跡がありません',
          code: 'HOLD_RESUME_EVIDENCE_MISMATCH'
        }, 422);
      }
      throw error;
    }
    return context.json({ ...order, status: releasedStatus!, holdReason: null, updatedAt: now });
  });

  // CANCELLATION_REVIEW is a representative-owned side-channel. The generic
  // transition endpoint refuses every exit; this endpoint resolves it to the
  // exact entry origin or closes the film order as CANCELLED in one audit row.
  app.post('/api/film-supply-orders/:orderId/cancellation-review-resolve', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:resolve_cancellation_review', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: 'すでに取消終了しています', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    if (order.status !== 'CANCELLATION_REVIEW') {
      return context.json({
        error: '取消レビュー中の発注ではありません',
        code: 'ORDER_NOT_IN_CANCELLATION_REVIEW',
        from: order.status
      }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    const outcome = body?.outcome;
    if (outcome !== 'resume' && outcome !== 'cancel') {
      return context.json({
        error: '処理結果（outcome）は resume または cancel です',
        code: 'CANCELLATION_OUTCOME_INVALID'
      }, 422);
    }
    const reasonCheck = normalizeRequiredReason(body?.reason);
    if (!reasonCheck.ok) {
      return context.json({
        error: reasonCheck.tooLong
          ? `取消レビュー処理理由は${REASON_MAX_LENGTH}字以下で入力してください`
          : '取消レビュー処理理由（reason）は必須です',
        code: reasonCheck.tooLong ? 'CANCELLATION_REASON_TOO_LONG' : 'CANCELLATION_REASON_REQUIRED'
      }, 422);
    }

    const now = new Date();
    let resolvedStatus: string | null = null;
    let reviewEventId: string | null = null;
    try {
      await db.transaction(async (tx) => {
        const [current] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
        if (!current || current.deletedAt || current.status !== 'CANCELLATION_REVIEW') {
          throw new CancellationReviewStateConflict();
        }

        // Origin is read after the order lock so a concurrent re-entry cannot
        // change the state this resolution names in its audit evidence.
        const [reviewEvent] = await tx.select({
          id: auditEvents.id,
          beforeState: auditEvents.beforeState,
          afterState: auditEvents.afterState
        }).from(auditEvents)
          .where(and(
            eq(auditEvents.entityType, 'film_supply_order'),
            eq(auditEvents.entityId, orderId),
            eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
            sql`${auditEvents.afterState} ->> 'status' = 'CANCELLATION_REVIEW'`
          ))
          .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
          .limit(1);
        const origin = (reviewEvent?.afterState as { status?: unknown } | null)?.status === 'CANCELLATION_REVIEW'
          ? filmSupplyOrderStateForValue((reviewEvent?.beforeState as { status?: unknown } | null)?.status)
          : undefined;
        let cleanedMakerOrigin = false;
        let activePaper: { id: string } | undefined;
        if (
          origin !== undefined
          && (
            origin === 'APPROVED_FOR_MANUAL_SEND'
            || origin === 'MAKER_PO_SENT_MANUALLY'
            || origin === 'MAKER_PO_ACCEPTED'
          )
        ) {
          const [paper] = await tx.select({ id: makerPurchaseOrders.id })
            .from(makerPurchaseOrders)
            .where(and(
              eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
              ne(makerPurchaseOrders.status, 'CANCELLED'),
              isNull(makerPurchaseOrders.deletedAt)
            ))
            .limit(1)
            .for('update');
          activePaper = paper;
          cleanedMakerOrigin = !paper;
        }
        const requestedResume = body?.resumeStatus;
        const requestForStateRule = cleanedMakerOrigin
          && (requestedResume === origin || requestedResume === 'MAKER_PO_READY')
          ? undefined
          : requestedResume;
        if (
          origin !== undefined
          && outcome === 'resume'
          && (
            (cleanedMakerOrigin && requestedResume !== undefined
              && requestedResume !== origin && requestedResume !== 'MAKER_PO_READY')
            || (!cleanedMakerOrigin && requestedResume === 'MAKER_PO_READY' && origin !== 'MAKER_PO_READY')
          )
        ) {
          throw new CancellationReviewResolutionInvalid(
            'CANCELLATION_RESUME_TARGET_INVALID',
            cleanedMakerOrigin
              ? 'resumeStatus must name the review origin or MAKER_PO_READY when cleaned maker recovery applies'
              : 'resumeStatus must name the exact review origin while its live maker paper remains'
          );
        }
        const resolution = resolveCancellationReview(outcome, origin, requestForStateRule);
        if (!resolution.ok) {
          throw new CancellationReviewResolutionInvalid(resolution.code, resolution.message);
        }
        let resumeTarget = resolution.target;
        let paperRecoveryToReady = false;
        if (
          origin !== undefined
          && resolution.target === origin
          && (
            origin === 'APPROVED_FOR_MANUAL_SEND'
            || origin === 'MAKER_PO_SENT_MANUALLY'
            || origin === 'MAKER_PO_ACCEPTED'
          )
        ) {
          if (!activePaper) {
            resumeTarget = 'MAKER_PO_READY';
            paperRecoveryToReady = true;
          }
        }

        if (origin === undefined && resolution.target !== 'CANCELLED'
          && (resolution.target === 'APPROVED_FOR_MANUAL_SEND'
            || resolution.target === 'MAKER_PO_SENT_MANUALLY'
            || resolution.target === 'MAKER_PO_ACCEPTED')) {
          const [activePo] = await tx.select({ status: makerPurchaseOrders.status })
            .from(makerPurchaseOrders)
            .where(and(
              eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
              ne(makerPurchaseOrders.status, 'CANCELLED')
            ))
            .orderBy(desc(makerPurchaseOrders.createdAt), desc(makerPurchaseOrders.id))
            .limit(1);
          if (activePo?.status !== resolution.target) {
            throw new CancellationReviewEvidenceMismatch();
          }
        }

        const updatedRows = resumeTarget === 'CANCELLED'
          ? await tx.update(filmSupplyOrders)
            .set({
              status: sql`'CANCELLED'::film_supply_order_status`,
              holdReason: null,
              updatedAt: now
            })
            .where(and(
              eq(filmSupplyOrders.id, orderId),
              eq(filmSupplyOrders.status, 'CANCELLATION_REVIEW')
            ))
            .returning({ id: filmSupplyOrders.id })
          : await tx.update(filmSupplyOrders)
            .set({ status: resumeTarget, holdReason: null, updatedAt: now })
            .where(and(
              eq(filmSupplyOrders.id, orderId),
              eq(filmSupplyOrders.status, 'CANCELLATION_REVIEW')
            ))
            .returning({ id: filmSupplyOrders.id });
        if (updatedRows.length === 0) throw new CancellationReviewStateConflict();
        resolvedStatus = String(resumeTarget);
        reviewEventId = reviewEvent?.id ?? null;
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'FILM_SUPPLY_ORDER_CANCELLATION_REVIEW_RESOLVED',
          entityType: 'film_supply_order',
          entityId: orderId,
          beforeState: { status: current.status, holdReason: current.holdReason },
          afterState: { status: resolvedStatus, holdReason: null },
          occurredAt: now,
          requestMetadata: {
            operation: 'film_order:resolve_cancellation_review',
            outcome,
            reason: reasonCheck.text,
            reviewEventId,
            ...(paperRecoveryToReady ? {
              intendedReverseRecovery: 'no_active_maker_po_after_cleanup'
            } : {}),
            ...(origin ? { origin } : { legacyResumeStatus: resolution.target })
          }
        });
      });
    } catch (error) {
      if (error instanceof CancellationReviewStateConflict) {
        return context.json({
          error: '取消レビュー状態がすでに変わりました',
          code: 'CANCELLATION_REVIEW_STATE_CHANGED'
        }, 409);
      }
      if (error instanceof CancellationReviewEvidenceMismatch) {
        return context.json({
          error: '復帰先のメーカー発注状態に対応する有効な証跡がありません',
          code: 'CANCELLATION_RESUME_EVIDENCE_MISMATCH'
        }, 422);
      }
      if (error instanceof CancellationReviewResolutionInvalid) {
        return context.json({ error: error.message, code: error.code }, 422);
      }
      throw error;
    }
    return context.json({
      ...order,
      status: resolvedStatus!,
      holdReason: null,
      updatedAt: now
    });
  });

  // --------------------------- M5: film receipt assumption and delivery
  // confirmation (design sections 5.5, 6.1, 6.4 and 13 item 1).
  //
  // FILM_DELIVERED → FILM_RECEIPT_ASSUMED_NO_ISSUE is a MANUAL recording
  // action: the waiting period is not decided by the CEO yet, so nothing in
  // the system schedules, times or derives it. An admin or staff member
  // records it with a required note, and the audit row is written in the same
  // transaction.
  //
  // P4 server2 (p4-web2a review M-2): the server decides what the closure
  // rests on from the stored facts, read after the order row lock —
  // `delivery_confirmations` when the order has deliveries and every one is
  // confirmed (only verified receipt evidence confirms a delivery), otherwise
  // `evidence_free_acknowledgment`, which alone requires (and records)
  // `acknowledgeNoEvidence: true`. Until P4 every closure was recorded as
  // evidence-free, even after the evidence had been confirmed. The audit action
  // stays FILM_RECEIPT_ASSUMPTION_RECORDED (the web labels it); its afterState
  // and requestMetadata name the basis. Commission readiness (P-3) still reads
  // the confirmations only, and confirming deliveries stays the representative's
  // act on evidence the confirmer did not upload (P-4).
  /**
   * p6 X5 (conductor decision): true while the order has an unconfirmed film
   * delivery and receipt evidence a non-representative uploaded for it — the
   * representative's queue item 「納品の確認」 of this order. P-4 already keeps
   * the uploader from confirming on it; while it waits, staff may not close the
   * order 「証跡なしで問題なし」 either (409 RECEIPT_EVIDENCE_AWAITING_REPRESENTATIVE).
   * The representative may. Amount-free: existence only.
   */
  async function receiptEvidenceAwaitsRepresentative(executor: MakerPoQueryExecutor, orderId: string): Promise<boolean> {
    // p6 int round 2 (review L-1): an order moved to 納品済み without any delivery row has nothing
    // the queue could list, yet its receipt evidence still waits — no delivery counts as unconfirmed.
    const [row] = await executor.select({ id: filmSupplyOrders.id }).from(filmSupplyOrders)
      .where(and(
        eq(filmSupplyOrders.id, orderId),
        nonAdminReceiptEvidenceExistsSql(sql`${filmSupplyOrders.id}`),
        sql`(not exists (select 1 from film_deliveries fd where fd.film_supply_order_id = ${filmSupplyOrders.id})
          or exists (select 1 from film_deliveries fd where fd.film_supply_order_id = ${filmSupplyOrders.id}
            and not exists (select 1 from delivery_confirmations c where c.film_delivery_id = fd.id)))`
      )).limit(1);
    return row !== undefined;
  }

  async function filmDeliveryConfirmationFacts(executor: MakerPoQueryExecutor, orderId: string) {
    const rows = await executor.select({
      deliveryId: filmDeliveries.id,
      confirmationId: deliveryConfirmations.id,
      evidenceDocumentVersionId: deliveryConfirmations.evidenceDocumentVersionId,
      evidenceFromMakerPo: evidenceFromMakerPoSql()
    }).from(filmDeliveries)
      .leftJoin(deliveryConfirmations, eq(deliveryConfirmations.filmDeliveryId, filmDeliveries.id))
      .leftJoin(documentVersions, eq(documentVersions.id, deliveryConfirmations.evidenceDocumentVersionId))
      .leftJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(filmDeliveries.filmSupplyOrderId, orderId))
      .orderBy(asc(filmDeliveries.deliverySequence), asc(filmDeliveries.id));
    const deliveryIds = new Set(rows.map((row) => row.deliveryId));
    // P4 server2 review3 M-1: a confirmation recorded (before the refusal existed)
    // on a maker-PO-bound document is not receipt evidence, so it does not make
    // the closure an evidence-based one — that closure needs the acknowledgment.
    const confirmed = rows.filter((row) => row.confirmationId !== null && row.evidenceFromMakerPo !== true);
    return {
      counts: { total: deliveryIds.size, confirmed: new Set(confirmed.map((row) => row.deliveryId)).size },
      confirmations: confirmed.map((row) => ({
        deliveryId: row.deliveryId,
        confirmationId: row.confirmationId!,
        evidenceDocumentVersionId: row.evidenceDocumentVersionId
      }))
    };
  }

  app.post('/api/film-supply-orders/:orderId/receipt-assumption', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:assume_receipt', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const assumedAtInput = parseOptionalDate(body?.assumedAt);
    if (!assumedAtInput.ok) {
      return context.json({ error: '受領確認日が不正です', code: 'INVALID_RECEIPT_ASSUMED_AT' }, 422);
    }

    const closureInput = {
      currentStatus: order.status,
      note: body?.note,
      acknowledgeNoEvidence: body?.acknowledgeNoEvidence,
      assumedAt: assumedAtInput.date
    };
    // A first decision on the committed facts (fast refusal); decided again under the lock below.
    const evaluation = evaluateFilmReceiptClosure({ ...closureInput, deliveries: (await filmDeliveryConfirmationFacts(db, orderId)).counts });
    if (!evaluation.ok) {
      return context.json({ error: evaluation.message, code: evaluation.code, from: order.status }, 422);
    }
    // p6 X5: decided once, under the order lock below (staff only; the representative may).
    const staffActor = user.role !== 'admin';

    const now = new Date();
    const receiptAssumedAt = evaluation.receiptAssumedAt instanceof Date
      ? evaluation.receiptAssumedAt
      : new Date(evaluation.receiptAssumedAt);
    const receiptAssumedNote = (body?.note as string).trim();
    try {
      const closed = await db.transaction(async (tx) => {
        const [current] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
        if (!current || current.status !== order.status) throw new ReceiptAssumptionStateConflict();
        // The basis is decided on the facts read after the lock: a delivery
        // recorded while this request waited makes the closure evidence-free
        // again, which then needs the acknowledgment.
        const facts = await filmDeliveryConfirmationFacts(tx, orderId);
        const locked = evaluateFilmReceiptClosure({ ...closureInput, deliveries: facts.counts });
        if (!locked.ok) throw new ReceiptClosureRefusedUnderLock(locked.code, locked.message);
        const basis: FilmReceiptClosureBasis = locked.basis;
        const evidenceFree = basis === 'evidence_free_acknowledgment';
        // p6 X5: staff do not close evidence-free while receipt evidence waits for the representative,
        // decided on what is committed once the order row is locked (it needs an unconfirmed delivery, or
        // none at all — round 2 L-1 — so a closure on confirmed deliveries is never refused here).
        if (staffActor && await receiptEvidenceAwaitsRepresentative(tx, orderId)) {
          throw new ReceiptEvidenceAwaitingRepresentative();
        }

        const updated = await tx.update(filmSupplyOrders).set({
          status: evaluation.to,
          receiptAssumedAt,
          receiptAssumedByUserId: user.id,
          receiptAssumedNote,
          updatedAt: now
        }).where(and(
          eq(filmSupplyOrders.id, orderId),
          eq(filmSupplyOrders.status, order.status)
        )).returning({ id: filmSupplyOrders.id });
        if (updated.length === 0) throw new ReceiptAssumptionStateConflict();

        const auditRow = {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'FILM_RECEIPT_ASSUMPTION_RECORDED',
          // `as const`: this row is a variable, so without it the literal widens to string and no longer
          // satisfies AuditEventInput.entityType (the allowed audit entity types).
          entityType: 'film_supply_order' as const,
          entityId: orderId,
          beforeState: { status: order.status, receiptAssumedAt: current.receiptAssumedAt },
          afterState: {
            status: evaluation.to,
            receiptAssumedAt,
            receiptAssumedNote,
            closureBasis: basis,
            evidenceFreeAcknowledgment: evidenceFree,
            deliveries: facts.counts,
            // The confirmations the closure rests on (ids only; empty on the evidence-free basis).
            deliveryConfirmations: evidenceFree ? [] : facts.confirmations,
            // What the request said, kept apart from what the closure rests on.
            requestAcknowledgedNoEvidence: body?.acknowledgeNoEvidence === true
          },
          occurredAt: now,
          requestMetadata: {
            operation: evidenceFree ? 'film_order:assume_receipt' : 'film_order:close_receipt_on_confirmed_deliveries',
            closureBasis: basis,
            evidenceFreeAcknowledgment: evidenceFree
          }
        };
        await recordAuditEvent(tx, auditRow);
        return { auditId: auditRow.id, basis, evidenceFree, counts: facts.counts };
      });
      return context.json({
        orderId,
        status: evaluation.to,
        previousStatus: order.status,
        receiptAssumedAt,
        receiptAssumedNote,
        receiptAssumedByUserId: user.id,
        closureBasis: closed.basis,
        evidenceFreeAcknowledgment: closed.evidenceFree,
        deliveries: closed.counts,
        auditEventId: closed.auditId
      }, 200);
    } catch (error) {
      if (error instanceof ReceiptClosureRefusedUnderLock) {
        return context.json({ error: error.refusal, code: error.code, from: order.status }, 422);
      }
      if (error instanceof ReceiptEvidenceAwaitingRepresentative) {
        return context.json(receiptEvidenceAwaitingRefusal(order.status), 409);
      }
      if (error instanceof ReceiptAssumptionStateConflict) {
        return context.json({ error: 'フィルム発注の状態が既に変わっています', code: 'RECEIPT_ASSUMPTION_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // Delivery confirmation: binding one verified evidence document version to
  // one delivery row. Deliveries are append-only, so the confirmation is its
  // own append-only row; until it exists the delivery stays
  // PENDING_CONFIRMATION and commission readiness cannot escalate (T-36).
  interface DeliveryConfirmationTarget {
    kind: 'film' | 'filling';
    deliveryId: string;
    orderId: string;
    projectId: string;
    orderDeletedAt: Date | null;
    orderStatus?: unknown;
  }

  async function loadDeliveryConfirmationTarget(
    kind: 'film' | 'filling',
    deliveryId: string
  ): Promise<DeliveryConfirmationTarget | null> {
    if (kind === 'film') {
      const [row] = await db.select({
        deliveryId: filmDeliveries.id,
        orderId: filmSupplyOrders.id,
        projectId: filmSupplyOrders.projectId,
        orderDeletedAt: filmSupplyOrders.deletedAt,
        orderStatus: filmSupplyOrders.status
      }).from(filmDeliveries)
        .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmDeliveries.filmSupplyOrderId))
        .where(eq(filmDeliveries.id, deliveryId)).limit(1);
      return row ? { kind, ...row } : null;
    }
    const [row] = await db.select({
      deliveryId: fillingDeliveries.id,
      orderId: fillingOrders.id,
      projectId: fillingOrders.projectId,
      orderDeletedAt: fillingOrders.deletedAt
    }).from(fillingDeliveries)
      .innerJoin(fillingOrders, eq(fillingOrders.id, fillingDeliveries.fillingOrderId))
      .where(eq(fillingDeliveries.id, deliveryId)).limit(1);
    return row ? { kind, ...row } : null;
  }

  async function handleDeliveryConfirmationRequest(
    context: any,
    kind: 'film' | 'filling'
  ): Promise<Response> {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const deliveryId = context.req.param('deliveryId');
    if (!isUuid(deliveryId)) {
      return context.json({
        error: '経路パラメータ（deliveryId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const target = await loadDeliveryConfirmationTarget(kind, deliveryId);
    if (!target || target.orderDeletedAt) return context.json({ error: '納品行が見つかりません', code: 'DELIVERY_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'delivery_confirmation:record', 'F1', target.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (kind === 'film' && String(target.orderStatus) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は確認できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const [existing] = await db.select({ id: deliveryConfirmations.id })
      .from(deliveryConfirmations)
      .where(kind === 'film'
        ? eq(deliveryConfirmations.filmDeliveryId, deliveryId)
        : eq(deliveryConfirmations.fillingDeliveryId, deliveryId))
      .limit(1);
    if (existing) {
      return context.json({ error: 'この納品行は既に確認済みです', code: 'DELIVERY_ALREADY_CONFIRMED' }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (hasMalformedUuidInput(body, ['evidenceDocumentVersionId'])) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const requestedEvidenceId = typeof body?.evidenceDocumentVersionId === 'string'
      && body.evidenceDocumentVersionId.length > 0
      ? body.evidenceDocumentVersionId as string
      : null;
    const [evidence] = requestedEvidenceId
      ? await db.select({
        versionId: documentVersions.id,
        projectId: documents.projectId,
        documentType: documents.documentType,
        filmSupplyOrderId: documents.filmSupplyOrderId,
        // P4 server2 review3 M-1: a maker-PO-bound document is refused as delivery evidence.
        makerPurchaseOrderId: documents.makerPurchaseOrderId,
        verificationStatus: documents.verificationStatus,
        sha256: documentVersions.sha256
      }).from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .where(eq(documentVersions.id, requestedEvidenceId)).limit(1)
      : [];
    // P4 server2 review4 M-1 (conductor decision): the same bytes as any version
    // of a maker-PO-bound document of this project (withdrawn, replaced and
    // cancelled-paper versions included) are the maker's acceptance re-uploaded
    // without its binding — refused like the bound document itself. Scoped to
    // the project: a customer receipt reused for another order is untouched.
    const [makerContentMatch] = evidence
      ? await db.select({ id: documentVersions.id }).from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .where(and(
          eq(documents.projectId, target.projectId),
          isNotNull(documents.makerPurchaseOrderId),
          eq(documentVersions.sha256, evidence.sha256),
          ne(documentVersions.id, evidence.versionId)
        )).limit(1)
      : [];

    const evaluation = evaluateDeliveryEvidence(requestedEvidenceId, {
      order: {
        projectId: target.projectId,
        filmSupplyOrderId: kind === 'film' ? target.orderId : null
      },
      evidenceDocument: evidence ? { ...evidence, contentMatchesMakerPoDocument: makerContentMatch !== undefined } : null
    });
    if (!evaluation.ok) {
      return context.json({ error: evaluation.message, code: evaluation.code }, 422);
    }

    const selfDecision = await selfVerificationFacts(user, [evidence!.versionId]);
    // P-4 (decision 2): staff never confirm a delivery on evidence they uploaded.
    if ('refusal' in selfDecision) return context.json(selfDecision.refusal, 403);
    const selfCheck = selfDecision.facts;
    const now = new Date();
    const confirmationId = uuidv7(now);
    const auditId = uuidv7(now);
    const confirmation = {
      id: confirmationId,
      deliveryKind: kind,
      filmDeliveryId: kind === 'film' ? deliveryId : null,
      fillingDeliveryId: kind === 'filling' ? deliveryId : null,
      evidenceDocumentVersionId: evidence!.versionId,
      confirmedByUserId: user.id,
      confirmedAt: now,
      note: optionalText(body?.note)
    };
    await db.transaction(async (tx) => {
      await tx.insert(deliveryConfirmations).values(confirmation);
      await recordAuditEvent(tx, {
        projectId: target.projectId,
        id: auditId,
        actorUserId: user.id,
        action: kind === 'film' ? 'FILM_DELIVERY_CONFIRMED' : 'FILLING_DELIVERY_CONFIRMED',
        entityType: 'delivery_confirmation',
        entityId: confirmationId,
        afterState: { ...confirmation, projectId: target.projectId, deliveryId, ...selfCheck },
        occurredAt: now,
        requestMetadata: { operation: 'delivery_confirmation:record', deliveryKind: kind, deliveryId }
      });
    });

    return context.json({
      confirmation,
      delivery: {
        id: deliveryId,
        kind,
        confirmationState: fillingDeliveryConfirmationState(true)
      },
      auditEventId: auditId,
      ...selfCheck
    }, 201);
  }

  // P1 R36: one delivery flow per film order. 納品 (recorded rows), 納品確認
  // (the delivered quantity confirmed by verified receipt evidence) and 受領確認
  // (closing the order from FILM_DELIVERED) are read together, so a screen can
  // show one sequence instead of two unrelated confirmations. The rules behind
  // each step are unchanged. No amounts are part of this answer.
  app.get('/api/film-supply-orders/:orderId/delivery-status', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'project:read', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const lines = await db.select().from(filmSupplyOrderLines)
      .where(eq(filmSupplyOrderLines.filmSupplyOrderId, orderId)).orderBy(filmSupplyOrderLines.lineNumber);
    const deliveries = await db.select({
      id: filmDeliveries.id,
      lineId: filmDeliveries.filmSupplyOrderLineId,
      sequence: filmDeliveries.deliverySequence,
      deliveredAt: filmDeliveries.deliveredAt,
      quantity: filmDeliveries.deliveredQuantity,
      unit: filmDeliveries.unit,
      confirmationId: deliveryConfirmations.id,
      confirmedAt: deliveryConfirmations.confirmedAt,
      confirmedByUserId: deliveryConfirmations.confirmedByUserId,
      confirmedByName: users.displayName,
      evidenceDocumentVersionId: deliveryConfirmations.evidenceDocumentVersionId,
      evidenceUploaderId: documentVersions.createdByUserId,
      evidenceFromMakerPo: evidenceFromMakerPoSql()
    }).from(filmDeliveries)
      .leftJoin(deliveryConfirmations, eq(deliveryConfirmations.filmDeliveryId, filmDeliveries.id))
      .leftJoin(users, eq(users.id, deliveryConfirmations.confirmedByUserId))
      .leftJoin(documentVersions, eq(documentVersions.id, deliveryConfirmations.evidenceDocumentVersionId))
      .leftJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(filmDeliveries.filmSupplyOrderId, orderId))
      .orderBy(filmDeliveries.deliverySequence, filmDeliveries.id);
    const [anyFillingOrder] = await db.select({ id: fillingOrders.id }).from(fillingOrders)
      .where(eq(fillingOrders.projectId, order.projectId)).limit(1);

    // Quantities are summed as decimal text in thousandths, never as floats.
    const toMilli = (value: string) => {
      const [whole, fraction = ''] = value.split('.');
      return BigInt(whole!) * 1000n + BigInt((fraction + '000').slice(0, 3));
    };
    const fromMilli = (value: bigint) => `${value / 1000n}.${String(value % 1000n).padStart(3, '0')}`;
    const lineViews = lines.map((line) => {
      const own = deliveries.filter((delivery) => delivery.lineId === line.id);
      const delivered = own.reduce((sum, delivery) => sum + toMilli(String(delivery.quantity)), 0n);
      const confirmed = own.filter((delivery) => delivery.confirmationId)
        .reduce((sum, delivery) => sum + toMilli(String(delivery.quantity)), 0n);
      return {
        lineId: line.id,
        lineNumber: line.lineNumber,
        description: line.description,
        unit: line.unit,
        unitLabel: UNIT_SYMBOLS_JA[line.unit as MeasureUnit] ?? null,
        orderedQuantity: String(line.orderedQuantity),
        orderedDisplay: formatQuantityDisplay(line.orderedQuantity, line.unit),
        deliveredQuantity: fromMilli(delivered),
        deliveredDisplay: formatQuantityDisplay(fromMilli(delivered), line.unit),
        confirmedQuantity: fromMilli(confirmed),
        confirmedDisplay: formatQuantityDisplay(fromMilli(confirmed), line.unit),
        // P1 review H1/L7: the confirmed quantity reached the ordered quantity.
        quantityComplete: confirmed >= toMilli(String(line.orderedQuantity)),
        deliveries: own.map((delivery) => ({
          id: delivery.id,
          sequence: delivery.sequence,
          deliveredAt: delivery.deliveredAt,
          quantity: String(delivery.quantity),
          display: formatQuantityDisplay(delivery.quantity, delivery.unit),
          confirmation: delivery.confirmationId
            ? {
                id: delivery.confirmationId,
                confirmedAt: delivery.confirmedAt,
                confirmedBy: { id: delivery.confirmedByUserId, displayName: delivery.confirmedByName ?? null },
                evidenceDocumentVersionId: delivery.evidenceDocumentVersionId,
                selfVerification: delivery.evidenceUploaderId !== null && delivery.evidenceUploaderId === delivery.confirmedByUserId,
                // P4 server2 review3 M-1: 'maker_po_acceptance' only on confirmations
                // recorded before the refusal (legacy data); new ones are always receipts.
                evidenceKind: delivery.evidenceFromMakerPo === true ? 'maker_po_acceptance' : 'customer_receipt'
              }
            : null
        }))
      };
    });
    const unconfirmed = deliveries.filter((delivery) => !delivery.confirmationId).map((delivery) => delivery.id);
    const status = String(order.status);
    const closedAsDelivered = status === 'FILM_DELIVERED' || status === 'FILM_RECEIPT_ASSUMED_NO_ISSUE';
    const allLinesComplete = lineViews.every((line) => line.quantityComplete);
    const stage = status === 'FILM_RECEIPT_ASSUMED_NO_ISSUE'
      ? 'completed'
      : deliveries.length === 0
        ? 'not_delivered'
        : unconfirmed.length > 0
          ? 'quantity_pending_confirmation'
          : !allLinesComplete && !closedAsDelivered
            ? 'partially_delivered'
            : 'quantity_confirmed';
    const nextAction = status === 'CANCELLED' || isExceptionFilmSupplyOrderState(order.status)
      ? null
      : stage === 'not_delivered'
        ? { action: 'RECORD_DELIVERY', label: '納品を記録する' }
        : stage === 'partially_delivered'
          ? { action: 'RECORD_DELIVERY', label: '残りの納品を記録する' }
        : stage === 'quantity_pending_confirmation'
          ? { action: 'CONFIRM_DELIVERY', label: '納品数量を確認する', deliveryIds: unconfirmed }
          : stage === 'quantity_confirmed' && status === 'FILM_SHIPPED'
            ? { action: 'RECORD_FILM_DELIVERED', label: '納品済みにする' }
            : stage === 'quantity_confirmed' && status === 'FILM_DELIVERED'
              ? { action: 'CLOSE_ORDER', label: '受領確認（問題なし）を記録する' }
              : null;
    let receiptAssumption: {
      assumedAt: Date; assumedBy: { id: string; displayName: string | null }; note?: string | null;
      closureBasis: FilmReceiptClosureBasis;
    } | null = null;
    if (order.receiptAssumedAt && order.receiptAssumedByUserId) {
      const [assumer] = await db.select({ displayName: users.displayName }).from(users)
        .where(eq(users.id, order.receiptAssumedByUserId)).limit(1);
      // P4 server2 (web2a review M-2): the basis the closure was recorded on;
      // closures recorded before P4 were all evidence-free acknowledgments.
      const [closureRow] = await db.select({ basis: sql<string | null>`${auditEvents.afterState} ->> 'closureBasis'` })
        .from(auditEvents)
        .where(and(
          eq(auditEvents.entityType, 'film_supply_order'),
          eq(auditEvents.entityId, orderId),
          eq(auditEvents.action, 'FILM_RECEIPT_ASSUMPTION_RECORDED')
        ))
        .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id)).limit(1);
      receiptAssumption = {
        assumedAt: order.receiptAssumedAt,
        assumedBy: { id: order.receiptAssumedByUserId, displayName: assumer?.displayName ?? null },
        // p6 int round 2 (review H-1): the closure note is free text — it cannot be proven amount- or
        // address-free — so it is the representative's alone, like the manual check's reasonNote in the
        // audit feed. Every other role gets no `note` key (the screens never drew it).
        ...(user.role === 'admin' ? { note: order.receiptAssumedNote } : {}),
        closureBasis: closureRow?.basis === 'delivery_confirmations' ? 'delivery_confirmations' : 'evidence_free_acknowledgment'
      };
    }
    // P4 server2 (web2a review M-2): while the order waits for its closure, what
    // the closure would rest on now and whether it needs acknowledgeNoEvidence.
    // Receipt-evidence confirmations only, the same rule as the closure itself (review3 M-1).
    const confirmedCount = deliveries.filter((delivery) => delivery.confirmationId && delivery.evidenceFromMakerPo !== true).length;
    const closureBasisNow = filmReceiptClosureBasis({ total: deliveries.length, confirmed: confirmedCount });
    // p6 X5: while receipt evidence waits for the representative, only the representative closes evidence-free.
    const receiptClosure = status === 'FILM_DELIVERED'
      ? {
          basis: closureBasisNow,
          acknowledgeNoEvidenceRequired: closureBasisNow === 'evidence_free_acknowledgment',
          receiptEvidenceAwaitingRepresentative: await receiptEvidenceAwaitsRepresentative(db, orderId)
        }
      : null;
    return context.json({
      orderId,
      orderCode: order.code,
      status: order.status,
      statusLabel: FILM_SUPPLY_ORDER_STATUS_LABELS[order.status as FilmOrderStatus] ?? null,
      filmOnly: anyFillingOrder === undefined,
      stage,
      lines: lineViews,
      receiptAssumption,
      receiptClosure,
      nextAction
    });
  });

  app.post('/api/film-deliveries/:deliveryId/confirmation', (context) => handleDeliveryConfirmationRequest(context, 'film'));
  app.post('/api/filling-deliveries/:deliveryId/confirmation', (context) => handleDeliveryConfirmationRequest(context, 'filling'));

  // --------------------------- M5: Japanese status surface (design section 8).
  // The labels live in @kanei/core and are served verbatim; the web skeleton
  // renders them without re-spelling anything. Session-gated like every other
  // endpoint; the vocabulary itself is not project-scoped.
  app.get('/api/status-labels', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    // P1 R31: the unit symbols and names a screen shows next to a quantity.
    return context.json({ ...japaneseStatusSurface(), units: unitDisplayVocabulary() });
  });

  // --------------------------- M5: audit history (design section 8 item 6).
  // Read-only listing of audit_events for one project, optionally narrowed to
  // one entity (an order, a document, ...). Every row is stamped with its
  // project when it is written (migration 0013), so the project boundary is a
  // plain filter on that column: no other project's rows can enter the answer,
  // and no per-entity resolver has to be extended when a new audited entity
  // kind appears.
  app.get('/api/projects/:projectId/audit-history', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    // An unknown project is 404 before the assignment check: staff of this
    // company learn nothing about a project that does not exist.
    const [project] = await db.select({
      id: projects.id, deletedAt: projects.deletedAt,
      endCustomerAccountId: projects.endCustomerAccountId, sevenAccountId: projects.sevenAccountId, makerAccountId: projects.makerAccountId
    }).from(projects)
      .where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'audit_history:read', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const query = context.req.query();
    const requestedLimit = Number(query.limit ?? '200');
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0
      ? Math.min(requestedLimit, 500)
      : 200;
    const entityTypeFilter = typeof query.entityType === 'string' && query.entityType.length > 0
      ? eq(auditEvents.entityType, query.entityType)
      : undefined;
    const entityIdFilter = typeof query.entityId === 'string' && query.entityId.length > 0
      ? eq(auditEvents.entityId, query.entityId)
      : undefined;
    // P0 integration: an optional action filter (comma list of action codes). It only
    // narrows the rows the caller may already read. Reads of a document version
    // (DOCUMENT_VERSION_VIEWED, written on every evidence Message-ID read) piled up
    // in the oldest-first 500-row window and pushed newer uploads out of the list.
    const actionNames = typeof query.action === 'string' && query.action.length > 0
      // P5 R3: up to 20 codes (監査履歴 asks for 11: the decisions plus 納品の確認).
      ? query.action.split(',').map((name) => name.trim()).filter((name) => /^[A-Z][A-Z0-9_]{2,79}$/.test(name)).slice(0, 20)
      : [];
    const actionFilter = actionNames.length > 0 ? inArray(auditEvents.action, actionNames) : undefined;
    // P0 review M3: the reverse narrowing (reads left out) and newest-first, for the
    // dashboard's recent activity. Both only narrow / reorder rows the caller may read.
    const excludedActionNames = typeof query.excludeAction === 'string' && query.excludeAction.length > 0
      ? query.excludeAction.split(',').map((name) => name.trim()).filter((name) => /^[A-Z][A-Z0-9_]{2,79}$/.test(name)).slice(0, 10)
      : [];
    const excludeFilter = excludedActionNames.length > 0 ? notInArray(auditEvents.action, excludedActionNames) : undefined;
    const newestFirst = query.order === 'desc';
    // p8 G8: `cursor` continues after the last row of the previous page (keyset on occurred_at, id; see audit-cursor.ts).
    const cursorFingerprint = auditCursorFingerprint({
      projectId,
      entityType: entityTypeFilter ? query.entityType! : null,
      entityId: entityIdFilter ? query.entityId! : null,
      actions: actionNames,
      excludedActions: excludedActionNames,
      newestFirst
    });
    let cursor: AuditCursor | null = null;
    if (typeof query.cursor === 'string') {
      cursor = decodeAuditCursor(query.cursor, cursorFingerprint);
      if (!cursor) return context.json({ error: ERROR_MESSAGES_JA.INVALID_CURSOR!, code: 'INVALID_CURSOR' }, 400);
    }
    const cursorFilter = cursor
      ? (newestFirst
        ? sql`(${auditEvents.occurredAt}, ${auditEvents.id}) < (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)`
        : sql`(${auditEvents.occurredAt}, ${auditEvents.id}) > (${cursor.occurredAt}::timestamptz, ${cursor.id}::uuid)`)
      : undefined;

    const fetched = await db.select({
      id: auditEvents.id,
      action: auditEvents.action,
      entityType: auditEvents.entityType,
      entityId: auditEvents.entityId,
      beforeState: auditEvents.beforeState,
      afterState: auditEvents.afterState,
      occurredAt: auditEvents.occurredAt,
      requestMetadata: auditEvents.requestMetadata,
      actorId: users.id,
      actorDisplayName: users.displayName,
      actorRole: users.role,
      cursorOccurredAt: sql<string>`${auditEvents.occurredAt}::text`
    }).from(auditEvents)
      .leftJoin(users, eq(users.id, auditEvents.actorUserId))
      .where(and(
        // P5 round 2 (p5-int review M-2): a change of this project's customer /
        // セブン化学 contact address (stored without a project — the account is
        // company-wide) is part of this project's history for the representative
        // and the auditor: it decides which approval mails count by themselves.
        user.role === 'admin' || user.role === 'auditor'
          ? or(
              eq(auditEvents.projectId, projectId),
              and(
                isNull(auditEvents.projectId),
                // P7: the representative also sees the customer's address / telephone changes; the auditor does not (they are not an approval fact).
                inArray(auditEvents.action, user.role === 'admin'
                  ? ['PARTNER_CONTACT_EMAIL_UPDATED', 'PARTNER_PROFILE_UPDATED', 'PARTNER_IDENTITY_UPDATED', 'PARTNER_ACTIVATION_UPDATED']
                  : ['PARTNER_CONTACT_EMAIL_UPDATED']),
                inArray(auditEvents.entityId, [project.endCustomerAccountId, project.sevenAccountId].filter((id): id is string => typeof id === 'string'))
              ),
              // p8/small Q6: the project's maker's address / telephone changes, the representative's only (like the customer's).
              user.role === 'admin' && typeof project.makerAccountId === 'string'
                ? and(isNull(auditEvents.projectId), eq(auditEvents.action, 'MAKER_ACCOUNT_PROFILE_UPDATED'), eq(auditEvents.entityId, project.makerAccountId))
                : undefined
            )
          : eq(auditEvents.projectId, projectId),
        entityTypeFilter, entityIdFilter, actionFilter, excludeFilter, cursorFilter))
      .orderBy(...(newestFirst ? [desc(auditEvents.occurredAt), desc(auditEvents.id)] : [auditEvents.occurredAt, auditEvents.id]))
      // One row more than the page tells whether a next page exists.
      .limit(limit + 1);
    const hasMore = fetched.length > limit;
    const rows = hasMore ? fetched.slice(0, limit) : fetched;
    const lastRow = rows.at(-1);
    const nextCursor = hasMore && lastRow ? encodeAuditCursor(cursorFingerprint, lastRow.cursorOccurredAt, lastRow.id) : null;

    // M7 security fix S3: the rows are append-only and stay exactly as they were
    // written; only this answer is narrowed to what the caller's role may read.
    const selectedRows: AuditHistoryRow[] = rows.map((row) => ({
      id: row.id,
      action: row.action,
      entityType: row.entityType,
      entityId: row.entityId,
      beforeState: row.beforeState,
      afterState: row.afterState,
      occurredAt: row.occurredAt,
      requestMetadata: row.requestMetadata,
      // display_name is NOT NULL; it is only nullable here through the left join.
      actor: row.actorId && row.actorDisplayName !== null
        ? { id: row.actorId, displayName: row.actorDisplayName, role: row.actorRole }
        : null
    }));

    // P5 R3: 根拠 — what each decision rests on, read from the records it
    // names (the role-shaped rows above are left exactly as they are).
    const views = buildAuditViewForRole(user.role, selectedRows);
    const basis = user.role === 'viewer' ? new Map<string, AuditBasis>() : await auditBasisFor(selectedRows, user.role);
    return context.json({
      projectId,
      count: selectedRows.length,
      events: views.map((view) => (basis.has(view.id) ? { ...view, basis: basis.get(view.id)! } : view)),
      pagination: { hasMore, nextCursor }
    });
  });

  /**
   * P5 R3 (audit44b REMAINING §1): the evidence a decision cites, for the
   * 監査履歴's 根拠 column. The representative's decisions used to read
   * 「記録のみ（証跡なし）」 although they rest on a stored file:
   * - 承認証跡の手動確認 / 送信の手動確認: the cited version, the result
   *   (確認 / 却下) and the written reason;
   * - 最終受入: the acceptance evidence version (nested in the stored event);
   * - 書類の確認: the version of the document that was current when it was checked;
   * - 代表承認: the maker paper it approved (its MPO number; the snapshot and
   *   its digest stay out — they hold amounts);
   * - 承認（校了）・納品の確認: the version they already carry.
   * Never an amount: round 2 (p5-int review H-2) — the written reason is the
   * representative's alone. Every other role gets no `reasonNote` key at all
   * (the old masking is gone: a free text cannot be proven amount-free), and the
   * viewer gets no basis at all.
   */
  type AuditBasis = {
    evidenceDocumentVersionId: string | null;
    result?: string | null;
    reasonNote?: string | null;
    makerPurchaseOrder?: { id: string; displayNumber: string | null } | null;
  };
  async function auditBasisFor(rows: readonly AuditHistoryRow[], role: string): Promise<Map<string, AuditBasis>> {
    const out = new Map<string, AuditBasis>();
    const after = (row: AuditHistoryRow) => (row.afterState && typeof row.afterState === 'object' ? row.afterState as Record<string, unknown> : {});
    const text = (value: unknown) => (typeof value === 'string' && value.length > 0 ? value : null);
    const withReason = (value: unknown): { reasonNote?: string | null } => (role === 'admin' ? { reasonNote: text(value) } : {});
    const makerEventIds = rows
      .filter((row) => row.action === 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED' || row.action === 'MAKER_PO_CEO_APPROVED')
      .map((row) => row.entityId).filter((id) => isUuid(id));
    const makerEvents = makerEventIds.length === 0 ? [] : await db.select({
      id: makerPoEvents.id,
      makerPurchaseOrderId: makerPoEvents.makerPurchaseOrderId,
      evidenceDocumentVersionId: makerPoEvents.evidenceDocumentVersionId,
      displayNumber: makerPoDisplayNumbers.displayNumber
    }).from(makerPoEvents)
      .leftJoin(makerPoDisplayNumbers, eq(makerPoDisplayNumbers.makerPurchaseOrderId, makerPoEvents.makerPurchaseOrderId))
      .where(inArray(makerPoEvents.id, makerEventIds));
    const makerEvent = new Map(makerEvents.map((event) => [event.id, event]));
    const documentIds = rows.filter((row) => row.action === 'DOCUMENT_VERIFICATION_RECORDED').map((row) => row.entityId).filter((id) => isUuid(id));
    const versions = documentIds.length === 0 ? [] : await db.select({
      id: documentVersions.id, documentId: documentVersions.documentId, createdAt: documentVersions.createdAt
    }).from(documentVersions).where(inArray(documentVersions.documentId, documentIds))
      .orderBy(asc(documentVersions.createdAt), asc(documentVersions.id));
    for (const row of rows) {
      const state = after(row);
      switch (row.action) {
        case 'ARTWORK_APPROVAL_RECORDED':
        case 'FILM_DELIVERY_CONFIRMED':
        case 'FILLING_DELIVERY_CONFIRMED':
          out.set(row.id, { evidenceDocumentVersionId: text(state.evidenceDocumentVersionId) });
          break;
        case 'EVIDENCE_MANUAL_VERIFICATION_RECORDED':
          out.set(row.id, { evidenceDocumentVersionId: text(state.evidenceDocumentVersionId), result: text(state.result), ...withReason(state.reasonNote) });
          break;
        case 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED': {
          const event = makerEvent.get(row.entityId);
          out.set(row.id, { evidenceDocumentVersionId: event?.evidenceDocumentVersionId ?? null, result: text(state.result), ...withReason(state.reasonNote) });
          break;
        }
        case 'MAKER_PO_ACCEPT_EVIDENCE_REGISTERED': {
          const event = state.event && typeof state.event === 'object' ? state.event as Record<string, unknown> : {};
          out.set(row.id, { evidenceDocumentVersionId: text(event.evidenceDocumentVersionId) });
          break;
        }
        case 'DOCUMENT_VERIFICATION_RECORDED': {
          // audit rows from the database always carry a time; a row without one matches no version (NaN compares false)
          const at = row.occurredAt ? new Date(row.occurredAt).getTime() : Number.NaN;
          const current = versions.filter((version) => version.documentId === row.entityId && new Date(version.createdAt).getTime() <= at).at(-1);
          out.set(row.id, { evidenceDocumentVersionId: current?.id ?? null, result: text(state.verificationStatus) });
          break;
        }
        case 'MAKER_PO_CEO_APPROVED': {
          const event = makerEvent.get(row.entityId);
          out.set(row.id, {
            evidenceDocumentVersionId: null,
            makerPurchaseOrder: event ? { id: event.makerPurchaseOrderId, displayNumber: event.displayNumber ?? null } : null
          });
          break;
        }
        default:
          break;
      }
    }
    return out;
  }

  // ------------------------------------------------ M1: filling orders (design
  // section 5). Units are filling vocabulary only.
  app.post('/api/projects/:projectId/filling-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'filling_order:create', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (typeof body?.code !== 'string' || body.code.length === 0) {
      return context.json({ error: '発注コードが必要です', code: 'ORDER_CODE_REQUIRED' }, 422);
    }
    const rawLines = Array.isArray(body?.lines) ? body.lines : [];
    const lines: OrderLineInput[] = [];
    for (const rawLine of rawLines) {
      const lineCheck = validateOrderLineInput('filling', rawLine);
      if (!lineCheck.ok) return context.json({ error: lineCheck.message, code: lineCheck.code }, 422);
      lines.push(lineCheck.line);
    }

    const now = new Date();
    const orderId = uuidv7(now);
    const order = {
      id: orderId,
      projectId,
      code: body.code,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    await db.transaction(async (tx) => {
      await tx.insert(fillingOrders).values(order);
      if (lines.length > 0) {
        await tx.insert(fillingOrderLines).values(lines.map((line) => ({
          id: uuidv7(now),
          fillingOrderId: orderId,
          lineNumber: line.lineNumber,
          description: line.description,
          orderedQuantity: line.orderedQuantity,
          unit: line.unit
        })));
      }
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILLING_ORDER_CREATED',
        entityType: 'filling_order',
        entityId: orderId,
        afterState: { ...order, lineCount: lines.length },
        occurredAt: now,
        requestMetadata: { operation: 'filling_order:create' }
      });
    });

    const createdLines = await db.select().from(fillingOrderLines)
      .where(eq(fillingOrderLines.fillingOrderId, orderId));
    return context.json({ ...order, lines: createdLines }, 201);
  });

  app.post('/api/filling-orders/:orderId/lines', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(fillingOrders).where(eq(fillingOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: '充填発注が見つかりません', code: 'FILLING_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'filling_order_line:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const lineCheck = validateOrderLineInput('filling', body);
    if (!lineCheck.ok) return context.json({ error: lineCheck.message, code: lineCheck.code }, 422);

    const now = new Date();
    const lineId = uuidv7(now);
    const line = {
      id: lineId,
      fillingOrderId: orderId,
      lineNumber: lineCheck.line.lineNumber,
      description: lineCheck.line.description,
      orderedQuantity: lineCheck.line.orderedQuantity,
      unit: lineCheck.line.unit
    };
    await db.transaction(async (tx) => {
      await tx.insert(fillingOrderLines).values(line);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILLING_ORDER_LINE_CREATED',
        entityType: 'filling_order_line',
        entityId: lineId,
        afterState: line,
        occurredAt: now,
        requestMetadata: { operation: 'filling_order_line:create', fillingOrderId: orderId }
      });
    });
    return context.json(line, 201);
  });

  app.post('/api/filling-orders/:orderId/deliveries', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(fillingOrders).where(eq(fillingOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: '充填発注が見つかりません', code: 'FILLING_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'filling_delivery:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    if (hasMalformedUuidInput(body, ['fillingOrderLineId'])) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const unitCheck = validateUnit(body?.unit, 'filling');
    if (!unitCheck.ok) return context.json({ error: unitCheck.message, code: unitCheck.code }, 422);
    const quantityCheck = validateQuantity(body?.deliveredQuantity);
    if (!quantityCheck.ok) return context.json({ error: quantityCheck.message, code: quantityCheck.code }, 422);
    if (typeof body?.fillingOrderLineId !== 'string' || body.fillingOrderLineId.length === 0) {
      return context.json({ error: '明細IDが必要です', code: 'FILLING_ORDER_LINE_REQUIRED' }, 422);
    }
    const deliveredAt = parseOptionalDate(body?.deliveredAt);
    if (!deliveredAt.ok) return context.json({ error: '納期日が不正です', code: 'INVALID_DATE' }, 422);
    if (body?.deliverySequence !== undefined
      && (typeof body.deliverySequence !== 'number' || !Number.isInteger(body.deliverySequence) || body.deliverySequence <= 0
        || body.deliverySequence > POSTGRES_INTEGER_MAX)) {
      return context.json({ error: '納品連番は正の整数です', code: 'INVALID_DELIVERY_SEQUENCE' }, 422);
    }

    const [line] = await db.select().from(fillingOrderLines)
      .where(and(
        eq(fillingOrderLines.id, body.fillingOrderLineId),
        eq(fillingOrderLines.fillingOrderId, orderId)
      )).limit(1);
    if (!line) return context.json({ error: '明細が見つかりません', code: 'FILLING_ORDER_LINE_NOT_FOUND' }, 422);
    if (unitCheck.unit !== line.unit) {
      return context.json({
        error: `納品単位は明細単位（${UNIT_LABELS_JA[line.unit as MeasureUnit] ?? '明細の単位'}）と一致させてください`,
        code: 'DELIVERY_UNIT_MISMATCH',
        lineUnit: line.unit,
        deliveredUnit: unitCheck.unit
      }, 422);
    }

    const [existing] = await db.select({ maxSequence: sql<number>`coalesce(max(${fillingDeliveries.deliverySequence}), 0)` })
      .from(fillingDeliveries)
      .where(eq(fillingDeliveries.fillingOrderLineId, line.id));
    const sequence = body?.deliverySequence ?? (existing?.maxSequence ?? 0) + 1;
    if (body?.deliverySequence !== undefined) {
      const [clash] = await db.select({ id: fillingDeliveries.id })
        .from(fillingDeliveries)
        .where(and(
          eq(fillingDeliveries.fillingOrderLineId, line.id),
          eq(fillingDeliveries.deliverySequence, sequence)
        )).limit(1);
      if (clash) {
        return context.json({ error: '納品連番が重複しています', code: 'DELIVERY_SEQUENCE_EXISTS' }, 422);
      }
    }

    const now = new Date();
    const deliveryId = uuidv7(now);
    const delivery = {
      id: deliveryId,
      fillingOrderId: orderId,
      fillingOrderLineId: line.id,
      unit: unitCheck.unit,
      deliveredQuantity: toQuantityString(quantityCheck.quantity),
      deliverySequence: sequence,
      deliveredAt: deliveredAt.date ?? now,
      carrierReference: optionalText(body?.carrierReference),
      note: optionalText(body?.note),
      createdAt: now
    };

    await db.transaction(async (tx) => {
      await tx.insert(fillingDeliveries).values(delivery);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILLING_DELIVERY_RECORDED',
        entityType: 'filling_delivery',
        entityId: deliveryId,
        afterState: delivery,
        occurredAt: now,
        requestMetadata: { operation: 'filling_delivery:create', fillingOrderId: orderId }
      });
    });

    const [created] = await db.select().from(fillingDeliveries).where(eq(fillingDeliveries.id, deliveryId)).limit(1);
    return context.json(created ?? delivery, 201);
  });

  // Commission readiness is written only here, never as a side effect of a
  // delivery (T-14). M5 (T-36): the evaluation is explicit and evidence-gated —
  // deliveries pending confirmation keep the state at MISSING_DATA or
  // PENDING_VERIFICATION, no readiness escalation and no commission calculation
  // ever happens as a side effect of recording a delivery.
  app.post('/api/projects/:projectId/commission-readiness', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'commission_readiness:evaluate', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const now = new Date();

    // Each evaluation carries its observations forward instead of re-deriving
    // them from scratch: the stored row is the project's evaluation record and
    // a recorded flag never regresses.
    const [previousReadiness] = await db.select()
      .from(commissionReadiness)
      .where(eq(commissionReadiness.projectId, projectId))
      .limit(1);

    const [registeredPo] = await db.select({ id: sevenPurchaseOrders.id })
      .from(sevenPurchaseOrders)
      .where(and(eq(sevenPurchaseOrders.projectId, projectId), isNotNull(sevenPurchaseOrders.officialRegisteredAt)))
      .limit(1);

    // M5 (T-36): a delivery is recorded as soon as its row exists for this
    // project, whether or not any evidence has been bound to it yet. The
    // confirmation check reads every delivery of this project, so a delivery
    // without verified evidence keeps the project at PENDING_VERIFICATION —
    // never READY — no matter when it was recorded. This endpoint is still the
    // only writer of commission_readiness: nothing here touches any other
    // table, and a confirmation row is only ever read.
    const allFilmDeliveries = await db.select({ id: filmDeliveries.id })
      .from(filmDeliveries)
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmDeliveries.filmSupplyOrderId))
      .where(eq(filmSupplyOrders.projectId, projectId));
    const allFillingDeliveries = await db.select({ id: fillingDeliveries.id })
      .from(fillingDeliveries)
      .innerJoin(fillingOrders, eq(fillingOrders.id, fillingDeliveries.fillingOrderId))
      .where(eq(fillingOrders.projectId, projectId));
    const filmDeliveryIds = allFilmDeliveries.map((row) => row.id);
    const fillingDeliveryIds = allFillingDeliveries.map((row) => row.id);
    const filmConfirmationRows = filmDeliveryIds.length === 0
      ? []
      : await db.select({ id: deliveryConfirmations.id })
        .from(deliveryConfirmations)
        .where(inArray(deliveryConfirmations.filmDeliveryId, filmDeliveryIds));
    const fillingConfirmationRows = fillingDeliveryIds.length === 0
      ? []
      : await db.select({ id: deliveryConfirmations.id })
        .from(deliveryConfirmations)
        .where(inArray(deliveryConfirmations.fillingDeliveryId, fillingDeliveryIds));

    const filmDeliveryRecorded = previousReadiness?.filmDeliveryRecorded || allFilmDeliveries.length > 0;
    const fillingDeliveryRecorded = previousReadiness?.fillingDeliveryRecorded || allFillingDeliveries.length > 0;
    const sevenPoOfficiallyRegistered = registeredPo !== undefined;
    const filmDeliveryConfirmed = allFilmDeliveries.length > 0
      && filmConfirmationRows.length === allFilmDeliveries.length;
    const fillingDeliveryConfirmed = allFillingDeliveries.length > 0
      && fillingConfirmationRows.length === allFillingDeliveries.length;

    // P1 policy P-3: a project with no filling order is film-only. Its filling
    // requirement is 対象外, and readiness is judged on the confirmed delivered
    // film quantity (納品数量の確定) alone.
    const [anyFillingOrder] = await db.select({ id: fillingOrders.id }).from(fillingOrders)
      .where(eq(fillingOrders.projectId, projectId)).limit(1);
    const fillingApplicable = anyFillingOrder !== undefined;
    // P1 review H1: per live film order (not deleted, not CANCELLED) — does it
    // have any delivery, and has every line been delivered up to its ordered
    // quantity? An order closed as delivered (FILM_DELIVERED or the assumed
    // receipt) counts as fixed even when delivered short. Confirmation of each
    // delivery stays the separate FILM_DELIVERY_PENDING_CONFIRMATION rule, so
    // READY needs both: the full quantity, and every delivery confirmed.
    const filmOrderFacts = await db.execute(sql`
      select o.id,
             exists (select 1 from film_deliveries d where d.film_supply_order_id = o.id) as has_delivery,
             o.status::text in ('FILM_DELIVERED', 'FILM_RECEIPT_ASSUMED_NO_ISSUE')
               or not exists (
                 select 1 from film_supply_order_lines l
                 where l.film_supply_order_id = o.id
                   and coalesce((select sum(d.delivered_quantity) from film_deliveries d
                                 where d.film_supply_order_line_id = l.id), 0)
                       < l.ordered_quantity
               ) as quantity_fixed
      from film_supply_orders o
      where o.project_id = ${projectId} and o.deleted_at is null and o.status::text <> 'CANCELLED'
    `);
    const filmOrderRows = (filmOrderFacts as unknown as { rows: Array<{ has_delivery: boolean; quantity_fixed: boolean }> }).rows;
    const filmOrders = {
      total: filmOrderRows.length,
      withoutDelivery: filmOrderRows.filter((row) => !row.has_delivery).length,
      quantityIncomplete: filmOrderRows.filter((row) => row.has_delivery && !row.quantity_fixed).length
    };
    const evaluation = evaluateCommissionReadiness({
      filmOrders,
      filmDeliveryRecorded,
      fillingDeliveryRecorded,
      sevenPoOfficiallyRegistered,
      filmDeliveryConfirmed,
      fillingDeliveryConfirmed,
      fillingApplicable
    });
    const isReady = evaluation.isReady;
    const readinessId = uuidv7(now);
    const readiness = {
      filmDeliveryRecorded,
      fillingDeliveryRecorded,
      sevenPoOfficiallyRegistered,
      filmDeliveryConfirmed,
      fillingDeliveryConfirmed,
      readinessState: evaluation.state,
      isReady,
      readyAt: isReady ? previousReadiness?.readyAt ?? now : null,
      evaluatedAt: now,
      evaluatedByUserId: user.id,
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.insert(commissionReadiness)
        .values({ id: readinessId, projectId, ...readiness })
        .onConflictDoUpdate({ target: commissionReadiness.projectId, set: readiness });
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'COMMISSION_READINESS_EVALUATED',
        entityType: 'commission_readiness',
        entityId: projectId,
        afterState: {
          projectId,
          ...readiness,
          blocking: evaluation.blocking,
          fillingRequirement: fillingApplicable ? 'required' : 'not_applicable'
        },
        occurredAt: now,
        requestMetadata: { operation: 'commission_readiness:evaluate' }
      });
    });

    // The delivered film quantity per line, as the readiness basis shows it.
    const quantityRows = await db.select({
      filmSupplyOrderId: filmSupplyOrders.id,
      orderCode: filmSupplyOrders.code,
      lineNumber: filmSupplyOrderLines.lineNumber,
      unit: filmSupplyOrderLines.unit,
      orderedQuantity: filmSupplyOrderLines.orderedQuantity,
      deliveredQuantity: sql<string>`coalesce((select sum(d.delivered_quantity) from film_deliveries d where d.film_supply_order_line_id = ${filmSupplyOrderLines.id}), 0)::numeric(14,3)::text`,
      confirmedQuantity: sql<string>`coalesce((select sum(d.delivered_quantity) from film_deliveries d where d.film_supply_order_line_id = ${filmSupplyOrderLines.id} and exists (select 1 from delivery_confirmations c where c.film_delivery_id = d.id)), 0)::numeric(14,3)::text`
    }).from(filmSupplyOrderLines)
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmSupplyOrderLines.filmSupplyOrderId))
      .where(and(eq(filmSupplyOrders.projectId, projectId), isNull(filmSupplyOrders.deletedAt)))
      .orderBy(filmSupplyOrders.code, filmSupplyOrderLines.lineNumber);

    const [row] = await db.select().from(commissionReadiness).where(eq(commissionReadiness.projectId, projectId)).limit(1);
    return context.json({
      ...(row ?? { id: readinessId, projectId, ...readiness }),
      readinessState: evaluation.state,
      blocking: evaluation.blocking,
      commissionCalculationAllowed: isCommissionCalculationAllowed(evaluation.state),
      fillingRequirement: fillingApplicable ? 'required' : 'not_applicable',
      basis: fillingApplicable ? 'film_and_filling_deliveries_confirmed' : 'film_delivered_quantity_confirmed',
      filmOrders,
      filmDeliveredQuantities: quantityRows.map((row) => ({
        ...row,
        display: {
          ordered: formatQuantityDisplay(row.orderedQuantity, row.unit),
          delivered: formatQuantityDisplay(row.deliveredQuantity, row.unit),
          confirmed: formatQuantityDisplay(row.confirmedQuantity, row.unit)
        }
      }))
    }, 201);
  });

  // ------------------------------------------------- M2: document intake (design
  // section 5.4). The server computes the digest, generates the storage path and
  // records size/type check results; the client filename is display metadata.
  interface DocumentUploadInput {
    documentType: DocumentType;
    issuerEntity: IssuerEntity;
    filename: string;
    contentType: unknown;
    bytes: Buffer;
    note: string | null;
    preOrderReferenceId: string | null;
    sevenPurchaseOrderId: string | null;
    filmSupplyOrderId: string | null;
    makerPurchaseOrderId: string | null;
    designKey: string | null;
    originalReceivedAt: Date | null;
  }

  type UploadPayloadResult =
    | { ok: true; input: DocumentUploadInput }
    | { ok: false; code: string; message: string };

  async function readDocumentUpload(context: any): Promise<UploadPayloadResult> {
    const contentTypeHeader = context.req.header('content-type') ?? '';
    let raw: Record<string, unknown>;
    let bytes: Buffer;
    let filename: unknown;

    if (contentTypeHeader.includes('multipart/form-data')) {
      const body = await context.req.parseBody().catch(() => null) as Record<string, unknown> | null;
      if (!body) return { ok: false, code: 'INVALID_UPLOAD_PAYLOAD', message: 'multipart payload could not be read' };
      const file = body.file;
      if (!(file instanceof File)) {
        return { ok: false, code: 'DOCUMENT_FILE_REQUIRED', message: 'a file part named "file" is required' };
      }
      bytes = Buffer.from(await file.arrayBuffer());
      filename = typeof body.filename === 'string' && body.filename.length > 0 ? body.filename : file.name;
      raw = body;
    } else {
      const body = await context.req.json().catch(() => null) as any;
      if (!body) return { ok: false, code: 'INVALID_UPLOAD_PAYLOAD', message: 'request body must be JSON or multipart' };
      if (typeof body?.contentBase64 !== 'string') {
        return { ok: false, code: 'DOCUMENT_CONTENT_REQUIRED', message: 'contentBase64 is required' };
      }
      bytes = Buffer.from(body.contentBase64, 'base64');
      filename = body?.filename;
      raw = body;
    }

    if (typeof filename !== 'string' || filename.length === 0) {
      return { ok: false, code: 'DOCUMENT_FILENAME_REQUIRED', message: 'filename is required (display metadata only)' };
    }
    if (hasUnsafePostgresText(raw)) {
      return { ok: false, code: 'VALIDATION_FAILED', message: '入力内容を確認してください' };
    }
    if (hasMalformedUuidInput(raw, ['preOrderReferenceId', 'sevenPurchaseOrderId', 'filmSupplyOrderId', 'makerPurchaseOrderId'])) {
      return { ok: false, code: 'VALIDATION_FAILED', message: '紐付け先のIDが不正です' };
    }
    const typeCheck = validateDocumentType(raw.documentType);
    if (!typeCheck.ok) return { ok: false, code: typeCheck.code, message: typeCheck.message };
    const issuerCheck = validateIssuerEntity(raw.issuerEntity);
    if (!issuerCheck.ok) return { ok: false, code: issuerCheck.code, message: issuerCheck.message };

    const contentType = raw.contentType ?? (raw.file instanceof File ? raw.file.type : undefined);
    const receivedAt = parseOptionalDate(raw.originalReceivedAt);
    if (!receivedAt.ok) return { ok: false, code: 'INVALID_DATE', message: '原本受領日が不正です' };

    return {
      ok: true,
      input: {
        documentType: typeCheck.documentType,
        issuerEntity: issuerCheck.issuerEntity,
        filename,
        contentType,
        bytes,
        note: optionalText(raw.note),
        preOrderReferenceId: typeof raw.preOrderReferenceId === 'string' ? raw.preOrderReferenceId : null,
        sevenPurchaseOrderId: typeof raw.sevenPurchaseOrderId === 'string' ? raw.sevenPurchaseOrderId : null,
        filmSupplyOrderId: typeof raw.filmSupplyOrderId === 'string' && raw.filmSupplyOrderId.length > 0
          ? raw.filmSupplyOrderId
          : null,
        designKey: optionalText(raw.designKey),
        // M8-HARDEN FIX B2 (d): the maker PO an acceptance evidence is for.
        makerPurchaseOrderId: typeof raw.makerPurchaseOrderId === 'string' && raw.makerPurchaseOrderId.length > 0
          ? raw.makerPurchaseOrderId
          : null,
        originalReceivedAt: receivedAt.date
      }
    };
  }

  app.post('/api/projects/:projectId/documents', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const projectId = context.req.param('projectId');
    if (!isUuid(projectId)) {
      return context.json({
        error: '経路パラメータ（projectId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const decision = canPerform(toActor(user), 'document:create', 'F1', projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [project] = await db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
    if (!project || project.deletedAt) return context.json({ error: '案件が見つかりません', code: 'PROJECT_NOT_FOUND' }, 404);

    const payload = await readDocumentUpload(context);
    if (!payload.ok) return context.json({ error: payload.message, code: payload.code }, 422);
    const input = payload.input;

    // Size and type checks run before anything is persisted, so a rejected
    // upload leaves no rows and no file.
    const contentCheck: DocumentContentCheck = evaluateDocumentContent(input.bytes, input.contentType);
    if (!contentCheck.ok) return context.json({ error: contentCheck.message, code: contentCheck.code }, 422);

    // M3/M4 order linkage: a document may declare which film supply order it
    // belongs to. Artwork-bound types (proof, approval evidence) additionally
    // name the design (T-35), while send and acceptance evidence is about the
    // whole maker paper and carries the order alone (design section 5.4). The
    // binding is validated once at intake and trusted everywhere else.
    let artworkBindingOrderId: string | null = null;
    if (input.filmSupplyOrderId) {
      const [boundOrder] = await db.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, input.filmSupplyOrderId)).limit(1);
      if (!boundOrder || boundOrder.deletedAt || boundOrder.projectId !== projectId) {
        return context.json({
          error: '紐付け対象のフィルム発注がこの案件に見つかりません',
          code: 'FILM_SUPPLY_ORDER_PROJECT_MISMATCH'
        }, 422);
      }
      if (!input.designKey && isArtworkBoundDocumentType(input.documentType)) {
        return context.json({ error: '発注に紐付ける場合はデザインキーが必要です', code: 'DESIGN_KEY_REQUIRED' }, 422);
      }
      artworkBindingOrderId = boundOrder.id;
    }

    // M8-HARDEN FIX B2 (d): the acceptance evidence of one maker PO names that
    // maker PO. The binding is validated once at intake and read everywhere
    // else, so an acceptance document can never close a paper it was not
    // uploaded for — one order can hold a cancelled and a live maker PO.
    let makerPoBindingId: string | null = null;
    if (input.makerPurchaseOrderId) {
      const [boundPo] = await db.select({
        id: makerPurchaseOrders.id,
        filmSupplyOrderId: makerPurchaseOrders.filmSupplyOrderId
      }).from(makerPurchaseOrders)
        .where(eq(makerPurchaseOrders.id, input.makerPurchaseOrderId)).limit(1);
      if (!boundPo || boundPo.filmSupplyOrderId !== artworkBindingOrderId) {
        return context.json({
          error: '紐付け対象のメーカー発注書が、この書類の発注に見つかりません',
          code: 'MAKER_PO_BINDING_MISMATCH'
        }, 422);
      }
      makerPoBindingId = boundPo.id;
    }

    // A logical document is (project, type, issuer, filename). Re-uploading the
    // same bytes to it resolves to the existing version and writes nothing (T-27).
    const [existingDocument] = await db.select().from(documents).where(and(
      eq(documents.projectId, projectId),
      eq(documents.documentType, input.documentType),
      eq(documents.issuerEntity, input.issuerEntity),
      eq(documents.originalFilename, input.filename)
    )).limit(1);
    if (existingDocument) {
      const bindingConflict = (existingDocument.filmSupplyOrderId ?? null) !== artworkBindingOrderId
        || (existingDocument.designKey ?? null) !== input.designKey
        || (existingDocument.makerPurchaseOrderId ?? null) !== makerPoBindingId;
      if (bindingConflict) {
        // P4 N13: say which order (and design) the registered document is bound
        // to, so the screen can name it and link to it. Same project only — the
        // caller may already read that project's orders.
        const [boundOrder] = existingDocument.filmSupplyOrderId
          ? await db.select({ id: filmSupplyOrders.id, code: filmSupplyOrders.code }).from(filmSupplyOrders)
            .where(eq(filmSupplyOrders.id, existingDocument.filmSupplyOrderId)).limit(1)
          : [];
        return context.json({
          error: '既存の書類は別のアートワーク紐付けを持っています',
          code: 'DOCUMENT_BINDING_CONFLICT',
          existing: {
            documentId: existingDocument.id,
            orderId: boundOrder?.id ?? null,
            orderCode: boundOrder?.code ?? null,
            designKey: existingDocument.designKey ?? null,
            makerPurchaseOrderId: existingDocument.makerPurchaseOrderId ?? null
          }
        }, 422);
      }
      const [existingVersion] = await db.select().from(documentVersions).where(and(
        eq(documentVersions.documentId, existingDocument.id),
        eq(documentVersions.sha256, contentCheck.sha256)
      )).limit(1);
      if (existingVersion) {
        return context.json({ document: existingDocument, version: existingVersion, idempotent: true }, 200);
      }
    }

    // Precedence gate (T-04, T-05): official artifacts are downstream of a
    // purchase order that is officially registered AND checklist-verified.
    let linkedPo: typeof sevenPurchaseOrders.$inferSelect | null = null;
    if (input.sevenPurchaseOrderId) {
      const [po] = await db.select().from(sevenPurchaseOrders)
        .where(eq(sevenPurchaseOrders.id, input.sevenPurchaseOrderId)).limit(1);
      if (!po || po.projectId !== projectId) {
        return context.json({ error: 'セブン発注書がこの案件に見つかりません', code: 'SEVEN_PO_PROJECT_MISMATCH' }, 422);
      }
      linkedPo = po;
    }
    // P2 R22: デザイン入稿データ is about one film order. It must name that order,
    // and it carries the order's own seven PO (the 0004 documents CHECK), never
    // another one. It is not an official artifact, so no precedence gate runs.
    if (isOrderBoundSubmissionDocumentType(input.documentType)) {
      const [boundOrder] = artworkBindingOrderId
        ? await db.select({ sevenPurchaseOrderId: filmSupplyOrders.sevenPurchaseOrderId })
          .from(filmSupplyOrders).where(eq(filmSupplyOrders.id, artworkBindingOrderId)).limit(1)
        : [];
      const orderPoId = boundOrder?.sevenPurchaseOrderId ?? null;
      if (!orderPoId || (linkedPo && linkedPo.id !== orderPoId)) {
        return context.json({
          error: 'デザイン入稿データは、セブン化学発注書が紐付いた発注を指定して登録してください',
          code: 'ARTWORK_SUBMISSION_ORDER_REQUIRED'
        }, 422);
      }
      if (!linkedPo) {
        const [orderPo] = await db.select().from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, orderPoId)).limit(1);
        linkedPo = orderPo ?? null;
      }
    }
    if (isOfficialArtifactDocumentType(input.documentType)) {
      if (!linkedPo) {
        return context.json({ error: '検証済みのセブン発注書の紐付けが必要です', code: 'SEVEN_PO_REQUIRED' }, 422);
      }
      const gate = evaluateSevenPoPrecedenceGate(linkedPo);
      if (!gate.ok) return context.json({ error: gate.message, code: gate.code }, 422);
    }

    // Pre-order reference flow: a PO document arriving before a verified PO
    // becomes an append-only pre_order_references row.
    let preOrderReferenceId: string | null = null;
    let newReference: typeof preOrderReferences.$inferInsert | null = null;
    if (input.documentType === 'seven_po') {
      if (input.preOrderReferenceId) {
        const [reference] = await db.select().from(preOrderReferences).where(and(
          eq(preOrderReferences.id, input.preOrderReferenceId),
          eq(preOrderReferences.projectId, projectId)
        )).limit(1);
        if (!reference) {
          return context.json({ error: '先行発注参照が見つかりません', code: 'PRE_ORDER_REFERENCE_NOT_FOUND' }, 422);
        }
        preOrderReferenceId = reference.id;
      } else {
        const now = new Date();
        const referenceId = uuidv7(now);
        newReference = {
          id: referenceId,
          projectId,
          referenceCode: `PRE-${now.getTime().toString(36).toUpperCase()}-${randomHex(4)}`,
          note: input.note ?? `先行発注参照（${input.filename}）`,
          originalReceivedAt: input.originalReceivedAt ?? now,
          createdByUserId: user.id,
          createdAt: now,
          updatedAt: now
        };
        preOrderReferenceId = referenceId;
      }
    }

    // Identical bytes always keep referencing the same physical file (T-26).
    const storageRoot = documentStorageRoot();
    const [sharedVersion] = await db.select({ storagePath: documentVersions.storagePath })
      .from(documentVersions)
      .where(eq(documentVersions.sha256, contentCheck.sha256))
      .orderBy(desc(documentVersions.createdAt))
      .limit(1);
    const storagePath = await resolveStoragePath(storageRoot, contentCheck.sha256, input.bytes, sharedVersion?.storagePath);

    const now = new Date();
    const documentId = existingDocument?.id ?? uuidv7(now);
    let versionNumber = 1;
    if (existingDocument) {
      const [maxRow] = await db.select({ maxVersion: sql<number>`coalesce(max(${documentVersions.versionNumber}), 0)` })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, existingDocument.id));
      versionNumber = (maxRow?.maxVersion ?? 0) + 1;
    }
    // A document's first version shares the document's identity: the version
    // that created the logical document is addressable by either id, so
    // evidence records (approval, send, acceptance) can be resolved from the
    // document or from the version that was cited. Later versions of the same
    // logical document get their own identity.
    const versionId = versionNumber === 1 ? documentId : uuidv7(now);
    const newDocument: typeof documents.$inferInsert | null = existingDocument ? null : {
      id: documentId,
      projectId,
      documentType: input.documentType,
      issuerEntity: input.issuerEntity,
      originalFilename: input.filename,
      note: input.note,
      preOrderReferenceId,
      sevenPurchaseOrderId: linkedPo?.id ?? null,
      filmSupplyOrderId: artworkBindingOrderId,
      makerPurchaseOrderId: makerPoBindingId,
      designKey: artworkBindingOrderId ? input.designKey : null,
      verificationStatus: 'unverified',
      verifiedByUserId: null,
      verifiedAt: null,
      verificationNote: null,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now
    };
    const versionRow = {
      id: versionId,
      documentId,
      versionNumber,
      sha256: contentCheck.sha256,
      byteSize: contentCheck.byteSize,
      storagePath,
      originalFilename: input.filename,
      declaredMimeType: contentCheck.declaredMimeType,
      detectedMimeType: contentCheck.detectedMimeType,
      sizeCheckPassed: contentCheck.sizeCheckPassed,
      typeCheckPassed: contentCheck.typeCheckPassed,
      createdByUserId: user.id,
      createdAt: now
    };

    await db.transaction(async (tx) => {
      if (newReference) {
        await tx.insert(preOrderReferences).values(newReference);
        await recordAuditEvent(tx, {
          projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'PRE_ORDER_REFERENCE_CREATED',
          entityType: 'pre_order_reference',
          entityId: newReference.id,
          afterState: newReference,
          occurredAt: now,
          requestMetadata: { operation: 'document:create', documentType: input.documentType }
        });
      }
      if (newDocument) {
        await tx.insert(documents).values(newDocument);
        await recordAuditEvent(tx, {
          projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'DOCUMENT_CREATED',
          entityType: 'document',
          entityId: documentId,
          afterState: newDocument,
          occurredAt: now,
          requestMetadata: { operation: 'document:create' }
        });
      }
      await tx.insert(documentVersions).values(versionRow);
      await recordAuditEvent(tx, {
        projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'DOCUMENT_VERSION_UPLOADED',
        entityType: 'document_version',
        entityId: versionRow.id,
        afterState: {
          ...versionRow,
          documentType: (newDocument ?? existingDocument)?.documentType,
          issuerEntity: (newDocument ?? existingDocument)?.issuerEntity ?? null,
          filmSupplyOrderId: (newDocument ?? existingDocument)?.filmSupplyOrderId ?? null,
          designKey: (newDocument ?? existingDocument)?.designKey ?? null
        },
        occurredAt: now,
        requestMetadata: { operation: 'document:create', documentId }
      });
    });

    // P0 review H1: approval evidence whose bytes are already on this order
    // under another issuer is stored (it is the same file), but the answer says
    // so — the approval endpoint will treat both uploads as one evidence.
    const warnings: Array<{ code: string; message: string }> = [];
    const storedDocument = newDocument ?? existingDocument;
    if (storedDocument?.documentType === 'approval_evidence' && storedDocument.filmSupplyOrderId) {
      const [sameBytes] = await db.select({ issuerEntity: documents.issuerEntity })
        .from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .where(and(
          eq(documents.filmSupplyOrderId, storedDocument.filmSupplyOrderId),
          eq(documents.documentType, 'approval_evidence'),
          eq(documentVersions.sha256, versionRow.sha256),
          ne(documents.issuerEntity, storedDocument.issuerEntity)
        ))
        .limit(1);
      if (sameBytes) {
        warnings.push({
          code: 'SAME_CONTENT_OTHER_ISSUER',
          message: '同じ内容の承認証跡が別の発行元ですでに登録されています。組織ごとに別の承認書類を使ってください'
        });
      }
    }

    return context.json(
      { document: storedDocument, version: versionRow, idempotent: false, warnings },
      newDocument ? 201 : 200
    );
  });

  app.post('/api/documents/:documentId/verify', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const documentId = context.req.param('documentId');
    if (!isUuid(documentId)) {
      return context.json({
        error: '経路パラメータ（documentId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [current] = await db.select().from(documents).where(eq(documents.id, documentId)).limit(1);
    if (!current) return context.json({ error: '書類が見つかりません', code: 'DOCUMENT_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'document:verify', 'F1', current.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const status = body?.verificationStatus;
    if (status !== 'verified' && status !== 'mismatch') {
      return context.json({
        error: 'verificationStatus は verified または mismatch です',
        code: 'INVALID_VERIFICATION_STATUS'
      }, 422);
    }

    const versionRows = await db.select({ id: documentVersions.id }).from(documentVersions)
      .where(eq(documentVersions.documentId, documentId));
    const selfDecision = await selfVerificationFacts(user, versionRows.map((row) => row.id), [current.createdByUserId]);
    // P-4 (decision 2): staff never confirm evidence they uploaded themselves.
    if ('refusal' in selfDecision) return context.json(selfDecision.refusal, 403);
    const selfCheck = selfDecision.facts;
    const now = new Date();
    const updated = {
      verificationStatus: status,
      verifiedByUserId: user.id,
      verifiedAt: now,
      verificationNote: optionalText(body?.verificationNote),
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.update(documents).set(updated).where(eq(documents.id, documentId));
      await recordAuditEvent(tx, {
        projectId: current.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'DOCUMENT_VERIFICATION_RECORDED',
        entityType: 'document',
        entityId: documentId,
        beforeState: {
          verificationStatus: current.verificationStatus,
          verifiedAt: current.verifiedAt,
          verifiedByUserId: current.verifiedByUserId
        },
        afterState: { ...current, ...updated, ...selfCheck },
        occurredAt: now,
        requestMetadata: { operation: 'document:verify' }
      });
    });
    const [verifierRow] = await db.select({ displayName: users.displayName }).from(users).where(eq(users.id, user.id)).limit(1);
    return context.json({
      ...current,
      ...updated,
      verifiedBy: { id: user.id, displayName: verifierRow?.displayName ?? null },
      ...selfCheck
    });
  });

  // --------------------------- M2: seven PO authenticity checklist (design
  // section 5.10). verificationStatus is only ever written here, from a human
  // record of all required items; estimating authenticity from metadata is
  // impossible by construction.
  app.post('/api/seven-purchase-orders/:poId/verification-checklist', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [current] = await db.select().from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, poId)).limit(1);
    if (!current) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'seven_po:verify', 'F1', current.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const evaluation = evaluateSevenPoChecklist(body);
    if (!evaluation.ok) {
      return context.json({
        error: evaluation.message,
        code: evaluation.code,
        missing: evaluation.missing
      }, 422);
    }

    const now = new Date();
    const updated = {
      verificationStatus: evaluation.status,
      verifiedByUserId: user.id,
      verifiedAt: now,
      verificationNote: evaluation.checklist.verificationNote,
      authenticityChecklist: evaluation.checklist,
      reviewPending: evaluation.reviewPending,
      reviewNote: evaluation.reviewPending
        ? evaluation.checklist.quoteComparisonNote ?? '見積と発注書の突合結果に不一致があります'
        : null,
      updatedAt: now
    };
    await db.transaction(async (tx) => {
      await tx.update(sevenPurchaseOrders).set(updated).where(eq(sevenPurchaseOrders.id, poId));
      await recordAuditEvent(tx, {
        projectId: current.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'SEVEN_PO_VERIFICATION_RECORDED',
        entityType: 'seven_purchase_order',
        entityId: poId,
        beforeState: {
          verificationStatus: current.verificationStatus,
          verifiedAt: current.verifiedAt,
          verifiedByUserId: current.verifiedByUserId,
          reviewPending: current.reviewPending
        },
        afterState: { ...current, ...updated },
        occurredAt: now,
        requestMetadata: { operation: 'seven_po:verify' }
      });
    });
    return context.json({ ...current, ...updated });
  });

  // Official registration of a pre-order reference: stamps official_registered_at
  // together with promoted_at/promoted_by, but only once the linked seven
  // purchase order passed the authenticity checklist.
  app.post('/api/pre-order-references/:preOrderId/promote-official', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const preOrderId = context.req.param('preOrderId');
    if (!isUuid(preOrderId)) {
      return context.json({
        error: '経路パラメータ（preOrderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [reference] = await db.select().from(preOrderReferences).where(eq(preOrderReferences.id, preOrderId)).limit(1);
    if (!reference) return context.json({ error: '先行発注参照が見つかりません', code: 'PRE_ORDER_REFERENCE_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'pre_order:promote', 'F1', reference.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const [po] = await db.select().from(sevenPurchaseOrders)
      .where(eq(sevenPurchaseOrders.preOrderReferenceId, reference.id))
      .orderBy(desc(sevenPurchaseOrders.createdAt))
      .limit(1);
    if (!po) {
      return context.json({ error: 'この参照に紐づくセブン発注書がありません', code: 'SEVEN_PO_NOT_LINKED' }, 422);
    }
    if (po.reviewPending) {
      return context.json({ error: '見積と発注書の突合レビューが未解決です', code: 'PO_REVIEW_PENDING' }, 422);
    }
    if (po.verificationStatus !== 'verified') {
      return context.json({ error: 'セブン発注書の真正性確認が完了していません', code: 'SEVEN_PO_NOT_VERIFIED' }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    const registeredAt = parseOptionalDate(body?.officialRegisteredAt);
    if (!registeredAt.ok) return context.json({ error: '公式登録日が不正です', code: 'INVALID_DATE' }, 422);

    const now = new Date();
    let written: typeof po | null = null;
    let operation: string | null = null;
    try {
      await db.transaction(async (tx) => {
        const [locked] = await tx.select().from(sevenPurchaseOrders)
          .where(eq(sevenPurchaseOrders.id, po.id)).limit(1).for('update');
        if (!locked) throw new OfficialRegistrationRace();
        const decision = canWriteSevenPoOfficialDate(
          toActor(user),
          locked.officialRegisteredAt,
          'F1',
          locked.projectId
        );
        if (!decision.allowed) throw new OfficialRegistrationForbidden();
        if (locked.reviewPending) {
          throw new OfficialRegistrationReviewPending();
        }
        if (locked.verificationStatus !== 'verified') {
          throw new OfficialRegistrationNotVerified();
        }

        const isOverwrite = locked.officialRegisteredAt !== null;
        operation = isOverwrite
          ? 'pre_order:promote_official_overwrite'
          : 'pre_order:promote_official';
        const updated = {
          officialRegisteredAt: registeredAt.date ?? now,
          promotedAt: now,
          promotedByUserId: user.id,
          updatedAt: now
        };
        const updateFilter = isOverwrite
          ? eq(sevenPurchaseOrders.id, locked.id)
          : and(
            eq(sevenPurchaseOrders.id, locked.id),
            isNull(sevenPurchaseOrders.officialRegisteredAt)
          );
        const updatedRows = await tx.update(sevenPurchaseOrders).set(updated)
          .where(updateFilter)
          .returning();
        if (updatedRows.length === 0) throw new OfficialRegistrationRace();
        written = updatedRows[0]!;
        await recordAuditEvent(tx, {
          projectId: locked.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'PRE_ORDER_PROMOTED_OFFICIAL',
          entityType: 'seven_purchase_order',
          entityId: locked.id,
          beforeState: locked,
          afterState: written,
          occurredAt: now,
          requestMetadata: { operation, preOrderReferenceId: reference.id }
        });
      });
    } catch (error) {
      if (error instanceof OfficialRegistrationForbidden) {
        return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
      }
      if (error instanceof OfficialRegistrationReviewPending) {
        return context.json({ error: '見積と発注書の突合レビューが未解決です', code: 'PO_REVIEW_PENDING' }, 422);
      }
      if (error instanceof OfficialRegistrationNotVerified) {
        return context.json({ error: 'セブン発注書の真正性確認が完了していません', code: 'SEVEN_PO_NOT_VERIFIED' }, 422);
      }
      if (error instanceof OfficialRegistrationRace) {
        return context.json({
          error: '公式登録日が別の記録で登録されました',
          code: 'OFFICIAL_DATE_ALREADY_REGISTERED'
        }, 409);
      }
      throw error;
    }
    return context.json(written);
  });

  // Supply-order registration against a seven purchase order (T-04, T-05):
  // the precedence gate is evaluated before anything is written.
  app.post('/api/seven-purchase-orders/:poId/supply-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [po] = await db.select().from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, poId)).limit(1);
    if (!po) return context.json({ error: 'セブン発注書が見つかりません', code: 'SEVEN_PO_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'supply_order:create', 'F1', po.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const gate = evaluateSevenPoPrecedenceGate(po);
    if (!gate.ok) return context.json({ error: gate.message, code: gate.code }, 422);

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    // P4 H7②: same numbering rule as POST /api/projects/:projectId/film-supply-orders.
    const codeInput = readOrderCodeInput(body?.code, context.req.header(IDEMPOTENCY_HEADER));
    if (!codeInput.ok) return context.json(codeInput.body, codeInput.status);
    const rawLines = Array.isArray(body?.lines) ? body.lines : [];
    const lines: OrderLineInput[] = [];
    for (const rawLine of rawLines) {
      const lineCheck = validateOrderLineInput('film', rawLine);
      if (!lineCheck.ok) return context.json({ error: lineCheck.message, code: lineCheck.code }, 422);
      lines.push(lineCheck.line);
    }
    // M7-SEC3 FIX 3 / P0 R01: the G6 transaction terms are a required,
    // explicit choice at creation ('undetermined' only when picked on purpose).
    const paymentTermsCheck = requiredPaymentTermsInput(body?.paymentTerms);
    if (!paymentTermsCheck.ok) {
      return context.json({ error: paymentTermsCheck.message, code: paymentTermsCheck.code }, 422);
    }

    const now = new Date();
    const orderId = uuidv7(now);
    const order = {
      id: orderId,
      projectId: po.projectId,
      code: codeInput.mode === 'manual' ? codeInput.code : '',
      status: 'DRAFT' as const,
      sevenPurchaseOrderId: po.id,
      paymentTerms: paymentTermsCheck.value,
      holdReason: null,
      exceptionNote: null,
      createdByUserId: user.id,
      createdAt: now,
      updatedAt: now,
      deletedAt: null
    };
    let autoAdvanced: AppliedAutoStep[] = [];
    let projectActivated = false;
    // p8/small Q7: the creation row first, then the project's activation (same time, ids drawn and sorted).
    const [createdAuditId, activatedAuditId] = [uuidv7(now), uuidv7(now)].sort() as [string, string];
    await db.transaction(async (tx) => {
      if (codeInput.mode === 'auto') {
        const [owner] = await tx.select({ code: projects.code }).from(projects).where(eq(projects.id, po.projectId)).limit(1);
        if (!owner) throw new Error('seven PO project missing');
        order.code = await allocateFilmOrderCode(tx, owner.code);
      }
      await tx.insert(filmSupplyOrders).values(order);
      if (lines.length > 0) {
        const insertedLines = await tx.insert(filmSupplyOrderLines).values(lines.map((line) => ({
          id: uuidv7(now),
          filmSupplyOrderId: orderId,
          lineNumber: line.lineNumber,
          description: line.description,
          orderedQuantity: line.orderedQuantity,
          unit: line.unit
        }))).returning();
        // F-00 contract parity: the Seven-PO-bound creation endpoint and the
        // project creation endpoint must both make every line selectable on the
        // deliveries screen. operation distinguishes the creation path.
        for (const line of insertedLines) {
          await recordAuditEvent(tx, {
            projectId: po.projectId,
            actorUserId: user.id,
            action: 'FILM_SUPPLY_ORDER_LINE_CREATED',
            entityType: 'film_supply_order_line',
            entityId: line.id,
            afterState: line,
            occurredAt: now,
            requestMetadata: { operation: 'supply_order:create', filmSupplyOrderId: orderId }
          });
        }
      }
      await recordAuditEvent(tx, {
        projectId: po.projectId,
        id: createdAuditId,
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_CREATED',
        entityType: 'film_supply_order',
        entityId: orderId,
        afterState: { ...order, lineCount: lines.length, registeredFromSevenPoId: po.id, codeSource: codeInput.mode },
        occurredAt: now,
        requestMetadata: { operation: 'supply_order:create', sevenPurchaseOrderId: po.id }
      });
      projectActivated = await activateProjectOnFirstOrder(tx, {
        projectId: po.projectId, orderId, actorUserId: user.id, now, auditId: activatedAuditId, operation: 'supply_order:create'
      });
      // P1 R23: an order created against a registered and verified seven PO
      // is セブン化学発注書確認済 at once (same gate as the manual step).
      autoAdvanced = await applyAutoAdvance(tx, { orderId, actorUserId: user.id, trigger: 'supply_order:create', now });
    });

    const createdLines = await db.select().from(filmSupplyOrderLines)
      .where(eq(filmSupplyOrderLines.filmSupplyOrderId, orderId));
    const createdStatus = autoAdvanced.length > 0 ? autoAdvanced[autoAdvanced.length - 1]!.to : order.status;
    return context.json({
      ...order,
      status: createdStatus,
      // P4 H7②: 'auto' when the server numbered the code, 'manual' when typed.
      codeSource: codeInput.mode,
      lines: createdLines,
      autoAdvanced,
      // p8/small Q7: true when this first order made the project 「有効」 (DRAFT → ACTIVE).
      projectActivated,
      // P0 R01 warning, now on the automatic step to SEVEN_PO_VERIFIED.
      warnings: undeterminedPaymentTermsWarnings(autoAdvanced, order.paymentTerms)
    }, 201);
  });

  // --------------------------- M3: proof revisions and dual approval (design
  // sections 5.7 and 6.1). Approvals are external facts recorded by an internal
  // user; the dual-approval gate is derived from the append-only event log and
  // is never stored on the order.
  async function loadApprovalContext(
    orderId: string,
    executor: MakerPoQueryExecutor = db
  ): Promise<{
    revisions: ArtworkRevisionView[];
    events: ApprovalEventView[];
    verifications: EvidenceVerificationView[];
  }> {
    const revisionRows = await executor.select({
      id: artworkRevisions.id,
      filmSupplyOrderId: artworkRevisions.filmSupplyOrderId,
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo,
      fileSha256: documentVersions.sha256,
      lotMarking: artworkRevisions.lotMarking
    }).from(artworkRevisions)
      .innerJoin(documentVersions, eq(documentVersions.id, artworkRevisions.fileDocumentVersionId))
      .where(eq(artworkRevisions.filmSupplyOrderId, orderId));

    const revisionIds = revisionRows.map((row) => row.id);
    const eventRows = revisionIds.length === 0
      ? [] as ApprovalEventView[]
      : await executor.select({
        id: artworkApprovalEvents.id,
        artworkRevisionId: artworkApprovalEvents.artworkRevisionId,
        organization: artworkApprovalEvents.organization,
        decision: artworkApprovalEvents.decision,
        approvedFileSha256: artworkApprovalEvents.approvedFileSha256,
        recordedAt: artworkApprovalEvents.recordedAt,
        eventTime: artworkApprovalEvents.eventTime,
        supersedesEventId: artworkApprovalEvents.supersedesEventId,
        evidenceDocumentVersionId: artworkApprovalEvents.evidenceDocumentVersionId,
        evidenceIdentifier: artworkApprovalEvents.evidenceIdentifier,
        // M8-OPERATOR FIX 4: the gate must know which approvals are still only
        // recorded-but-pending manual identifier verification.
        evidenceIdentifierStatus: artworkApprovalEvents.evidenceIdentifierStatus
      }).from(artworkApprovalEvents)
        .where(inArray(artworkApprovalEvents.artworkRevisionId, revisionIds));

    // M8-OPER2 FIX 2: the manual verifications that decide which pending
    // approvals count. Append-only rows read in recording order; the latest one
    // per approval event wins inside the gate derivation.
    const verificationRows = revisionIds.length === 0
      ? [] as EvidenceVerificationView[]
      : await executor.select({
        id: evidenceManualVerifications.id,
        approvalEventId: evidenceManualVerifications.approvalEventId,
        artworkRevisionId: evidenceManualVerifications.artworkRevisionId,
        approvedFileSha256: evidenceManualVerifications.approvedFileSha256,
        result: evidenceManualVerifications.result,
        verifierName: evidenceManualVerifications.verifierName,
        verifiedAt: evidenceManualVerifications.verifiedAt,
        recordedAt: evidenceManualVerifications.recordedAt,
        // P5 R1: the basis the representative wrote — the staff slot of a 却下 says why.
        reasonNote: evidenceManualVerifications.reasonNote
      }).from(evidenceManualVerifications)
        .where(inArray(evidenceManualVerifications.artworkRevisionId, revisionIds)) as EvidenceVerificationView[];
    // result is a text column held to the EvidenceVerificationResult vocabulary by
    // the evidence_manual_verifications_result_vocabulary CHECK (migration 0017).

    // P0 review M8 / H1: approvals recorded before the issuer rule (or before
    // content-based sharing checks) are judged by the same rules here, so the
    // gate never counts them on their own:
    // - evidence issued by someone other than the approving organization, with
    //   no declared shared-evidence exception, never counts (its manual
    //   verifications are ignored too);
    // - the same evidence content already cited by the other organization
    //   waits for the representative's manual verification.
    const integrity = await approvalEvidenceIntegrity(eventRows, executor);
    const blockedEventIds = new Set<string>();
    const events = eventRows.map((event) => {
      const facts = integrity.get(event.id);
      if (!facts || event.decision !== 'APPROVE') return event;
      if (facts.issuerBlocked) {
        blockedEventIds.add(event.id);
        return { ...event, evidenceIdentifierStatus: 'pending_manual_verification' as const };
      }
      if (facts.sameContentEventId !== null && facts.sharedEvidenceException === null
        && event.evidenceIdentifierStatus !== 'pending_manual_verification') {
        return { ...event, evidenceIdentifierStatus: 'pending_manual_verification' as const };
      }
      return event;
    });
    const verifications = verificationRows.filter((verification) => !blockedEventIds.has(verification.approvalEventId));
    return { revisions: revisionRows, events, verifications };
  }

  /**
   * P0 review M8 / H1: per approval event, the issuer of its evidence, whether
   * that issuer is the approving organization, the declared shared-evidence
   * exception (from the append-only ARTWORK_APPROVAL_RECORDED row), and whether
   * an earlier event of the other organization cites the same document or the
   * same bytes.
   */
  async function approvalEvidenceIntegrity(
    events: readonly ApprovalEventView[],
    executor: MakerPoQueryExecutor = db
  ): Promise<Map<string, {
    issuerEntity: string | null;
    sha256: string | null;
    issuerMatchesOrganization: boolean;
    sharedEvidenceException: { reason: string } | null;
    issuerBlocked: boolean;
    sameContentEventId: string | null;
  }>> {
    const result = new Map<string, {
      issuerEntity: string | null;
      sha256: string | null;
      issuerMatchesOrganization: boolean;
      sharedEvidenceException: { reason: string } | null;
      issuerBlocked: boolean;
      sameContentEventId: string | null;
    }>();
    const versionIds = [...new Set(events.map((event) => event.evidenceDocumentVersionId).filter((id): id is string => typeof id === 'string'))];
    if (versionIds.length === 0) return result;
    const versions = await executor.select({
      versionId: documentVersions.id,
      documentId: documentVersions.documentId,
      sha256: documentVersions.sha256,
      issuerEntity: documents.issuerEntity
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(inArray(documentVersions.id, versionIds));
    const byVersion = new Map(versions.map((version) => [version.versionId, version]));
    const recorded = await executor.select({ entityId: auditEvents.entityId, afterState: auditEvents.afterState })
      .from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'artwork_approval_event'),
        eq(auditEvents.action, 'ARTWORK_APPROVAL_RECORDED'),
        inArray(auditEvents.entityId, events.map((event) => event.id))
      ));
    const exceptions = new Map<string, { reason: string }>();
    for (const row of recorded) {
      const exception = (row.afterState as { sharedEvidenceException?: { reason?: unknown } | null } | null)?.sharedEvidenceException;
      if (exception && typeof exception.reason === 'string' && exception.reason.length > 0) {
        exceptions.set(row.entityId, { reason: exception.reason });
      }
    }
    const ordered = [...events].sort((left, right) =>
      new Date(left.recordedAt).getTime() - new Date(right.recordedAt).getTime() || (left.id < right.id ? -1 : 1));
    for (const event of ordered) {
      const version = event.evidenceDocumentVersionId ? byVersion.get(event.evidenceDocumentVersionId) : undefined;
      const expected = APPROVAL_ORGANIZATION_ISSUER[event.organization as ApprovalOrganization];
      const issuerMatchesOrganization = version?.issuerEntity === expected;
      const sharedEvidenceException = exceptions.get(event.id) ?? null;
      const earlierSameContent = ordered.find((other) => {
        if (other === event) return false;
        if (other.organization === event.organization || other.decision !== 'APPROVE') return false;
        if (new Date(other.recordedAt).getTime() > new Date(event.recordedAt).getTime()) return false;
        if (new Date(other.recordedAt).getTime() === new Date(event.recordedAt).getTime() && other.id > event.id) return false;
        const otherVersion = other.evidenceDocumentVersionId ? byVersion.get(other.evidenceDocumentVersionId) : undefined;
        return otherVersion !== undefined && version !== undefined
          && (otherVersion.documentId === version.documentId || otherVersion.sha256 === version.sha256);
      });
      result.set(event.id, {
        issuerEntity: version?.issuerEntity ?? null,
        sha256: version?.sha256 ?? null,
        issuerMatchesOrganization,
        sharedEvidenceException,
        issuerBlocked: version !== undefined && !issuerMatchesOrganization && sharedEvidenceException === null,
        sameContentEventId: earlierSameContent?.id ?? null
      });
    }
    return result;
  }

  /**
   * M8-OPER3: the real-time dual-approval re-verification at the maker-PO
   * boundary (CEO final safety gate).
   *
   * The approval log is append-only and a REVOKE never rewrites the order
   * status, so an order that once reached MAKER_PO_READY keeps sitting there
   * after one organization withdrew its approval — the four maker-PO endpoints
   * were the doors that never re-read the gate (the generic transitions
   * endpoint already does, T-13). Every call here derives the gate fresh from
   * the database, records one append-only audit row naming the decision, its
   * reason and the gate snapshot, and returns the 422 payload when the boundary
   * must refuse.
   *
   * M8-HARDEN FIX A3: one closure remains a non-block, and one was added.
   * - (kept) a send or acceptance for paper whose send is already proven (a
   *   SEND_EVIDENCE_REGISTERED event with verificationStatus VERIFIED): what
   *   has left the company cannot be un-sent, so the re-check is recorded in
   *   the audit trail instead of enforced. Not-yet-shipped paper stays blocked.
   *   The G10 snapshot-void machinery itself is untouched — a drifted snapshot
   *   is still refused by its own check in the send path.
   * - (FIX A3) every other closed gate blocks, including the case that used to
   *   pass: the current artwork revision holds no valid approval from BOTH
   *   organizations because a newer revision superseded the old approvals (the
   *   T-11 change-review flow). Certifying or sending paper whose artwork no
   *   organization approved is exactly the leak the CEO closed: the acts now
   *   answer 422 DUAL_APPROVAL_NO_LONGER_VALID with the missing approvals, and
   *   recovery is both organizations approving the new revision.
   */
  type MakerPoRecheckStage =
    | 'maker_po:create'
    | 'maker_po:ceo_approve'
    | 'maker_po:send_evidence'
    | 'maker_po:accept_evidence';

  interface MakerPoRecheckInput {
    order: { id: string; projectId: string };
    /** The order status as the calling handler read it. */
    orderStatus: string;
    /** The maker purchase order the call acts on; null while creating one. */
    poId: string | null;
    stage: MakerPoRecheckStage;
    actorUserId: string;
    now: Date;
  }

  interface MakerPoRecheckRefusal {
    error: string;
    code: 'DUAL_APPROVAL_NO_LONGER_VALID';
    missingApprovals: Array<{ designKey: string; organization: ApprovalOrganization }>;
  }

  const DUAL_APPROVAL_NO_LONGER_VALID_MESSAGE =
    '二重承認が無効になっているため、この操作は実行できません。取り消された組織の承認を再取得してから実行してください';

  async function dualApprovalRecheck(
    input: MakerPoRecheckInput,
    executor: MakerPoReadWriteExecutor = db
  ): Promise<MakerPoRecheckRefusal | null> {
    const approvalContext = await loadApprovalContext(input.order.id, executor);
    const gate = deriveOrderApprovalGate(
      approvalContext.revisions,
      approvalContext.events,
      approvalContext.verifications
    );

    // The proven-send read: a send registered with a verified evidence document
    // is the fact that the paper already left the company (G9 VERIFIED).
    const provenSendRows = input.poId === null
      ? [] as Array<{ id: string }>
      : await executor.select({ id: makerPoEvents.id }).from(makerPoEvents).where(and(
        eq(makerPoEvents.makerPurchaseOrderId, input.poId),
        eq(makerPoEvents.eventType, 'SEND_EVIDENCE_REGISTERED'),
        eq(makerPoEvents.verificationStatus, 'VERIFIED')
      )).limit(1);
    const provenSendExists = provenSendRows.length > 0;
    const postSendStage = input.stage === 'maker_po:send_evidence'
      || input.stage === 'maker_po:accept_evidence';

    // A closure counts as a withdrawal when a required organization's latest
    // effective decision on the current revision is a REVOKE, or when its
    // latest APPROVE is not counted (identifier awaiting manual confirmation).
    // A revision that has no counted approvals at all is the superseded case:
    // the approvals that once opened this gate belong to an older revision and
    // were never re-recorded for the current one (FIX A3).
    const approvalWithdrawn = gate.designs.some((design) =>
      design.customer.revoked || design.seven.revoked
      || design.customer.pendingEvidenceIdentifier || design.seven.pendingEvidenceIdentifier
    );
    // FIX A3: the gate being closed is enough. Pre-send boundary acts need the
    // current revision to hold both approvals right now; only paper whose send
    // is already proven escapes, because that send already happened.
    const blocked = !gate.dualApproved
      && !(postSendStage && provenSendExists);
    const reason = gate.dualApproved
      ? 'gate_open'
      : postSendStage && provenSendExists
        ? 'gate_closed_after_proven_send_recorded_not_enforced'
        : approvalWithdrawn
          ? 'gate_closed_approval_withdrawn'
          : 'gate_closed_current_revision_missing_dual_approval';

    await recordAuditEvent(executor, {
      projectId: input.order.projectId,
      id: uuidv7(input.now),
      actorUserId: input.actorUserId,
      action: 'MAKER_PO_DUAL_APPROVAL_RECHECK',
      entityType: input.poId === null ? 'film_supply_order' : 'maker_purchase_order',
      entityId: input.poId ?? input.order.id,
      afterState: {
        result: blocked ? 'blocked' : 'passed',
        stage: input.stage,
        reason,
        provenSendExists,
        orderStatus: input.orderStatus,
        gate: {
          dualApproved: gate.dualApproved,
          requiredDesignKeys: gate.requiredDesignKeys,
          missingApprovals: gate.missingApprovals,
          designs: gate.designs.map((design) => ({
            designKey: design.designKey,
            revisionNo: design.currentRevisionNo,
            fileSha256: design.fileSha256,
            customer: {
              valid: design.customer.valid,
              revoked: design.customer.revoked,
              latestDecision: design.customer.latestDecision,
              pendingEvidenceIdentifier: design.customer.pendingEvidenceIdentifier
            },
            seven: {
              valid: design.seven.valid,
              revoked: design.seven.revoked,
              latestDecision: design.seven.latestDecision,
              pendingEvidenceIdentifier: design.seven.pendingEvidenceIdentifier
            }
          }))
        }
      },
      occurredAt: input.now,
      requestMetadata: {
        operation: input.stage,
        filmSupplyOrderId: input.order.id,
        ...(input.poId === null ? {} : { makerPurchaseOrderId: input.poId })
      }
    });

    return blocked
      ? {
        error: DUAL_APPROVAL_NO_LONGER_VALID_MESSAGE,
        code: 'DUAL_APPROVAL_NO_LONGER_VALID',
        missingApprovals: gate.missingApprovals
      }
      : null;
  }

  /**
   * M7 security fix S4: the seven purchase order precedence gate (T-04, T-05)
   * applied to the endpoints that advance work on an order rather than to the
   * paperwork intake alone. The date axis still reads official_registered_at
   * only (T-06); the authenticity axis requires the recorded checklist verdict.
   * Returns null when the gate is open, otherwise the 422 payload to answer
   * with.
   */
  async function sevenPoPrecedenceRefusal(
    order: {
    sevenPurchaseOrderId: string | null;
    },
    executor: MakerPoReadWriteExecutor = db
  ): Promise<{ code: string; message: string } | null> {
    if (!order.sevenPurchaseOrderId) {
      return { code: 'SEVEN_PO_REQUIRED', message: '検証済みのセブン発注書の紐付けが必要です' };
    }
    const [po] = await executor.select().from(sevenPurchaseOrders)
      .where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1);
    if (!po) return { code: 'SEVEN_PO_NOT_FOUND', message: 'セブン発注書が見つかりません' };
    const gate = evaluateSevenPoPrecedenceGate(po);
    if (!gate.ok) return { code: gate.code, message: gate.message };
    return null;
  }

  /**
   * P1 R23: the facts the automatic steps are decided from. The caller that
   * applies a plan reads them inside its transaction while holding the order
   * row lock, so nothing can change under the decision.
   */
  /**
   * P1 review M4 / re-review N1: the dual-approval gate as the order's own
   * steps may use it. After a change review only approvals recorded since the
   * order last entered CHANGE_REVIEW count (re-approval after a review), so the
   * automatic steps and the manual DUAL_APPROVED recovery decide alike. The
   * plain gate (current revisions, all approvals) is unchanged elsewhere.
   */
  async function loadReviewScopedApprovalGate(executor: MakerPoQueryExecutor, orderId: string) {
    const [lastReview] = await executor.select({ occurredAt: auditEvents.occurredAt }).from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'film_supply_order'),
        eq(auditEvents.entityId, orderId),
        eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
        sql`${auditEvents.afterState} ->> 'status' = 'CHANGE_REVIEW'`
      ))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(1);
    const approvalContext = await loadApprovalContext(orderId, executor);
    const since = lastReview ? new Date(lastReview.occurredAt).getTime() : null;
    const events = since === null
      ? approvalContext.events
      : approvalContext.events.filter((event) => new Date(event.recordedAt).getTime() >= since);
    return {
      gate: deriveOrderApprovalGate(approvalContext.revisions, events, approvalContext.verifications),
      reviewStartedAt: lastReview?.occurredAt ?? null
    };
  }

  async function loadAutoAdvanceFacts(
    executor: MakerPoReadWriteExecutor,
    order: { id: string; status: string; sevenPurchaseOrderId: string | null; paymentTerms: string | null },
    options: { lockSevenPo?: boolean } = {}
  ): Promise<AutoAdvanceFacts> {
    let sevenPoGateRefusal: { code: string; message: string } | null = null;
    let sevenPoGateOpen = false;
    if (String(order.status) === 'DRAFT') {
      // Security review L3: the PO row is share-locked (order row first, then
      // the PO) so a concurrent date overwrite or verification change cannot
      // slip between this gate decision and the automatic step.
      // Review L5: only inside the applying transaction (a preview reads plainly).
      if (order.sevenPurchaseOrderId && options.lockSevenPo !== false) {
        await (executor as unknown as AppDatabase).select({ id: sevenPurchaseOrders.id }).from(sevenPurchaseOrders)
          .where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1).for('share');
      }
      sevenPoGateRefusal = await sevenPoPrecedenceRefusal(order, executor);
      sevenPoGateOpen = sevenPoGateRefusal === null;
    }
    // Change review restarts the artwork cycle (security review M1, P1 review
    // M3/M4). Facts are read relative to the order's last entry into
    // CHANGE_REVIEW and to how it left it:
    // - proof steps: a restart into デザインデータ受領 waits for a proof
    //   registered since the review began (the revision that caused it
    //   included); a restart into 校正ゲラ準備完了 / 校了確認待ち is the
    //   decision to keep the current proof, so the current revisions count;
    // - approvals: only approvals recorded since the review began count for
    //   the automatic DUAL_APPROVED / MAKER_PO_READY steps (re-approval after
    //   a review). The dual-approval gate itself is unchanged elsewhere.
    const [lastReview] = await executor.select({ occurredAt: auditEvents.occurredAt }).from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'film_supply_order'),
        eq(auditEvents.entityId, order.id),
        eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
        sql`${auditEvents.afterState} ->> 'status' = 'CHANGE_REVIEW'`
      ))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(1);
    let keepCurrentProof = false;
    if (lastReview) {
      const [reviewExit] = await executor.select({ afterState: auditEvents.afterState }).from(auditEvents)
        .where(and(
          eq(auditEvents.entityType, 'film_supply_order'),
          eq(auditEvents.entityId, order.id),
          eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
          sql`${auditEvents.beforeState} ->> 'status' = 'CHANGE_REVIEW'`,
          sql`${auditEvents.occurredAt} >= ${lastReview.occurredAt}`
        ))
        .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))
        .limit(1);
      const exitStatus = (reviewExit?.afterState as { status?: unknown } | null)?.status;
      keepCurrentProof = exitStatus === 'PROOF_READY' || exitStatus === 'APPROVAL_PENDING';
    }
    const cycleStart = lastReview && !keepCurrentProof ? lastReview.occurredAt : null;
    const [revision] = await executor.select({ id: artworkRevisions.id }).from(artworkRevisions)
      .where(and(
        eq(artworkRevisions.filmSupplyOrderId, order.id),
        cycleStart ? sql`${artworkRevisions.createdAt} >= ${cycleStart}` : undefined
      )).limit(1);
    const hasArtworkRevision = revision !== undefined;
    const [anyRevision] = hasArtworkRevision ? [revision] : await executor.select({ id: artworkRevisions.id })
      .from(artworkRevisions).where(eq(artworkRevisions.filmSupplyOrderId, order.id)).limit(1);
    let dualApproved = false;
    if (anyRevision) {
      dualApproved = (await loadReviewScopedApprovalGate(executor, order.id)).gate.dualApproved;
    }
    return { sevenPoGateOpen, sevenPoGateRefusal, hasArtworkRevision, dualApproved, paymentTerms: order.paymentTerms };
  }

  /**
   * P1 R23: applies the automatic steps inside the caller's transaction. The
   * order row is (re)locked first; each step is one conditional update plus one
   * FILM_SUPPLY_ORDER_TRANSITIONED audit row, stamped 1 ms apart after `now` so
   * the audit order equals the step order. A lost conditional update rolls the
   * whole transaction back (AutoAdvanceConflict).
   */
  async function applyAutoAdvance(
    tx: MakerPoTxExecutor,
    input: {
      orderId: string;
      actorUserId: string;
      trigger: string;
      now: Date;
      /** Apply only when the locked order is in one of these states (a narrow trigger). */
      onlyFrom?: readonly FilmOrderStatus[];
    }
  ): Promise<AppliedAutoStep[]> {
    const [locked] = await tx.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, input.orderId)).limit(1).for('update');
    if (!locked || locked.deletedAt) return [];
    if (input.onlyFrom && !input.onlyFrom.includes(locked.status)) return [];
    const facts = await loadAutoAdvanceFacts(tx, locked);
    const plan = planAutoAdvance(locked.status, facts);
    const applied: AppliedAutoStep[] = [];
    let offset = 0;
    for (const step of plan.steps) {
      offset += 1;
      const occurredAt = new Date(input.now.getTime() + offset);
      const moved = await tx.update(filmSupplyOrders)
        .set({ status: step.to, updatedAt: occurredAt })
        .where(and(
          eq(filmSupplyOrders.id, locked.id),
          sql`${filmSupplyOrders.status}::text = ${step.from}::text`
        ))
        .returning({ id: filmSupplyOrders.id });
      if (moved.length === 0) throw new AutoAdvanceConflict();
      const auditEventId = uuidv7(occurredAt);
      await recordAuditEvent(tx, {
        projectId: locked.projectId,
        id: auditEventId,
        actorUserId: input.actorUserId,
        action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
        entityType: 'film_supply_order',
        entityId: locked.id,
        beforeState: { status: step.from },
        afterState: { status: step.to },
        occurredAt,
        requestMetadata: { operation: 'film_order:auto_advance', automatic: true, rule: step.rule, trigger: input.trigger }
      });
      applied.push({ ...step, auditEventId });
    }
    return applied;
  }

  /**
   * P1 P-4: whether the verifier is the person who uploaded the evidence (or
   * recorded the fact) being confirmed, and the rule that allows it. The
   * verifier and the time are always the session user and the server clock.
   */
  async function selfVerificationFacts(
    verifier: { id: string; role: UserRole },
    evidenceVersionIds: ReadonlyArray<string | null | undefined>,
    recorderUserIds: ReadonlyArray<string | null | undefined> = []
  ) {
    const ids = evidenceVersionIds.filter((id): id is string => typeof id === 'string' && isUuid(id));
    const uploaders = ids.length === 0 ? [] : await db.select({ createdByUserId: documentVersions.createdByUserId })
      .from(documentVersions).where(inArray(documentVersions.id, ids));
    const decision = evaluateSelfVerification({
      role: verifier.role,
      verifierUserId: verifier.id,
      originatorUserIds: [...recorderUserIds, ...uploaders.map((row) => row.createdByUserId)]
    });
    if (!decision.allowed) {
      return { refusal: { error: decision.message, code: decision.code } } as const;
    }
    return { facts: { selfVerification: decision.selfVerification, selfVerificationBasis: decision.basis } } as const;
  }

  /** P0 R01: reaching SEVEN_PO_VERIFIED with an undetermined term answers a warning (not a refusal). */
  function undeterminedPaymentTermsWarnings(steps: readonly AutoAdvanceStep[], paymentTerms: string | null) {
    return steps.some((step) => step.to === 'SEVEN_PO_VERIFIED') && normalizePaymentTerms(paymentTerms) === 'undetermined'
      ? [{
          code: 'PAYMENT_TERMS_UNDETERMINED',
          message: '支払条件が「未定」のままです。代表承認の前に「前払い」または「納品後払い」を選んでください'
        }]
      : [];
  }

  /** P1 R03 (server side): an optional expectedProjectId must name the target's project. */
  function projectContextRefusal(body: unknown, projectId: string): { error: string; code: string } | null {
    const expected = (body as { expectedProjectId?: unknown } | null)?.expectedProjectId;
    if (expected === undefined || expected === null || expected === '') return null;
    if (expected === projectId) return null;
    return {
      error: '別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください',
      code: 'PROJECT_CONTEXT_MISMATCH'
    };
  }

  /**
   * P2 R32: MPO-{JST year}-{sequence} is stored once per maker PO
   * (maker_po_display_numbers, migration 0028): assigned by the insert trigger
   * under the kanei:maker_po_display_number advisory lock, company-wide per JST
   * year, and backfilled with exactly the P1 rank (created_at, id), so the
   * numbers on screen do not change. A number never moves once assigned.
   */
  async function loadMakerPoDisplayNumbers(
    executor: MakerPoQueryExecutor,
    ids: readonly string[]
  ): Promise<Map<string, string>> {
    const out = new Map<string, string>();
    const wanted = [...new Set(ids.filter(isUuid))];
    if (wanted.length === 0) return out;
    const rows = await executor.select({
      id: makerPoDisplayNumbers.makerPurchaseOrderId,
      displayNumber: makerPoDisplayNumbers.displayNumber
    }).from(makerPoDisplayNumbers).where(inArray(makerPoDisplayNumbers.makerPurchaseOrderId, wanted));
    for (const row of rows) out.set(row.id, row.displayNumber);
    return out;
  }

  /**
   * P2 R33: an address of the maker master that a maker PO of this project may
   * use — active, of an active maker, and that maker is the project's maker.
   */
  async function loadUsableMakerRecipientAddress(
    executor: MakerPoQueryExecutor,
    projectId: string,
    addressId: string,
    shareLock = false
  ): Promise<{ id: string; email: string } | null> {
    const query = executor.select({ id: makerRecipientAddresses.id, email: makerRecipientAddresses.email })
      .from(makerRecipientAddresses)
      .innerJoin(projects, eq(projects.makerAccountId, makerRecipientAddresses.accountId))
      .innerJoin(accounts, eq(accounts.id, makerRecipientAddresses.accountId))
      .where(and(
        eq(makerRecipientAddresses.id, addressId),
        eq(makerRecipientAddresses.isActive, true),
        eq(projects.id, projectId),
        eq(accounts.role, 'maker'),
        eq(accounts.isActive, true),
        isNull(accounts.deletedAt)
      ))
      .limit(1);
    const [row] = shareLock ? await query.for('share', { of: makerRecipientAddresses }) : await query;
    return row ?? null;
  }

  app.post('/api/film-supply-orders/:orderId/artwork-revisions', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'artwork_revision:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注には版を追加できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    // Representative decision for seventh-recheck Medium-5: a live maker paper
    // freezes production scope. A new artwork revision cannot enter change
    // review while that paper is outstanding, because acceptance during review
    // would leave a READY order holding an accepted paper with no forward path.
    const [activeMakerPaper] = await db.select({ id: makerPurchaseOrders.id })
      .from(makerPurchaseOrders)
      .where(and(
        eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
        ne(makerPurchaseOrders.status, 'CANCELLED'),
        isNull(makerPurchaseOrders.deletedAt)
      ))
      .limit(1);
    if (activeMakerPaper) {
      return context.json({
        error: '有効なメーカー発注書がある間は新しい原稿版を登録できません。既存の発注書を取り消してから原稿を変更してください',
        code: 'MAKER_PO_ACTIVE_ARTWORK_REVISION_BLOCKED',
        makerPurchaseOrderId: activeMakerPaper.id
      }, 409);
    }

    // Artwork only exists downstream of a verified purchase order.
    const registrationGate = evaluateRevisionRegistrationGate(order.status);
    if (!registrationGate.ok) return context.json({ error: registrationGate.message, code: registrationGate.code }, 422);

    // M7 security fix S4: the revision file is always a proof, and proof intake
    // already applies the precedence gate; stating the gate here as well keeps
    // the invariant at the endpoint that advances the order, independent of how
    // the proof version came to exist.
    const precedenceRefusal = await sevenPoPrecedenceRefusal(order);
    if (precedenceRefusal) {
      return context.json({ error: precedenceRefusal.message, code: precedenceRefusal.code }, 422);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (typeof body?.designKey !== 'string' || body.designKey.trim().length === 0) {
      return context.json({ error: 'デザインキーが必要です', code: 'DESIGN_KEY_REQUIRED' }, 422);
    }
    const designKey = body.designKey.trim();
    if (typeof body?.fileDocumentVersionId !== 'string' || body.fileDocumentVersionId.length === 0) {
      return context.json({ error: '版ファイルの指定が必要です', code: 'FILE_DOCUMENT_VERSION_REQUIRED' }, 422);
    }
    if (!isUuid(body.fileDocumentVersionId)) {
      return context.json({ error: '版ファイルIDが不正です', code: 'FILE_DOCUMENT_VERSION_INVALID' }, 422);
    }
    if (body?.revisionNo !== undefined
      && (typeof body.revisionNo !== 'number' || !Number.isInteger(body.revisionNo) || body.revisionNo <= 0)) {
      return context.json({ error: '版番号は正の整数です', code: 'INVALID_REVISION_NUMBER' }, 422);
    }

    const [fileVersion] = await db.select({
      versionId: documentVersions.id,
      sha256: documentVersions.sha256,
      projectId: documents.projectId,
      documentType: documents.documentType,
      boundOrderId: documents.filmSupplyOrderId,
      boundDesignKey: documents.designKey
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, body.fileDocumentVersionId)).limit(1);
    if (!fileVersion || fileVersion.projectId !== order.projectId) {
      return context.json({ error: '版ファイルがこの案件に見つかりません', code: 'FILE_DOCUMENT_PROJECT_MISMATCH' }, 422);
    }
    if (fileVersion.documentType !== 'proof') {
      return context.json({ error: '版ファイルは proof 書類である必要があります', code: 'FILE_DOCUMENT_TYPE_INVALID' }, 422);
    }
    // P4 N13: a mismatch names the order and design the file is bound to.
    const boundFileOwner = async () => {
      const [bound] = fileVersion.boundOrderId
        ? await db.select({ id: filmSupplyOrders.id, code: filmSupplyOrders.code }).from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, fileVersion.boundOrderId)).limit(1)
        : [];
      return { orderId: bound?.id ?? null, orderCode: bound?.code ?? null, designKey: fileVersion.boundDesignKey ?? null };
    };
    if (fileVersion.boundOrderId !== null && fileVersion.boundOrderId !== orderId) {
      return context.json({ error: '版ファイルは別の発注に紐付いています', code: 'FILE_DOCUMENT_ORDER_MISMATCH', existing: await boundFileOwner() }, 422);
    }
    if (fileVersion.boundDesignKey !== null && fileVersion.boundDesignKey !== designKey) {
      return context.json({ error: '版ファイルは別のデザインに紐付いています', code: 'FILE_DOCUMENT_DESIGN_MISMATCH', existing: await boundFileOwner() }, 422);
    }

    const [maxRow] = await db.select({ maxRevision: sql<number>`coalesce(max(${artworkRevisions.revisionNo}), 0)` })
      .from(artworkRevisions)
      .where(and(eq(artworkRevisions.filmSupplyOrderId, orderId), eq(artworkRevisions.designKey, designKey)));
    const revisionNo = body?.revisionNo ?? (maxRow?.maxRevision ?? 0) + 1;
    const [revisionClash] = await db.select({ id: artworkRevisions.id }).from(artworkRevisions)
      .where(and(
        eq(artworkRevisions.filmSupplyOrderId, orderId),
        eq(artworkRevisions.designKey, designKey),
        eq(artworkRevisions.revisionNo, revisionNo)
      )).limit(1);
    if (revisionClash) return context.json({ error: '版番号が重複しています', code: 'REVISION_NUMBER_EXISTS' }, 422);

    // A design that already went through approval loses its approvals when a
    // new revision lands: the gate re-opens and the order enters change review
    // (T-11). Approvals stay readable as audit history.
    const approvalContext = await loadApprovalContext(orderId);
    const invalidatedApprovals = hasApprovalHistoryForDesign(approvalContext.revisions, approvalContext.events, designKey);
    // P1 review M3: a change review that began after this design's last
    // approval already covers the change. A new proof inside that cycle (for
    // example after a restart into デザインデータ受領) neither re-enters the
    // review nor asks for the change facts a second time once a revision of
    // this cycle has recorded them.
    const [lastReviewEntry] = await db.select({ occurredAt: auditEvents.occurredAt }).from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'film_supply_order'),
        eq(auditEvents.entityId, orderId),
        eq(auditEvents.action, 'FILM_SUPPLY_ORDER_TRANSITIONED'),
        sql`${auditEvents.afterState} ->> 'status' = 'CHANGE_REVIEW'`
      ))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(1);
    const designRevisionIds = new Set(approvalContext.revisions
      .filter((candidate) => candidate.designKey === designKey).map((candidate) => candidate.id));
    const latestDesignApprovalAt = approvalContext.events
      .filter((event) => designRevisionIds.has(event.artworkRevisionId))
      .reduce<number | null>((latest, event) => {
        const at = new Date(event.recordedAt).getTime();
        return latest === null || at > latest ? at : latest;
      }, null);
    const reviewCycleCoversApprovals = lastReviewEntry !== undefined && latestDesignApprovalAt !== null
      && new Date(lastReviewEntry.occurredAt).getTime() >= latestDesignApprovalAt;
    const [factsInCycle] = reviewCycleCoversApprovals
      ? await db.select({ id: artworkRevisions.id }).from(artworkRevisions)
        .where(and(
          eq(artworkRevisions.filmSupplyOrderId, orderId),
          eq(artworkRevisions.designKey, designKey),
          isNotNull(artworkRevisions.changeReason),
          sql`${artworkRevisions.createdAt} >= ${lastReviewEntry!.occurredAt}`
        )).limit(1)
      : [];
    // Re-review N2: the covered-cycle shortcut is for normal orders before
    // printing only; a printed (or later) order always enters the review.
    const statusIndex = FILM_SUPPLY_ORDER_STATES.indexOf(order.status as typeof FILM_SUPPLY_ORDER_STATES[number]);
    const beforePrinting = statusIndex >= 0 && statusIndex < FILM_SUPPLY_ORDER_STATES.indexOf('FILM_IN_PRODUCTION');
    const entersChangeReview = invalidatedApprovals
      && !(reviewCycleCoversApprovals && beforePrinting)
      && order.status !== 'CHANGE_REVIEW'
      && !isExceptionFilmSupplyOrderState(order.status)
      && !isTerminalFilmSupplyOrderState(order.status);
    // Q-A4 facts are required for every superseding revision, including one
    // recorded while ON_HOLD or an existing review. Entering CHANGE_REVIEW is
    // only the state-machine decision and may happen after the hold is released.
    // The facts may be skipped only for a normal order before printing; any
    // printed, held or reviewed order keeps the full rule (incl. the
    // representative's printed-change approval).
    const requiresChangeFacts = invalidatedApprovals && !(factsInCycle !== undefined && beforePrinting);
    const statusAfter = entersChangeReview ? 'CHANGE_REVIEW' as const : order.status;

    let changeRequestFields: {
      changeRequestedOrganization: ApprovalOrganization;
      changeReason: string;
      changeEvidenceDocumentVersionId: string;
      impactSchedule: string;
      impactQuantity: string;
      impactAmount: string;
      actualCost: string;
      printedChangeApprovedByUserId?: string;
      printedChangeApprovedAt?: Date;
    } | null = null;
    if (requiresChangeFacts) {
      const request = body?.changeRequest;
      const organization = request?.requestedOrganization;
      if (organization !== 'customer' && organization !== 'seven') {
        return context.json({
          error: '変更依頼組織は customer または seven です',
          code: 'CHANGE_REQUEST_ORGANIZATION_REQUIRED'
        }, 422);
      }
      const reason = typeof request?.reason === 'string' ? request.reason.trim() : '';
      if (reason.length === 0) {
        return context.json({
          error: '変更理由は必須です',
          code: 'CHANGE_REQUEST_REASON_REQUIRED'
        }, 422);
      }
      const evidenceId = request?.evidenceDocumentVersionId;
      if (typeof evidenceId !== 'string' || !isUuid(evidenceId)) {
        return context.json({
          error: '変更依頼の証憑文書が必要です',
          code: 'CHANGE_REQUEST_EVIDENCE_REQUIRED'
        }, 422);
      }
      const [changeEvidence] = await db.select({
        versionId: documentVersions.id,
        projectId: documents.projectId,
        documentType: documents.documentType,
        boundOrderId: documents.filmSupplyOrderId,
        boundDesignKey: documents.designKey
      }).from(documentVersions)
        .innerJoin(documents, eq(documents.id, documentVersions.documentId))
        .where(eq(documentVersions.id, evidenceId)).limit(1);
      if (!changeEvidence || changeEvidence.projectId !== order.projectId) {
        return context.json({
          error: '変更依頼の証憑文書がこの案件に見つかりません',
          code: 'CHANGE_REQUEST_EVIDENCE_PROJECT_MISMATCH'
        }, 422);
      }
      if (changeEvidence.documentType !== 'approval_evidence'
        || changeEvidence.boundOrderId !== orderId
        || (changeEvidence.boundDesignKey !== null && changeEvidence.boundDesignKey !== designKey)) {
        return context.json({
          error: '変更依頼証憑はこの発注・デザインの承認証跡である必要があります',
          code: 'CHANGE_REQUEST_EVIDENCE_BINDING_INVALID'
        }, 422);
      }
      const schedule = typeof request?.impactSchedule === 'string' ? request.impactSchedule.trim() : '';
      if (schedule.length === 0) {
        return context.json({
          error: '納期への影響は必須です（ない場合は「なし」と明記してください）',
          code: 'CHANGE_REQUEST_IMPACT_SCHEDULE_REQUIRED'
        }, 422);
      }
      const quantities = ['impactQuantity', 'impactAmount', 'actualCost'] as const;
      const numericValues: Record<typeof quantities[number], number> = { impactQuantity: 0, impactAmount: 0, actualCost: 0 };
      for (const key of quantities) {
        const value = request?.[key];
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          return context.json({
            error: `${key} は数値で必須です（ゼロも明示してください）`,
            code: 'CHANGE_REQUEST_NUMERIC_FIELD_REQUIRED'
          }, 422);
        }
        // p7/decide (owner decision 2026-11-29): the impact amount is 0 or more,
        // like the other two. Stored negative rows from before stay readable.
        if (value < 0) {
          return context.json({
            error: `${key} は0以上です`,
            code: 'CHANGE_REQUEST_NUMERIC_FIELD_INVALID'
          }, 422);
        }
        const places = decimalPlaces(value);
        // p7-decide-accept2 Low-3: the impact quantity's maximum is the one shared quantity limit.
        const maximum = key === 'impactQuantity' ? QUANTITY_MAX : 999_999_999_999.99;
        const allowedScale = key === 'impactQuantity' ? 3 : 2;
        if (Math.abs(value) > maximum) {
          return context.json({
            error: `${key} が数値範囲を超えています`,
            code: 'CHANGE_REQUEST_NUMERIC_FIELD_TOO_LARGE'
          }, 422);
        }
        if (places > allowedScale) {
          return context.json({
            error: `${key} の小数点以下は${allowedScale}桁までです`,
            code: 'CHANGE_REQUEST_DECIMAL_SCALE_INVALID'
          }, 422);
        }
        numericValues[key] = value;
      }
      const lotMarking = typeof body?.lotMarking === 'string' ? body.lotMarking.trim() : '';
      if (lotMarking.length === 0) {
        return context.json({
          error: 'ロット変更では新しいロット表示が必要です',
          code: 'CHANGE_REQUEST_LOT_MARKING_REQUIRED'
        }, 422);
      }

      // A hold/review's print-start authority comes from its audited origin,
      // not from the exception state itself.
      const holdOrigin = order.status === 'ON_HOLD'
        ? await loadExceptionOrigin(db, orderId, 'ON_HOLD')
        : order.status === 'CANCELLATION_REVIEW'
          ? await loadExceptionOrigin(db, orderId, 'CANCELLATION_REVIEW')
          : undefined;
      const effectiveStatus = holdOrigin ?? order.status;
      const printedStartIndex = FILM_SUPPLY_ORDER_STATES.indexOf('FILM_IN_PRODUCTION');
      const currentIndex = FILM_SUPPLY_ORDER_STATES.indexOf(effectiveStatus as typeof FILM_SUPPLY_ORDER_STATES[number]);
      const printingStarted = currentIndex >= printedStartIndex;
      if (printingStarted && user.role !== 'admin') {
        return context.json({
          error: '印刷開始後の変更は代表者の承認が必要です',
          code: 'PRINTED_CHANGE_ADMIN_APPROVAL_REQUIRED'
        }, 403);
      }

      changeRequestFields = {
        changeRequestedOrganization: organization,
        changeReason: reason,
        changeEvidenceDocumentVersionId: changeEvidence.versionId,
        impactSchedule: schedule,
        impactQuantity: numericValues.impactQuantity.toFixed(3),
        impactAmount: numericValues.impactAmount.toFixed(2),
        actualCost: numericValues.actualCost.toFixed(2),
        ...(printingStarted ? {
          printedChangeApprovedByUserId: user.id,
          printedChangeApprovedAt: new Date()
        } : {})
      };
    }

    const now = new Date();
    const revisionId = uuidv7(now);
    let autoAdvanced: AppliedAutoStep[] = [];
    const revision = {
      id: revisionId,
      filmSupplyOrderId: orderId,
      designKey,
      revisionNo,
      fileDocumentVersionId: fileVersion.versionId,
      lotMarking: optionalText(body?.lotMarking),
      note: optionalText(body?.note),
      ...(changeRequestFields ?? {}),
      createdByUserId: user.id,
      createdAt: now
    };

    try {
      await db.transaction(async (tx) => {
      // Re-read under lock: a concurrent cancellation/review transition must
      // win over the stale preflight status used above.
      const [lockedOrder] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
      if (!lockedOrder || lockedOrder.deletedAt || lockedOrder.status !== order.status) {
        throw new MakerPoStateConflict();
      }
      if (String(lockedOrder.status) === 'CANCELLED') {
        throw new MakerPoStateConflict();
      }
      const [racingActivePaper] = await tx.select({ id: makerPurchaseOrders.id })
        .from(makerPurchaseOrders)
        .where(and(
          eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
          ne(makerPurchaseOrders.status, 'CANCELLED'),
          isNull(makerPurchaseOrders.deletedAt)
        ))
        .limit(1)
        .for('update');
      if (racingActivePaper) throw new MakerPoStateConflict();
      await tx.insert(artworkRevisions).values(revision);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'ARTWORK_REVISION_REGISTERED',
        entityType: 'artwork_revision',
        entityId: revisionId,
        afterState: { ...revision, invalidatedApprovals },
        occurredAt: now,
        requestMetadata: { operation: 'artwork_revision:create', filmSupplyOrderId: orderId, designKey }
      });
      if (entersChangeReview) {
        await tx.update(filmSupplyOrders).set({ status: statusAfter, updatedAt: now }).where(eq(filmSupplyOrders.id, orderId));
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
          entityType: 'film_supply_order',
          entityId: orderId,
          beforeState: { status: order.status },
          afterState: { status: statusAfter },
          occurredAt: now,
          requestMetadata: { operation: 'artwork_revision:create', reason: 'new_revision_invalidates_approvals', designKey }
        });
      } else {
        // P1 R23 (P-9): registering the proof is what 校正ゲラ準備完了 and
        // 校了確認待ち mean, so the order takes both steps by itself.
        autoAdvanced = await applyAutoAdvance(tx, { orderId, actorUserId: user.id, trigger: 'artwork_revision:create', now });
      }
      });
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict || error instanceof AutoAdvanceConflict) {

        return context.json({ error: '発注状態がすでに変わっています', code: 'FILM_ORDER_STATE_CHANGED' }, 409);
      }
      throw error;
    }

    const revisionStatus = autoAdvanced.length > 0 ? autoAdvanced[autoAdvanced.length - 1]!.to : statusAfter;
    return context.json({ ...revision, status: revisionStatus, invalidatedApprovals, autoAdvanced }, 201);
  });

  app.post('/api/artwork-revisions/:revisionId/approvals', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const revisionId = context.req.param('revisionId');
    if (!isUuid(revisionId)) {
      return context.json({
        error: '経路パラメータ（revisionId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [revision] = await db.select({
      id: artworkRevisions.id,
      filmSupplyOrderId: artworkRevisions.filmSupplyOrderId,
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo,
      fileSha256: documentVersions.sha256
    }).from(artworkRevisions)
      .innerJoin(documentVersions, eq(documentVersions.id, artworkRevisions.fileDocumentVersionId))
      .where(eq(artworkRevisions.id, revisionId)).limit(1);
    if (!revision) return context.json({ error: '版が見つかりません', code: 'ARTWORK_REVISION_NOT_FOUND' }, 404);

    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, revision.filmSupplyOrderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'artwork_approval:record', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const organizationCheck = validateApprovalOrganization(body?.organization);
    if (!organizationCheck.ok) return context.json({ error: organizationCheck.message, code: organizationCheck.code }, 422);
    const decisionCheck = validateApprovalDecision(body?.decision);
    if (!decisionCheck.ok) return context.json({ error: decisionCheck.message, code: decisionCheck.code }, 422);
    const sourceCheck = validateApprovalEvidenceSource(body?.evidenceSource);
    if (!sourceCheck.ok) return context.json({ error: sourceCheck.message, code: sourceCheck.code }, 422);
    if (typeof body?.evidenceDocumentVersionId !== 'string' || body.evidenceDocumentVersionId.length === 0) {
      return context.json({ error: '承認証跡の書類バージョンが必要です', code: 'EVIDENCE_DOCUMENT_VERSION_REQUIRED' }, 422);
    }
    if (!isUuid(body.evidenceDocumentVersionId)) {
      return context.json({ error: '承認証跡の書類バージョンIDが不正です', code: 'EVIDENCE_DOCUMENT_VERSION_INVALID' }, 422);
    }

    const eventTime = parseRequiredDate(body?.eventTime);
    if (!eventTime.ok) {
      return context.json({ error: '承認日時（外部イベント時刻）が必要です', code: 'EVENT_TIME_REQUIRED' }, 422);
    }
    const organization: ApprovalOrganization = organizationCheck.value;

    const [evidence] = await db.select({
      versionId: documentVersions.id,
      projectId: documents.projectId,
      documentType: documents.documentType,
      filmSupplyOrderId: documents.filmSupplyOrderId,
      designKey: documents.designKey,
      storagePath: documentVersions.storagePath,
      declaredMimeType: documentVersions.declaredMimeType,
      originalFilename: documentVersions.originalFilename,
      documentId: documents.id,
      issuerEntity: documents.issuerEntity,
      sha256: documentVersions.sha256
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, body.evidenceDocumentVersionId)).limit(1);
    if (!evidence) {
      return context.json({ error: '承認証跡の書類バージョンが見つかりません', code: 'EVIDENCE_DOCUMENT_VERSION_NOT_FOUND' }, 422);
    }

    // Evidence must belong to exactly this order, this design and this company
    // (T-35): an approval can never rest on another order's paperwork.
    const binding = evaluateApprovalEvidenceBinding({
      evidenceDocument: {
        projectId: evidence.projectId,
        documentType: evidence.documentType,
        filmSupplyOrderId: evidence.filmSupplyOrderId,
        designKey: evidence.designKey
      },
      order: { id: order.id, projectId: order.projectId },
      revision: { designKey: revision.designKey }
    });
    if (!binding.ok) return context.json({ error: binding.message, code: binding.code }, 422);

    // P0 R02 (policy P-1): the evidence issuer must be the approving
    // organization, and one evidence document is not cited for both
    // organizations — unless the recorder explicitly declares a shared
    // evidence with a reason, which then always waits for the representative.
    const sharedEvidenceDeclared = body?.sharedEvidence === true;
    let sharedEvidenceReason: string | null = null;
    if (sharedEvidenceDeclared) {
      const reasonCheck = normalizeRequiredReason(body?.sharedEvidenceReason);
      if (!reasonCheck.ok) {
        return context.json({
          error: reasonCheck.tooLong
            ? `共有証跡の理由は${REASON_MAX_LENGTH}文字以下で入力してください`
            : '両組織で同じ承認証跡を使う理由が必要です',
          code: reasonCheck.tooLong ? 'SHARED_EVIDENCE_REASON_TOO_LONG' : 'SHARED_EVIDENCE_REASON_REQUIRED'
        }, 422);
      }
      sharedEvidenceReason = reasonCheck.text;
    } else if (body?.sharedEvidence !== undefined && body?.sharedEvidence !== null && body?.sharedEvidence !== false) {
      return context.json({
        error: '共有証跡の指定が不正です',
        code: 'SHARED_EVIDENCE_FLAG_INVALID'
      }, 422);
    }
    // P0 review H1: "the same evidence" is decided on content, not on the
    // logical document — re-uploading the same bytes under the other issuer, or
    // a case / whitespace / filename variant of the same text, is the same mail.
    const otherOrganizationCitation = await crossOrganizationEvidenceCitation({
      orderId: order.id,
      organization,
      evidence: {
        documentId: evidence.documentId,
        sha256: evidence.sha256,
        declaredMimeType: evidence.declaredMimeType,
        storagePath: evidence.storagePath
      }
    });
    const issuerCheck = evaluateApprovalEvidenceIssuer({
      organization,
      issuerEntity: evidence.issuerEntity,
      citedByOtherOrganization: otherOrganizationCitation !== null,
      sharedEvidenceDeclared,
      decision: decisionCheck.value
    });
    if (!issuerCheck.ok) {
      return context.json({
        error: issuerCheck.message,
        code: issuerCheck.code,
        organization,
        evidenceIssuerEntity: evidence.issuerEntity,
        expectedIssuerEntity: APPROVAL_ORGANIZATION_ISSUER[organization],
        ...(otherOrganizationCitation ? { sameEvidenceMatchedOn: otherOrganizationCitation.matchedOn } : {})
      }, 422);
    }
    const sharedEvidenceException = sharedEvidenceReason !== null ? { reason: sharedEvidenceReason } : null;

    // M7-SEC3 FIX 1: the identifier must be derivable from the evidence it
    // cites. M8-OPERATOR FIX 4 makes the rule content-type aware: text-like
    // evidence (text/plain, text/csv) is still a literal, case sensitive
    // substring match against the stored bytes — an invented identifier is
    // refused — while binary evidence (PDF, images) is never auto-verified: its
    // event is recorded with pending_manual_verification and stays out of the
    // dual-approval gate until a human confirms the identifier. Nothing here
    // approves anything on its own.
    let evidenceBytes: Buffer;
    try {
      evidenceBytes = await readFile(evidence.storagePath);
    } catch {
      // The bytes behind the cited version are gone, so nothing about them is
      // derivable — the identifier has no evidence to be checked against.
      return context.json({
        error: '承認証跡ファイルが読み取れないため、識別子を検証できません',
        code: 'EVIDENCE_DOCUMENT_UNREADABLE'
      }, 422);
    }
    // G6: a stored mail's identifier comes from its own Message-ID header. The
    // client's auto-fill is convenient, but the server re-extracts and replaces
    // it, so a typo or a quoted parent ID can never enter the event. Non-EML
    // evidence keeps the existing minimum-8 identifier rule.
    let evidenceIdentifier = typeof body?.evidenceIdentifier === 'string'
      ? body.evidenceIdentifier.trim()
      : '';
    const storedMessageId = extractStoredEmlMessageId(evidenceBytes);
    if (storedMessageId !== null) {
      evidenceIdentifier = storedMessageId;
    } else if (evidenceIdentifier.length === 0) {
      return context.json({
        error: '承認証跡識別子（evidenceIdentifier）が必要です。例：メッセージIDや署名ブロックのハッシュ',
        code: 'EVIDENCE_IDENTIFIER_REQUIRED'
      }, 422);
    } else if (evidenceIdentifier.length < 8) {
      return context.json({
        error: '承認証跡識別子（evidenceIdentifier）は8文字以上で指定してください',
        code: 'EVIDENCE_IDENTIFIER_TOO_SHORT'
      }, 422);
    }
    const identifierCheck = evaluateApprovalEvidenceIdentifierForBytes({
      identifier: evidenceIdentifier,
      bytes: evidenceBytes,
      contentType: evidence.declaredMimeType
    });
    if (!identifierCheck.ok) {
      return context.json({ error: identifierCheck.message, code: identifierCheck.code }, 422);
    }
    // P4 N4: the mail's own From domain against the issuing organization's
    // registered contact address. Never a refusal; since N4(b) (2026-11-23) a
    // compared, differing domain holds the approval for the manual check below.
    const [issuingAccount] = await db.select({ contactEmail: accounts.contactEmail }).from(accounts)
      .innerJoin(projects, eq(
        accounts.id,
        organization === 'customer' ? projects.endCustomerAccountId : projects.sevenAccountId
      ))
      .where(eq(projects.id, order.projectId)).limit(1);
    const senderDomainCheck = evaluateEvidenceSenderDomain({
      bytes: evidenceBytes,
      registeredContactEmail: issuingAccount?.contactEmail ?? null,
      // Round 2 (H-1): a declared mail stays a mail even when its headers are broken.
      declaredMimeType: evidence.declaredMimeType,
      filename: evidence.originalFilename
    });
    // Mismatch → EVIDENCE_SENDER_DOMAIN_MISMATCH; no / several / unreadable
    // From → EVIDENCE_SENDER_UNVERIFIABLE (review L-1). Shown as warnings.
    const senderWarning = evidenceSenderDomainWarning(senderDomainCheck);
    const approvalWarnings = senderWarning ? [senderWarning] : [];
    // A revocation never contributes to an approval, so its status reads
    // not_applicable regardless of the evidence kind — the identifier itself is
    // still checked above and an invented one is refused.
    // P0 R02: a declared shared evidence never completes an approval by itself;
    // the representative's manual verification is required even for an EML.
    // N4(b) (2026-11-23): neither does a mail from a domain other than the
    // organization's registered one — it is recorded (never refused) and waits
    // for the representative's check exactly like a PDF.
    const senderHold = decisionCheck.value === 'APPROVE' && senderDomainRequiresManualVerification(senderDomainCheck);
    const evidenceIdentifierStatus: EvidenceIdentifierStatus =
      decisionCheck.value !== 'APPROVE'
        ? 'not_applicable'
        : issuerCheck.requiresManualVerification || senderHold ? 'pending_manual_verification' : identifierCheck.status;
    const countsTowardDualApproval =
      decisionCheck.value === 'APPROVE' && evidenceIdentifierStatus !== 'pending_manual_verification';

    const approvalContext = await loadApprovalContext(order.id);
    const revisionEvents = approvalContext.events.filter((event) => event.artworkRevisionId === revision.id);

    // M7 security fix S2 (duplicate-message registration): the same
    // organization may not register the same evidence version twice. Recording
    // it again only counts as a correction when the event it replaces is named
    // explicitly (supersedesEventId), so a double submission can never look like
    // a second, independent approval.
    const sameEvidence = revisionEvents.find((event) =>
      event.organization === organization
      && event.evidenceDocumentVersionId === evidence.versionId
    );
    const explicitSupersedeRequested = typeof body?.supersedesEventId === 'string';
    if (sameEvidence && !explicitSupersedeRequested) {
      return context.json({
        error: '同じ組織で同じ承認証跡バージョンは二重に登録できません。置き換える場合は supersedesEventId を指定してください',
        code: 'EVIDENCE_DUPLICATE_REGISTRATION'
      }, 422);
    }

    // M7 security fix S2 (cross-organization identifier reuse): two
    // organizations citing one file stay distinguishable only while each keeps
    // its own identifier. The same identifier from the other organization means
    // the same approval message is being registered twice.
    const identifierReuse = revisionEvents.find((event) =>
      event.organization !== organization
      && event.evidenceIdentifier === evidenceIdentifier
    );
    if (identifierReuse) {
      return context.json({
        error: 'この承認証跡識別子（evidenceIdentifier）は別の組織が同じ版で既に登録しています。組織ごとに固有の識別子を指定してください',
        code: 'EVIDENCE_IDENTIFIER_REUSED_ACROSS_ORGANIZATIONS'
      }, 422);
    }

    let supersedesEventId: string | null = null;
    if (explicitSupersedeRequested) {
      const target = approvalContext.events.find((event) =>
        event.id === body.supersedesEventId
        && event.artworkRevisionId === revision.id
        && event.organization === organization
      );
      if (!target) {
        return context.json({ error: '置き換え対象の承認イベントがこの版に見つかりません', code: 'SUPERSEDED_EVENT_MISMATCH' }, 422);
      }
      supersedesEventId = target.id;
    } else {
      // Default linkage: a new event supersedes the organization's latest event
      // on this revision, if one exists.
      const revisionGate = deriveOrderApprovalGate(
        approvalContext.revisions,
        approvalContext.events,
        approvalContext.verifications
      ).designs.find((design) => design.currentRevisionId === revision.id);
      supersedesEventId = revisionGate?.[organization].latestEventId ?? null;
    }

    const now = new Date();
    const eventId = uuidv7(now);
    const approvalEvent = {
      id: eventId,
      artworkRevisionId: revision.id,
      organization,
      decision: decisionCheck.value,
      // The approver is recorded verbatim as free text. Nothing here derives the
      // approver's organization or authority from a name or an issuerEntity:
      // the organization is what the recorder declares, the authority is the
      // evidence the event cites (version + per-organization identifier).
      externalApproverName: optionalText(body?.approverName) ?? optionalText(body?.externalApproverName),
      externalApproverOrg: optionalText(body?.externalApproverOrg),
      recordedByUserId: user.id,
      evidenceDocumentVersionId: evidence.versionId,
      evidenceIdentifier,
      evidenceIdentifierStatus,
      evidenceSource: sourceCheck.value,
      approvedFileSha256: revision.fileSha256,
      eventTime: eventTime.date,
      recordedAt: now,
      supersedesEventId
    };
    let autoAdvanced: AppliedAutoStep[] = [];
    try {
    let recordedOrderStatus: FilmOrderStatus = order.status;
    let gateAfter = deriveOrderApprovalGate(approvalContext.revisions, approvalContext.events, approvalContext.verifications);
    await db.transaction(async (tx) => {
      // The order lock closes the side-channel race: an admin hold/CR/CANCELLED
      // transition and this approval serialize before either writes. A frozen
      // order may still receive an append-only approval fact, but it never
      // advances; a newly cancelled order rolls this approval back.
      const [lockedOrder] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, order.id)).limit(1).for('update');
      if (!lockedOrder || lockedOrder.deletedAt) throw new MakerPoStateConflict();
      if (String(lockedOrder.status) === 'CANCELLED') throw new MakerPoStateConflict();
      const lockedStatus: FilmOrderStatus = lockedOrder.status;
      // Medium-C: the promotion is judged only from the append-only log and the
      // order state read after this transaction owns the row lock. A REVOKE or
      // other transition that committed while this request waited cannot be
      // promoted over.
      const lockedApprovalContext = await loadApprovalContext(order.id, tx);
      gateAfter = deriveOrderApprovalGate(
        lockedApprovalContext.revisions,
        [...lockedApprovalContext.events, approvalEvent],
        lockedApprovalContext.verifications
      );
      await tx.insert(artworkApprovalEvents).values(approvalEvent);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: decisionCheck.value === 'APPROVE' ? 'ARTWORK_APPROVAL_RECORDED' : 'ARTWORK_APPROVAL_REVOKED',
        entityType: 'artwork_approval_event',
        entityId: eventId,
        afterState: {
          ...approvalEvent,
          designKey: revision.designKey,
          revisionNo: revision.revisionNo,
          evidenceIssuerEntity: evidence.issuerEntity,
          issuerMatchesOrganization: issuerCheck.issuerMatchesOrganization,
          sharedEvidenceException,
          senderDomainCheck
        },
        occurredAt: now,
        requestMetadata: { operation: 'artwork_approval:record', filmSupplyOrderId: order.id }
      });
      // P1 review M1/M2: the approval never writes an order state itself. The
      // automatic steps take the order forward one audited normal step at a
      // time (PROOF_READY → APPROVAL_PENDING → DUAL_APPROVED → MAKER_PO_READY),
      // so no state is skipped, and a re-approval after a revoke can never
      // leave the order sitting at DUAL_APPROVED. デザインデータ受領 stays a
      // human record: an approval recorded before it waits there.
      recordedOrderStatus = lockedStatus;
      if (!isFrozenFilmOrderStatus(lockedStatus)) {
        autoAdvanced = await applyAutoAdvance(tx, { orderId: order.id, actorUserId: user.id, trigger: 'artwork_approval:record', now });
        if (autoAdvanced.length > 0) recordedOrderStatus = autoAdvanced[autoAdvanced.length - 1]!.to;
      }
    });

    return context.json({
      approvalEvent,
      // M8-OPERATOR FIX 4: the answer says plainly whether this event counts.
      // A pending_manual_verification APPROVE is recorded but never completes
      // the dual approval — the order stays where it was.
      evidenceIdentifierStatus,
      countsTowardDualApproval,
      evidenceIssuerEntity: evidence.issuerEntity,
      issuerMatchesOrganization: issuerCheck.issuerMatchesOrganization,
      sharedEvidenceException,
      // P4 N4: the From-domain comparison and, on a mismatch, a warning.
      senderDomainCheck,
      warnings: approvalWarnings,
      // N4(b): why this approval waits for the representative's check (null: it does not for this reason).
      manualCheckReason: senderHold ? senderManualCheckReason(senderDomainCheck) : null,
      orderStatus: recordedOrderStatus,
      dualApproved: gateAfter.dualApproved,
      missingApprovals: gateAfter.missingApprovals,
      autoAdvanced
    }, 201);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'FILM_ORDER_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict || error instanceof AutoAdvanceConflict) {
        return context.json({ error: '発注状態がすでに変わっています', code: 'FILM_ORDER_STATE_CHANGED' }, 409);
      }
      throw error;
    }
  });

  /**
   * G6: the browser's approval form asks for the stored EML's own Message-ID.
   * The response deliberately contains only that header value; paths, storage
   * metadata and bytes never leave the server.
   */
  app.get('/api/document-versions/:versionId/evidence-message-id', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const versionId = context.req.param('versionId');
    if (!isUuid(versionId)) {
      return context.json({
        error: '経路パラメータ（versionId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [evidence] = await db.select({
      projectId: documents.projectId,
      documentId: documents.id,
      documentType: documents.documentType,
      versionNumber: documentVersions.versionNumber,
      byteSize: documentVersions.byteSize,
      storagePath: documentVersions.storagePath
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, versionId)).limit(1);
    if (!evidence) return context.json({ error: '書類バージョンが見つかりません', code: 'DOCUMENT_VERSION_NOT_FOUND' }, 404);
    // canPerform preserves admin's global recovery access while foreign
    // staff/viewer still cannot learn whether the version exists (403).
    const readDecision = canPerform(toActor(user), 'document:read', 'F1', evidence.projectId);
    if (!readDecision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (evidence.documentType !== 'approval_evidence') {
      return context.json({
        error: 'Message-IDの自動抽出は承認証跡（approval_evidence）だけが対象です',
        code: 'EVIDENCE_DOCUMENT_TYPE_INVALID'
      }, 422);
    }
    const [currentVersion] = await db.select({ id: documentVersions.id })
      .from(documentVersions)
      .where(eq(documentVersions.documentId, evidence.documentId))
      .orderBy(desc(documentVersions.versionNumber)).limit(1);
    if (!currentVersion || currentVersion.id !== versionId) {
      return context.json({
        error: '最新版の承認証跡だけがMessage-ID自動抽出の対象です',
        code: 'EVIDENCE_VERSION_NOT_CURRENT'
      }, 422);
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(evidence.storagePath);
    } catch {
      return context.json({ error: '承認証跡ファイルが読み取れません', code: 'EVIDENCE_DOCUMENT_UNREADABLE' }, 422);
    }
    const evidenceIdentifier = extractStoredEmlMessageId(bytes);
    if (evidenceIdentifier === null) {
      return context.json({
        error: '保存済みEMLからMessage-IDを自動抽出できませんでした',
        code: 'EVIDENCE_IDENTIFIER_NOT_EXTRACTABLE'
      }, 422);
    }
    const viewedAt = new Date();
    await recordAuditEvent(db, {
      projectId: evidence.projectId,
      actorUserId: user.id,
      action: 'DOCUMENT_VERSION_VIEWED',
      entityType: 'document_version',
      entityId: versionId,
      beforeState: null,
      afterState: {
        documentId: evidence.documentId,
        versionNumber: evidence.versionNumber,
        byteSize: evidence.byteSize,
        access: 'view'
      },
      occurredAt: viewedAt,
      requestMetadata: { operation: 'document_version:view', documentId: evidence.documentId }
    });
    return context.json({ evidenceIdentifier, source: 'stored_eml_message_id' });
  });

  app.get('/api/document-versions/:versionId/download', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const versionId = context.req.param('versionId');
    if (!isUuid(versionId)) {
      return context.json({
        error: '経路パラメータ（versionId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [row] = await db.select({
      projectId: documents.projectId,
      documentId: documents.id,
      documentType: documents.documentType,
      versionNumber: documentVersions.versionNumber,
      byteSize: documentVersions.byteSize,
      declaredMimeType: documentVersions.declaredMimeType,
      originalFilename: documentVersions.originalFilename,
      storagePath: documentVersions.storagePath
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, versionId)).limit(1);
    if (!row) return context.json({ error: '書類バージョンが見つかりません', code: 'DOCUMENT_VERSION_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'document:read', 'F1', row.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const storageRoot = documentStorageRoot();
    const resolvedRoot = path.resolve(storageRoot);
    const resolvedFile = path.resolve(row.storagePath);
    if (!resolvedFile.startsWith(`${resolvedRoot}${path.sep}`)) {
      return context.json({ error: '書類ファイルが読み取れません', code: 'DOCUMENT_UNREADABLE' }, 404);
    }
    let fileStats;
    try {
      fileStats = await lstat(row.storagePath);
      if (fileStats.isSymbolicLink() || !fileStats.isFile()) throw new Error('not a private regular file');
      const realParent = await realpath(path.dirname(row.storagePath));
      if (realParent !== path.dirname(resolvedFile)) throw new Error('path is not inside the validated root');
    } catch {
      return context.json({ error: '書類ファイルが読み取れません', code: 'DOCUMENT_UNREADABLE' }, 404);
    }
    let bytes: Buffer;
    try {
      bytes = await readFile(row.storagePath);
    } catch {
      return context.json({ error: '書類ファイルが読み取れません', code: 'DOCUMENT_UNREADABLE' }, 404);
    }
    if (bytes.byteLength !== row.byteSize || bytes.byteLength > documentMaxBytes()) {
      return context.json({ error: '書類ファイルの整合性が不正です', code: 'DOCUMENT_INTEGRITY_INVALID' }, 409);
    }

    const now = new Date();
    await recordAuditEvent(db, {
      projectId: row.projectId,
      actorUserId: user.id,
      action: 'DOCUMENT_VERSION_DOWNLOADED',
      entityType: 'document_version',
      entityId: versionId,
      beforeState: null,
      afterState: {
        documentId: row.documentId,
        versionNumber: row.versionNumber,
        byteSize: row.byteSize,
        access: 'download'
      },
      occurredAt: now,
      requestMetadata: { operation: 'document_version:download', documentId: row.documentId }
    });

    // RFC 5987 keeps Unicode names while the encoder also removes CR/LF and
    // header separators. Hash and storage path are deliberately not returned.
    const encodedFilename = encodeURIComponent(row.originalFilename.replace(/[\r\n]/g, ''));
    return new Response(new Uint8Array(bytes), {
      headers: {
        'content-type': row.declaredMimeType,
        'content-length': String(row.byteSize),
        'content-disposition': `attachment; filename*=UTF-8''${encodedFilename}`,
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff'
      }
    });
  });

  // M8-OPER2 FIX 2: the representative's manual verification of a pending
  // evidence identifier. Binary evidence (PDF/image) can never prove a quoted
  // identifier by substring, so its APPROVE is recorded with
  // pending_manual_verification and stays out of the dual-approval gate until a
  // human — admin only — records what they saw in the original evidence. The
  // verification is a NEW append-only record of type evidence manual
  // verification; the approval event and its audit row are never edited, so the
  // original decision keeps reading exactly as it was recorded.
  app.post('/api/artwork-approval-events/:eventId/verification', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const eventId = context.req.param('eventId');
    if (!isUuid(eventId)) {
      return context.json({
        error: '経路パラメータ（eventId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [target] = await db.select().from(artworkApprovalEvents)
      .where(eq(artworkApprovalEvents.id, eventId)).limit(1);
    if (!target) return context.json({ error: '承認イベントが見つかりません', code: 'APPROVAL_EVENT_NOT_FOUND' }, 404);

    const [revision] = await db.select({
      id: artworkRevisions.id,
      filmSupplyOrderId: artworkRevisions.filmSupplyOrderId,
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo
    }).from(artworkRevisions).where(eq(artworkRevisions.id, target.artworkRevisionId)).limit(1);
    if (!revision) return context.json({ error: '版が見つかりません', code: 'ARTWORK_REVISION_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, revision.filmSupplyOrderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);

    // Representative only: this decision is what lets an approval complete the
    // dual approval, so it is never delegated to staff or a viewer.
    const decision = canPerform(toActor(user), 'artwork_approval:verify_evidence', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);
    if (String(order.status) === 'CANCELLED') {
      return context.json({ error: '取消終了した発注は変更できません', code: 'FILM_ORDER_CANCELLED' }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const resultCheck = validateEvidenceVerificationResult(body?.result);
    if (!resultCheck.ok) {
      return context.json({ error: resultCheck.message, code: resultCheck.code }, 422);
    }
    // P0 R11: who verified and when is never typed in. The server records the
    // logged-in representative and its own clock; client-sent verifierName /
    // verifiedAt are ignored, so the audit trail cannot carry another name or
    // a back-dated time.
    const verifier = await sessionVerifierIdentity(user.id);
    if (typeof body?.reasonNote !== 'string' || body.reasonNote.trim().length === 0) {
      return context.json({
        error: '根拠（reasonNote）は必須です。原本証跡のどこで識別子を確認したかを記録してください',
        code: 'VERIFICATION_REASON_REQUIRED'
      }, 422);
    }

    // Only an approval that is actually waiting for this check can receive it:
    // a REVOKE never contributes to an approval, an already-verified (or
    // pre-M8) APPROVE has nothing pending, and an approval without a recorded
    // identifier has nothing to confirm — insufficient evidence never completes
    // an approval here.
    if (target.decision !== 'APPROVE') {
      return context.json({
        error: 'REVOKE（承認取消）イベントは手動確認の対象ではありません',
        code: 'EVIDENCE_VERIFICATION_TARGET_INVALID'
      }, 422);
    }
    // P0 review M8 / H1: an approval the gate holds back (same evidence
    // content as the other organization's, recorded before the content check)
    // waits for this verification even if its stored status is verified.
    const targetIntegrity = (await approvalEvidenceIntegrity([{
      ...(target as unknown as ApprovalEventView)
    }, ...((await loadApprovalContext(order.id)).events.filter((event) => event.id !== target.id))])).get(target.id);
    const heldBack = (targetIntegrity?.sameContentEventId != null
      && targetIntegrity.sharedEvidenceException === null) || targetIntegrity?.issuerBlocked === true;
    if (target.evidenceIdentifierStatus !== 'pending_manual_verification') {
      // The database only accepts a manual verification for an approval
      // recorded as pending (migration 0017 trigger), and no migration is
      // added here: an older auto-verified approval the gate now holds back is
      // replaced by recording that organization's approval again on its own
      // evidence.
      return context.json(heldBack
        ? {
            error: 'この承認は、もう一方の組織と同じ承認証跡、または別の発行元の証跡で記録されているため数えられません。その組織が発行した承認書類で承認を記録し直してください',
            code: 'EVIDENCE_REQUIRES_REPLACEMENT'
          }
        : {
            error: 'この承認イベントの識別子は手動確認待ちではありません。確認済みまたは自動検証済みのイベントは確認できません',
            code: 'EVIDENCE_NOT_PENDING_MANUAL_VERIFICATION'
          }, 422);
    }
    if (!target.evidenceIdentifier) {
      return context.json({
        error: 'この承認イベントには承認証跡識別子が記録されていないため、確認できません',
        code: 'EVIDENCE_IDENTIFIER_MISSING'
      }, 422);
    }

    // P0 R02: confirming is the representative's assertion that the cited
    // evidence is this organization's approval. Evidence issued by someone
    // else (an approval recorded before R02) can only be confirmed when a
    // shared evidence was explicitly declared with a reason; otherwise it can
    // be rejected, and the organization's own evidence must be recorded.
    if (resultCheck.value === 'confirmed') {
      const issuerFacts = await loadApprovalEvidenceIssuerFacts(target.id, target.evidenceDocumentVersionId);
      const expectedIssuer = APPROVAL_ORGANIZATION_ISSUER[target.organization as ApprovalOrganization];
      if (issuerFacts.issuerEntity !== expectedIssuer && issuerFacts.sharedEvidenceException === null) {
        return context.json({
          error: '承認証跡の発行元が承認する組織と違うため、確認済みにできません。「相違あり」として記録し、その組織が発行した承認書類を登録してください',
          code: 'EVIDENCE_ISSUER_MISMATCH',
          organization: target.organization,
          evidenceIssuerEntity: issuerFacts.issuerEntity,
          expectedIssuerEntity: expectedIssuer
        }, 422);
      }
    }

    // A 'confirmed' verification is final: the only append-only way to
    // invalidate an approved decision afterwards is the organization's own
    // REVOKE — the same rule the approval log itself follows (migration 0007).
    // Letting a later verification flip a confirmed decision could re-open a
    // dual approval the order already moved on.
    const existingVerifications = await db.select({ result: evidenceManualVerifications.result })
      .from(evidenceManualVerifications)
      .where(eq(evidenceManualVerifications.approvalEventId, target.id));
    if (existingVerifications.some((verification) => verification.result === 'confirmed')) {
      return context.json({
        error: 'この承認イベントはすでに確認済みです。確認後の訂正は、組織の承認取消（REVOKE）として記録してください',
        code: 'EVIDENCE_ALREADY_CONFIRMED'
      }, 422);
    }

    const approvalContext = await loadApprovalContext(order.id);
    // P5 round 2 (p5-int review L-2): only the organization's latest event on the
    // design's current revision is checked — a replaced (older) approval decides
    // nothing, so a verification of it would only leave a misleading record.
    const targetGate = deriveOrderApprovalGate(approvalContext.revisions, approvalContext.events, approvalContext.verifications)
      .designs.find((design) => design.currentRevisionId === target.artworkRevisionId);
    if (!targetGate || targetGate[target.organization as ApprovalOrganization].latestEventId !== target.id) {
      return context.json({
        error: 'この承認はすでに新しい承認に置き換えられているため、確認を記録できません。最新の承認を確認してください',
        code: 'EVIDENCE_VERIFICATION_TARGET_SUPERSEDED'
      }, 422);
    }
    const selfDecision = await selfVerificationFacts(user, [target.evidenceDocumentVersionId], [target.recordedByUserId]);
    if ('refusal' in selfDecision) return context.json(selfDecision.refusal, 403);
    const selfCheck = selfDecision.facts;
    const now = new Date();
    const verificationId = uuidv7(now);
    const verification = {
      id: verificationId,
      approvalEventId: target.id,
      artworkRevisionId: target.artworkRevisionId,
      evidenceDocumentVersionId: target.evidenceDocumentVersionId,
      approvedFileSha256: target.approvedFileSha256,
      result: resultCheck.value,
      verifierName: verifier.name,
      verifiedAt: now,
      reasonNote: body.reasonNote.trim(),
      recordedByUserId: user.id,
      recordedAt: now
    };

    try {
    let recordedOrderStatus: FilmOrderStatus = order.status;
    let autoAdvanced: AppliedAutoStep[] = [];
    let gateAfter = deriveOrderApprovalGate(
      approvalContext.revisions,
      approvalContext.events,
      approvalContext.verifications
    );
    const outcome = await db.transaction(async (tx) => {
      // Serialize with hold/release and review resolution. As above, a frozen
      // order can receive the verification fact but cannot be advanced by it.
      const [lockedOrder] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, order.id)).limit(1).for('update');
      if (!lockedOrder || lockedOrder.deletedAt) throw new MakerPoStateConflict();
      if (String(lockedOrder.status) === 'CANCELLED') throw new MakerPoStateConflict();
      const lockedStatus: FilmOrderStatus = lockedOrder.status;
      // Low-2/Medium-2: a rejected first record remains correctable, but a
      // queued record must never follow a final confirmed assertion.
      const [racingVerification] = await tx.select({ result: evidenceManualVerifications.result })
        .from(evidenceManualVerifications)
        .where(and(
          eq(evidenceManualVerifications.approvalEventId, target.id),
          eq(evidenceManualVerifications.result, 'confirmed')
        ))
        .orderBy(asc(evidenceManualVerifications.recordedAt), asc(evidenceManualVerifications.id))
        .limit(1)
        .for('update');
      if (racingVerification) {
        return { kind: 'duplicateVerification' as const };
      }
      // P5 round 2 (p5-int review L-1): a 却下 is not turned into a 「確認」 on the
      // same paper — the organization's approval is recorded again on another
      // document, exactly as the screen says (a second 却下 stays possible).
      // Judged here, under the order lock, so a 却下 that committed while this
      // 「確認」 waited is never flipped either.
      if (verification.result === 'confirmed') {
        const [latestLocked] = await tx.select({ result: evidenceManualVerifications.result })
          .from(evidenceManualVerifications)
          .where(eq(evidenceManualVerifications.approvalEventId, target.id))
          .orderBy(desc(evidenceManualVerifications.recordedAt), desc(evidenceManualVerifications.id))
          .limit(1);
        if (latestLocked?.result === 'rejected') return { kind: 'alreadyRejected' as const };
      }
      await tx.insert(evidenceManualVerifications).values(verification);
      // Medium-C: the promotion gate is recomputed from rows visible only after
      // the row lock. A confirmation queued behind a REVOKE cannot complete a
      // dual approval that no longer exists.
      const lockedApprovalContext = await loadApprovalContext(order.id, tx);
      gateAfter = deriveOrderApprovalGate(
        lockedApprovalContext.revisions,
        lockedApprovalContext.events,
        lockedApprovalContext.verifications
      );
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'EVIDENCE_MANUAL_VERIFICATION_RECORDED',
        entityType: 'artwork_approval_event',
        entityId: target.id,
        afterState: {
          ...verification,
          designKey: revision.designKey,
          revisionNo: revision.revisionNo,
          organization: target.organization,
          evidenceIdentifier: target.evidenceIdentifier,
          verificationType: 'evidence_manual_verification',
          verifiedByUserId: user.id,
          ...selfCheck
        },
        occurredAt: now,
        requestMetadata: {
          operation: 'artwork_approval:verify_evidence',
          filmSupplyOrderId: order.id
        }
      });
      // P1 review M1/M2: as for the approval record — the automatic steps
      // move the order, one audited normal step at a time.
      recordedOrderStatus = lockedStatus;
      if (!isFrozenFilmOrderStatus(lockedStatus)) {
        autoAdvanced = await applyAutoAdvance(tx, { orderId: order.id, actorUserId: user.id, trigger: 'artwork_approval:verify_evidence', now });
        if (autoAdvanced.length > 0) recordedOrderStatus = autoAdvanced[autoAdvanced.length - 1]!.to;
      }
    });

    const targetDesign = gateAfter.designs.find((design) =>
      design.currentRevisionId === target.artworkRevisionId);
    const targetState = targetDesign ? targetDesign[target.organization] : null;

    if (outcome?.kind === 'alreadyRejected') {
      return context.json({
        error: 'この承認証跡はすでに却下されています。却下を確認に変えることはできません。別の承認書類で承認を記録し直してください',
        code: 'EVIDENCE_ALREADY_REJECTED'
      }, 422);
    }
    if (outcome?.kind === 'duplicateVerification') {
      return context.json({
        error: 'この承認イベントはすでに手動確認が記録されています。訂正は組織の承認取消（REVOKE）として記録してください',
        code: 'EVIDENCE_ALREADY_VERIFIED'
      }, 422);
    }

    return context.json({
      verification,
      // The answer says plainly what the verification did to the gate, mirroring
      // the approval endpoint's countsTowardDualApproval answer: only a
      // 'confirmed' verification whose approval now counts opens anything.
      approvalEventId: target.id,
      countsTowardDualApproval: resultCheck.value === 'confirmed' && (targetState?.valid ?? false),
      dualApproved: gateAfter.dualApproved,
      missingApprovals: gateAfter.missingApprovals,
      orderStatus: recordedOrderStatus,
      autoAdvanced,
      verifiedBy: { id: user.id, displayName: verifier.name },
      verifiedAt: now,
      ...selfCheck
    }, 201);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'FILM_ORDER_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict || error instanceof AutoAdvanceConflict) {
        return context.json({ error: '発注状態がすでに変わっています', code: 'FILM_ORDER_STATE_CHANGED' }, 409);
      }
      throw error;
    }
  });

  app.get('/api/film-supply-orders/:orderId/approval-gate', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'artwork_approval:read', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const approvalContext = await loadApprovalContext(orderId);
    const gate = deriveOrderApprovalGate(
      approvalContext.revisions,
      approvalContext.events,
      approvalContext.verifications
    );

    // M8-OPER2 FIX 2: the pending verifications the representative can act on.
    // The identifiers and evidence versions stay out of every other role's
    // answer — staff and viewer see only the derived states.
    const pendingManualVerifications = user.role !== 'admin'
      ? []
      : gate.designs.flatMap((design) => (
          (['customer', 'seven'] as const).flatMap((organization) => {
            const state = design[organization];
            if (!state.pendingEvidenceIdentifier || !state.latestEventId) return [];
            const event = approvalContext.events.find((candidate) => candidate.id === state.latestEventId);
            if (!event) return [];
            return [{
              approvalEventId: event.id,
              revisionId: design.currentRevisionId,
              designKey: design.designKey,
              revisionNo: design.currentRevisionNo,
              organization,
              evidenceDocumentVersionId: event.evidenceDocumentVersionId ?? null,
              evidenceIdentifier: event.evidenceIdentifier ?? null,
              approvedFileSha256: event.approvedFileSha256,
              eventTime: event.eventTime,
              recordedAt: event.recordedAt,
              manualVerification: state.manualVerification
            }];
          })
        ));

    // P0 R02: the representative's confirm card shows who issued the evidence
    // next to the organization it is recorded for. A mismatch without a
    // declared shared evidence cannot be confirmed (the verification endpoint
    // refuses it with EVIDENCE_ISSUER_MISMATCH), so the card says so up front.
    // P0 review H1: the card also says when the other organization's approval
    // rests on the same evidence content (same document or same bytes).
    const integrity = await approvalEvidenceIntegrity(approvalContext.events);
    const storedPending = approvalContext.events.length === 0 ? [] : await db.select({ id: artworkApprovalEvents.id })
      .from(artworkApprovalEvents)
      .where(and(
        inArray(artworkApprovalEvents.id, approvalContext.events.map((event) => event.id)),
        eq(artworkApprovalEvents.evidenceIdentifierStatus, 'pending_manual_verification')
      ));
    const storedPendingIds = new Set(storedPending.map((row) => row.id));
    /**
     * Round 2 (p5-int review M-1): an earlier APPROVE of the same organization on
     * the same revision that cited the same document version or the same bytes,
     * and whose latest manual check was 却下 — the representative is told so,
     * with that 却下 (admin answer only: this list is the representative's).
     */
    const byRecording = (left: ApprovalEventView, right: ApprovalEventView) =>
      new Date(left.recordedAt).getTime() - new Date(right.recordedAt).getTime() || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const previouslyRejectedOf = (eventId: string) => {
      const me = approvalContext.events.find((event) => event.id === eventId);
      if (!me) return null;
      const mySha = integrity.get(me.id)?.sha256 ?? null;
      const earlier = approvalContext.events
        .filter((event) => event.id !== me.id && event.decision === 'APPROVE'
          && event.artworkRevisionId === me.artworkRevisionId && event.organization === me.organization
          && byRecording(event, me) < 0
          && (event.evidenceDocumentVersionId === me.evidenceDocumentVersionId
            || (mySha !== null && integrity.get(event.id)?.sha256 === mySha)))
        .sort(byRecording)
        .reverse();
      for (const event of earlier) {
        const latest = approvalContext.verifications
          .filter((verification) => verification.approvalEventId === event.id)
          .sort((a, b) => new Date(a.recordedAt).getTime() - new Date(b.recordedAt).getTime() || (a.id < b.id ? -1 : 1))
          .at(-1);
        if (latest?.result === 'rejected') {
          return {
            approvalEventId: event.id,
            matchedOn: event.evidenceDocumentVersionId === me.evidenceDocumentVersionId ? 'same_version' as const : 'same_content' as const,
            verifierName: latest.verifierName,
            rejectedAt: latest.recordedAt,
            reasonNote: latest.reasonNote ?? null
          };
        }
      }
      return null;
    };
    const pendingWithIssuer = await Promise.all(pendingManualVerifications.map(async (item) => {
      const facts = item.evidenceDocumentVersionId
        ? await loadApprovalEvidenceIssuerFacts(item.approvalEventId, item.evidenceDocumentVersionId)
        : { issuerEntity: null, sharedEvidenceException: null, senderDomainCheck: null };
      const expectedIssuerEntity = APPROVAL_ORGANIZATION_ISSUER[item.organization];
      const issuerMatchesOrganization = facts.issuerEntity === expectedIssuerEntity;
      const eventIntegrity = integrity.get(item.approvalEventId);
      const sameContentEventId = eventIntegrity?.sameContentEventId
        ?? [...integrity.entries()].find(([, other]) => other.sameContentEventId === item.approvalEventId)?.[0]
        ?? null;
      return {
        ...item,
        evidenceIssuerEntity: facts.issuerEntity,
        expectedIssuerEntity,
        issuerMatchesOrganization,
        sharedEvidenceException: facts.sharedEvidenceException,
        evidenceSha256: eventIntegrity?.sha256 ?? null,
        sameContentUsedByOtherOrganization: sameContentEventId !== null,
        sameContentApprovalEventId: sameContentEventId,
        // Only an approval stored as pending can take a manual verification;
        // a held-back older auto-verified one must be recorded again.
        recordedAsPending: storedPendingIds.has(item.approvalEventId),
        confirmable: (issuerMatchesOrganization || facts.sharedEvidenceException !== null)
          && storedPendingIds.has(item.approvalEventId),
        // P4 server2 round 7 (p4-web3 review M-1): the same sender facts as the
        // approval card (one helper), so the manual confirmation shows the From
        // address, the verdict and its warning. Display only: `confirmable` and
        // the verification endpoint are unchanged.
        ...approvalEvidenceSenderFacts({
          issuerMatchesOrganization,
          sharedEvidence: facts.sharedEvidenceException !== null,
          senderDomainCheck: facts.senderDomainCheck
        }),
        // N4(b): a mail from another domain waits here like a PDF — the row says why.
        manualCheckReason: senderManualCheckReason(facts.senderDomainCheck),
        // Round 2 (p5-int review M-1): the same paper the representative already rejected, sent again.
        previouslyRejected: previouslyRejectedOf(item.approvalEventId)
      };
    }));

    // P5 R1 / round 2 (p5-int review H-2): the 却下 reason is free text the
    // representative wrote, and only the representative reads it. Every other
    // role gets the manual verification WITHOUT a reasonNote key (the screen says
    // 「却下されました。理由は代表にご確認ください」); a free text cannot be proven
    // amount-free, so it is never sent to staff / viewer / auditor.
    const withReason = (state: (typeof gate.designs)[number]['customer']) => {
      if (!state.manualVerification || user.role === 'admin') return state;
      const { reasonNote: _withheld, ...rest } = state.manualVerification;
      return { ...state, manualVerification: rest };
    };
    const designs = gate.designs.map((design) => ({ ...design, customer: withReason(design.customer), seven: withReason(design.seven) }));

    return context.json({
      orderId,
      orderStatus: order.status,
      dualApproved: gate.dualApproved,
      requiredDesignKeys: gate.requiredDesignKeys,
      missingApprovals: gate.missingApprovals,
      designs,
      pendingManualVerifications: pendingWithIssuer
    });
  });

  // --------------------------- M4: maker purchase orders with manual-send
  // evidence (design section 5.8, gates G8 to G10). The maker PO is a
  // snapshot-first record: the paper the maker receives is frozen as JSON plus
  // a server-computed digest, the CEO approves exactly that digest, and the
  // manual (outside-the-system) send is only ever recorded as evidence.
  //
  // Every transition re-reads the PO row FOR UPDATE inside a transaction and
  // writes it conditionally on the status it was read with, so two simultaneous
  // transition requests (approval + send, or two sends) result in exactly one
  // effective transition and a consistent audit trail (T-25). Every write in
  // this section records its audit_events row in the same transaction.
  async function loadMakerPoSnapshotParts(executor: MakerPoQueryExecutor, orderId: string): Promise<{
    order: typeof filmSupplyOrders.$inferSelect;
    lines: Array<{ lineNumber: number; description: string; orderedQuantity: string; unit: string }>;
    artworkFiles: MakerPoSnapshotArtworkFile[];
    sevenPoNumber: string | null;
    deliveryTerms: MakerPoSnapshotDeliveryTerms;
  }> {
    const [order] = await executor.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order) throw new Error('maker PO snapshot source order is missing');

    const lines = await executor.select({
      lineNumber: filmSupplyOrderLines.lineNumber,
      description: filmSupplyOrderLines.description,
      orderedQuantity: filmSupplyOrderLines.orderedQuantity,
      unit: filmSupplyOrderLines.unit
    }).from(filmSupplyOrderLines)
      .where(eq(filmSupplyOrderLines.filmSupplyOrderId, orderId))
      .orderBy(filmSupplyOrderLines.lineNumber);

    // Current revision per design: highest revision_no wins. Ordering by design
    // ascending and revision descending makes the first row per design current.
    const revisions = await executor.select({
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo,
      fileSha256: documentVersions.sha256
    }).from(artworkRevisions)
      .innerJoin(documentVersions, eq(documentVersions.id, artworkRevisions.fileDocumentVersionId))
      .where(eq(artworkRevisions.filmSupplyOrderId, orderId))
      .orderBy(artworkRevisions.designKey, desc(artworkRevisions.revisionNo));
    const artworkFiles: MakerPoSnapshotArtworkFile[] = [];
    const seenDesigns = new Set<string>();
    for (const revision of revisions) {
      if (seenDesigns.has(revision.designKey)) continue;
      seenDesigns.add(revision.designKey);
      artworkFiles.push({
        designKey: revision.designKey,
        revisionNo: revision.revisionNo,
        fileSha256: revision.fileSha256
      });
    }

    let sevenPoNumber: string | null = null;
    let sevenPoFacts: { orderedQuantity: string | null; orderedUnit: string | null } | undefined;
    if (order.sevenPurchaseOrderId) {
      const [po] = await executor.select({ poNumber: sevenPurchaseOrders.poNumber })
        .from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1);
      sevenPoNumber = po?.poNumber ?? null;
      [sevenPoFacts] = await executor.select({
        orderedQuantity: sevenPoOrderFacts.orderedQuantity,
        orderedUnit: sevenPoOrderFacts.orderedUnit
      }).from(sevenPoOrderFacts).where(eq(sevenPoOrderFacts.sevenPurchaseOrderId, order.sevenPurchaseOrderId)).limit(1);
    }
    // P2 decision: what an approval freezes about the schedule and quantity.
    const deliveryTerms: MakerPoSnapshotDeliveryTerms = {
      requestedDeliveryDate: order.requestedDeliveryDate ?? null,
      plannedDeliveryDate: order.plannedDeliveryDate ?? null,
      sevenPoOrderedQuantity: sevenPoFacts?.orderedQuantity ?? null,
      sevenPoOrderedUnit: sevenPoFacts?.orderedUnit ?? null
    };
    return { order, lines, artworkFiles, sevenPoNumber, deliveryTerms };
  }

  /**
   * P4 server2 review2 M-1 (conductor decision): the approval evidence set the
   * representative approves over — for every design of the current approval
   * gate and both organizations, the latest approval event (APPROVE or REVOKE),
   * its evidence version and that version's SHA-256. Read with the caller's
   * executor: the CEO approval reads it inside its transaction after the film
   * order row lock, which the approval recording (record / revoke) takes too,
   * so the set it freezes is the one committed when the lock was granted.
   */
  async function loadMakerPoApprovalEvidence(executor: MakerPoQueryExecutor, orderId: string): Promise<MakerPoSnapshotApprovalEvidence[]> {
    const approvalContext = await loadApprovalContext(orderId, executor);
    const gate = deriveOrderApprovalGate(approvalContext.revisions, approvalContext.events, approvalContext.verifications);
    const latest: Array<{ designKey: string; organization: string; eventId: string; versionId: string | null }> = [];
    for (const design of gate.designs) {
      for (const state of [design.customer, design.seven]) {
        if (!state.latestEventId) continue;
        const event = approvalContext.events.find((candidate) => candidate.id === state.latestEventId);
        latest.push({
          designKey: design.designKey,
          organization: state.organization,
          eventId: state.latestEventId,
          versionId: event?.evidenceDocumentVersionId ?? null
        });
      }
    }
    const versionIds = latest.map((entry) => entry.versionId).filter((id): id is string => id !== null);
    const versions = versionIds.length === 0 ? [] : await executor.select({ id: documentVersions.id, sha256: documentVersions.sha256 })
      .from(documentVersions).where(inArray(documentVersions.id, versionIds));
    const shaById = new Map(versions.map((row) => [row.id, row.sha256]));
    return latest.map((entry) => ({
      designKey: entry.designKey,
      organization: entry.organization,
      approvalEventId: entry.eventId,
      evidenceDocumentVersionId: entry.versionId,
      evidenceSha256: entry.versionId ? shaById.get(entry.versionId) ?? null : null
    }));
  }

  /**
   * Rebuilds the snapshot from current order data plus the frozen request-only
   * parts (amounts, recipient address). Only order-side data can therefore move
   * the digest: a quantity change (T-23) or a new artwork revision (T-24)
   * breaks snapshot identity, an edit of the frozen amounts cannot.
   *
   * P4 server2 review2 M-1: 'freeze' also takes the current approval evidence
   * set (required there); 'stored_shape' carries the stored set verbatim, so the
   * identity check of an approved paper (G10) is unchanged — evidence recorded
   * after the approval never voids a paper.
   */
  function rebuildMakerPoSnapshot(
    parts: Awaited<ReturnType<typeof loadMakerPoSnapshotParts>>,
    storedSnapshot: MakerPoSnapshot,
    mode: 'stored_shape' | 'freeze' = 'stored_shape',
    approvalEvidence?: MakerPoSnapshotApprovalEvidence[]
  ): MakerPoSnapshot {
    if (mode === 'freeze' && approvalEvidence === undefined) {
      throw new Error('rebuildMakerPoSnapshot: freeze needs the current approval evidence set');
    }
    const evidenceSet = mode === 'freeze' ? approvalEvidence : storedSnapshot.approvalEvidence;
    // P2 decision: an approval ('freeze': the approval itself, the card that
    // previews it, the representative's amount entry) always freezes the
    // delivery terms. The identity check of an approved paper ('stored_shape')
    // compares like with like: a paper frozen before P2 has no delivery terms
    // and keeps the digest it was approved with.
    const withTerms = mode === 'freeze' || storedSnapshot.deliveryTerms !== undefined;
    return buildMakerPoSnapshot({
      order: { id: parts.order.id, code: parts.order.code, sevenPoNumber: parts.sevenPoNumber },
      items: parts.lines,
      artworkFiles: parts.artworkFiles,
      amounts: storedSnapshot.amounts ?? null,
      recipientAddress: storedSnapshot.recipient.address,
      ...(withTerms ? { deliveryTerms: parts.deliveryTerms } : {}),
      ...(evidenceSet !== undefined ? { approvalEvidence: evidenceSet } : {})
    });
  }

  /**
   * P0 R12: whether a send_evidence version belongs to a cancelled maker PO
   * other than `currentPoId` — bound to it at upload, or cited by one of its
   * send events.
   */
  async function sendEvidenceBelongsToCancelledPaper(
    executor: MakerPoQueryExecutor,
    evidence: {
      versionId?: string | null;
      makerPurchaseOrderId?: string | null;
      sha256?: string | null;
      storagePath?: string | null;
      bytes?: Buffer | null;
    },
    currentPoId: string
  ): Promise<boolean> {
    if (evidence.makerPurchaseOrderId && evidence.makerPurchaseOrderId !== currentPoId) {
      const [bound] = await executor.select({ status: makerPurchaseOrders.status })
        .from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, evidence.makerPurchaseOrderId)).limit(1);
      if (bound?.status === 'CANCELLED') return true;
    }
    if (evidence.versionId) {
      const [cited] = await executor.select({ id: makerPoEvents.id })
        .from(makerPoEvents)
        .innerJoin(makerPurchaseOrders, eq(makerPurchaseOrders.id, makerPoEvents.makerPurchaseOrderId))
        .where(and(
          eq(makerPoEvents.evidenceDocumentVersionId, evidence.versionId),
          ne(makerPoEvents.makerPurchaseOrderId, currentPoId),
          eq(makerPurchaseOrders.status, 'CANCELLED')
        ))
        .limit(1);
      if (cited) return true;
    }
    // Review M6: the same mail re-uploaded (new version, inline contentBase64,
    // other filename) is still the cancelled paper's mail — compared by bytes
    // (sha256) and by its own Message-ID header.
    const [current] = await executor.select({ filmSupplyOrderId: makerPurchaseOrders.filmSupplyOrderId })
      .from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, currentPoId)).limit(1);
    if (!current) return false;
    const cancelled = await executor.select({ id: makerPurchaseOrders.id }).from(makerPurchaseOrders)
      .where(and(
        eq(makerPurchaseOrders.filmSupplyOrderId, current.filmSupplyOrderId),
        eq(makerPurchaseOrders.status, 'CANCELLED'),
        ne(makerPurchaseOrders.id, currentPoId)
      ));
    if (cancelled.length === 0) return false;
    const cancelledIds = cancelled.map((paper) => paper.id);
    const boundVersions = await executor.select({ sha256: documentVersions.sha256, storagePath: documentVersions.storagePath })
      .from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(and(eq(documents.documentType, 'send_evidence'), inArray(documents.makerPurchaseOrderId, cancelledIds)));
    const citedVersions = await executor.select({ sha256: documentVersions.sha256, storagePath: documentVersions.storagePath })
      .from(makerPoEvents)
      .innerJoin(documentVersions, eq(documentVersions.id, makerPoEvents.evidenceDocumentVersionId))
      .where(inArray(makerPoEvents.makerPurchaseOrderId, cancelledIds));
    const cancelledVersions = [...boundVersions, ...citedVersions];
    if (cancelledVersions.length === 0) return false;
    const bytes = evidence.bytes
      ?? (evidence.storagePath ? await readFile(evidence.storagePath).catch(() => null) : null);
    const ownSha256 = evidence.sha256 ?? (bytes ? computeSha256(bytes) : null);
    if (ownSha256 && cancelledVersions.some((version) => version.sha256 === ownSha256)) return true;
    const ownMessageId = bytes ? extractStoredEmlMessageId(bytes) : null;
    if (ownMessageId === null) return false;
    for (const version of cancelledVersions) {
      const otherBytes = await readFile(version.storagePath).catch(() => null);
      if (otherBytes && extractStoredEmlMessageId(otherBytes) === ownMessageId) return true;
    }
    return false;
  }

  /**
   * P0 R05: the 409 DUPLICATE answer for a unique violation. The constraint
   * names the field; for the human-entered numbers the existing record is
   * looked up by the value the database reported, and its identity (id,
   * project id and code) is returned only when the caller may read that
   * project — a duplicate never reveals another project's record.
   */
  async function duplicateRefusal(request: Request, error: unknown): Promise<Record<string, unknown>> {
    let constraint: string | null = null;
    let detail: string | null = null;
    let current: unknown = error;
    for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
      const candidate = current as { constraint?: unknown; detail?: unknown; cause?: unknown };
      if (constraint === null && typeof candidate.constraint === 'string') constraint = candidate.constraint;
      if (detail === null && typeof candidate.detail === 'string') detail = candidate.detail;
      current = candidate.cause;
    }
    const known: Record<string, { field: string; label: string; entityType: string }> = {
      seven_purchase_orders_po_number_unique: { field: 'poNumber', label: '発注番号', entityType: 'seven_purchase_order' },
      film_supply_orders_code_unique: { field: 'code', label: '発注コード', entityType: 'film_supply_order' },
      filling_orders_code_unique: { field: 'code', label: '充填発注コード', entityType: 'filling_order' },
      projects_code_unique: { field: 'code', label: '案件コード', entityType: 'project' },
      pre_order_references_reference_code_unique: { field: 'referenceCode', label: '参照コード', entityType: 'pre_order_reference' }
    };
    const spec = constraint ? known[constraint] : undefined;
    const base = {
      code: 'DUPLICATE',
      field: spec?.field ?? null,
      error: spec ? `この${spec.label}はすでに登録されています。登録済みの記録を確認してください` : ERROR_MESSAGES_JA.DUPLICATE!
    };
    const value = detail ? /^Key \([^)]*\)=\((.*)\) already exists\.?$/s.exec(detail)?.[1] ?? null : null;
    if (!spec || value === null) return base;
    try {
      let existing: { id: string; projectId: string } | undefined;
      if (spec.entityType === 'seven_purchase_order') {
        [existing] = await db.select({ id: sevenPurchaseOrders.id, projectId: sevenPurchaseOrders.projectId })
          .from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.poNumber, value)).limit(1);
      } else if (spec.entityType === 'film_supply_order') {
        [existing] = await db.select({ id: filmSupplyOrders.id, projectId: filmSupplyOrders.projectId })
          .from(filmSupplyOrders).where(eq(filmSupplyOrders.code, value)).limit(1);
      } else if (spec.entityType === 'filling_order') {
        [existing] = await db.select({ id: fillingOrders.id, projectId: fillingOrders.projectId })
          .from(fillingOrders).where(eq(fillingOrders.code, value)).limit(1);
      } else if (spec.entityType === 'project') {
        [existing] = await db.select({ id: projects.id, projectId: projects.id })
          .from(projects).where(eq(projects.code, value)).limit(1);
      } else if (spec.entityType === 'pre_order_reference') {
        [existing] = await db.select({ id: preOrderReferences.id, projectId: preOrderReferences.projectId })
          .from(preOrderReferences).where(eq(preOrderReferences.referenceCode, value)).limit(1);
      }
      if (!existing) return base;
      const user = await getSessionUser(request, db);
      if (!user || !canPerform(toActor(user), 'project:read', 'F1', existing.projectId).allowed) return base;
      const [project] = await db.select({ code: projects.code }).from(projects)
        .where(eq(projects.id, existing.projectId)).limit(1);
      return {
        ...base,
        // The project code is user data and may contain Latin letters, so it is
        // carried in `existing.projectCode` for the screen, not in the text.
        error: `この${spec.label}はすでに別の記録で登録されています。登録済みの記録を確認してください`,
        existing: { entityType: spec.entityType, id: existing.id, projectId: existing.projectId, projectCode: project?.code ?? null }
      };
    } catch {
      return base;
    }
  }

  /**
   * P0 review H1: whether another organization already cites the same approval
   * evidence on this order — the same logical document, the same bytes
   * (sha256), or for text-like evidence the same normalized text (NFKC, lower
   * case, no whitespace). Returns how it matched, or null.
   */
  async function crossOrganizationEvidenceCitation(input: {
    orderId: string;
    organization: string;
    evidence: { documentId: string; sha256: string; declaredMimeType: string | null; storagePath: string };
  }): Promise<{ eventId: string; matchedOn: 'same_document' | 'same_bytes' | 'same_text' } | null> {
    const cited = await db.select({
      eventId: artworkApprovalEvents.id,
      documentId: documentVersions.documentId,
      sha256: documentVersions.sha256,
      declaredMimeType: documentVersions.declaredMimeType,
      storagePath: documentVersions.storagePath
    }).from(artworkApprovalEvents)
      .innerJoin(artworkRevisions, eq(artworkRevisions.id, artworkApprovalEvents.artworkRevisionId))
      .innerJoin(documentVersions, eq(documentVersions.id, artworkApprovalEvents.evidenceDocumentVersionId))
      .where(and(
        eq(artworkRevisions.filmSupplyOrderId, input.orderId),
        ne(artworkApprovalEvents.organization, input.organization as ApprovalOrganization)
      ));
    for (const row of cited) {
      if (row.documentId === input.evidence.documentId) return { eventId: row.eventId, matchedOn: 'same_document' };
      if (row.sha256 === input.evidence.sha256) return { eventId: row.eventId, matchedOn: 'same_bytes' };
    }
    const textLike = (mime: string | null) => TEXT_LIKE_EVIDENCE_MIME_TYPES.includes((mime ?? '').toLowerCase());
    if (!textLike(input.evidence.declaredMimeType)) return null;
    const ownText = await readFile(input.evidence.storagePath).then(normalizedEvidenceText, () => null);
    if (ownText === null || ownText.length === 0) return null;
    for (const row of cited) {
      if (!textLike(row.declaredMimeType)) continue;
      const otherText = await readFile(row.storagePath).then(normalizedEvidenceText, () => null);
      if (otherText !== null && otherText === ownText) return { eventId: row.eventId, matchedOn: 'same_text' };
    }
    return null;
  }

  /** P0 R11: the name a manual verification records is the session user's own. */
  async function sessionVerifierIdentity(userId: string): Promise<{ name: string }> {
    const [row] = await db.select({ displayName: users.displayName, username: users.username })
      .from(users).where(eq(users.id, userId)).limit(1);
    const name = row?.displayName?.trim() || row?.username || userId;
    return { name };
  }

  /**
   * P0 R02: the issuer of the evidence an approval event cites, and whether the
   * recorder declared a shared evidence for it (kept in the append-only
   * ARTWORK_APPROVAL_RECORDED audit row; events recorded before R02 have none).
   */
  async function loadApprovalEvidenceIssuerFacts(
    approvalEventId: string,
    evidenceDocumentVersionId: string
  ): Promise<{
    issuerEntity: string | null;
    sharedEvidenceException: { reason: string } | null;
    /** P4 server2: the From-domain check stored with the approval (null = none stored). */
    senderDomainCheck: EvidenceSenderDomainCheck | null;
  }> {
    const [document] = await db.select({ issuerEntity: documents.issuerEntity })
      .from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, evidenceDocumentVersionId)).limit(1);
    const [recorded] = await db.select({ afterState: auditEvents.afterState })
      .from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'artwork_approval_event'),
        eq(auditEvents.entityId, approvalEventId),
        eq(auditEvents.action, 'ARTWORK_APPROVAL_RECORDED')
      ))
      .orderBy(asc(auditEvents.occurredAt), asc(auditEvents.id))
      .limit(1);
    const exception = (recorded?.afterState as { sharedEvidenceException?: unknown } | null)?.sharedEvidenceException;
    const reason = exception !== null && typeof exception === 'object'
      ? (exception as { reason?: unknown }).reason
      : undefined;
    return {
      issuerEntity: document?.issuerEntity ?? null,
      sharedEvidenceException: typeof reason === 'string' && reason.length > 0 ? { reason } : null,
      senderDomainCheck: parseStoredEvidenceSenderDomainCheck((recorded?.afterState as { senderDomainCheck?: unknown } | null)?.senderDomainCheck)
    };
  }

  async function loadMakerPoEvidenceDocument(
    executor: MakerPoQueryExecutor,
    versionId: string
  ): Promise<MakerPoEvidenceDocument | null> {
    const [row] = await executor.select({
      documentId: documents.id,
      versionId: documentVersions.id,
      sha256: documentVersions.sha256,
      documentType: documents.documentType,
      projectId: documents.projectId,
      filmSupplyOrderId: documents.filmSupplyOrderId,
      designKey: documents.designKey,
      verificationStatus: documents.verificationStatus,
      // M8-HARDEN FIX B2: which paper the document was uploaded for.
      makerPurchaseOrderId: documents.makerPurchaseOrderId,
      // M8-HARDEN FIX C1: the stored bytes, so cited evidence is verified as
      // the email it claims to be.
      declaredMimeType: documentVersions.declaredMimeType,
      storagePath: documentVersions.storagePath
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(eq(documentVersions.id, versionId)).limit(1);
    return row ?? null;
  }

  /**
   * M8-HARDEN FIX C1: stores the send evidence the request brought inline —
   * the original .eml of the production-order mail — as the send_evidence
   * document of this paper, so the send event cites stored, hashed bytes
   * exactly like the document-cited path does. One logical document per maker
   * PO (per filename), append-only versions: identical bytes resolve to the
   * version already stored (T-27) — no new version row and no document audit
   * row for a repeat filing — and a new attempt becomes the next version.
   *
   * The size/type check here is the send-evidence intake's own: the payload is
   * not a generic upload, so a PDF declared as an EML is accepted for storage
   * and then fails the email verification (PENDING_MANUAL_VERIFICATION) instead
   * of being refused before it could be looked at.
   */
  const MAKER_PO_SEND_EVIDENCE_MIME_TYPE = 'message/rfc822';

  async function storeMakerPoSendEvidenceDocument(
    tx: MakerPoTxExecutor,
    input: {
      projectId: string;
      makerPurchaseOrderId: string;
      filmSupplyOrderId: string;
      sevenPurchaseOrderId: string | null;
      actorUserId: string;
      bytes: Buffer;
      /** The logical document's key: one send_evidence document per paper (never the uploaded name). */
      filename: string;
      /** p6 X3: the display name of this version (the uploaded .eml's own name); the key when absent. */
      versionFilename?: string | null;
    }
  ): Promise<{ documentId: string; versionId: string; sha256: string }> {
    const sha256 = computeSha256(input.bytes);
    const [existingDocument] = await tx.select().from(documents).where(and(
      eq(documents.projectId, input.projectId),
      eq(documents.documentType, 'send_evidence'),
      eq(documents.issuerEntity, 'kanei'),
      eq(documents.originalFilename, input.filename)
    )).limit(1);

    // T-27 in the send-evidence intake, the same rule the generic document
    // upload applies: bytes this paper already filed resolve to the version
    // already stored, so a repeat registration files no new version row. The
    // gap is real — two registrations of one paper inside the same wall-clock
    // second carry a byte-identical .eml (the Date header is the only byte that
    // moves, at whole-second resolution; the Message-ID, subject and body name
    // the paper, not the attempt) — and without this resolution the second
    // insert collides with document_versions_document_sha256_unique and dies as
    // an unhandled 500 instead of registering the send.
    if (existingDocument) {
      const [existingVersion] = await tx.select({ id: documentVersions.id })
        .from(documentVersions)
        .where(and(
          eq(documentVersions.documentId, existingDocument.id),
          eq(documentVersions.sha256, sha256)
        )).limit(1);
      if (existingVersion) {
        return { documentId: existingDocument.id, versionId: existingVersion.id, sha256 };
      }
    }

    let documentId = existingDocument?.id ?? '';
    let versionNumber = 1;
    if (existingDocument) {
      const [maxRow] = await tx.select({ maxVersion: sql<number>`coalesce(max(${documentVersions.versionNumber}), 0)` })
        .from(documentVersions)
        .where(eq(documentVersions.documentId, existingDocument.id));
      versionNumber = (maxRow?.maxVersion ?? 0) + 1;
    } else {
      documentId = uuidv7();
    }
    const versionId = versionNumber === 1 ? documentId : uuidv7();

    // Identical bytes always keep referencing the same physical file (T-26).
    const storageRoot = documentStorageRoot();
    const [sharedVersion] = await tx.select({ storagePath: documentVersions.storagePath })
      .from(documentVersions)
      .where(eq(documentVersions.sha256, sha256))
      .orderBy(desc(documentVersions.createdAt))
      .limit(1);
    const storagePath = await resolveStoragePath(storageRoot, sha256, input.bytes, sharedVersion?.storagePath);

    const now = new Date();
    if (!existingDocument) {
      const newDocument = {
        id: documentId,
        projectId: input.projectId,
        documentType: 'send_evidence' as const,
        issuerEntity: 'kanei' as const,
        originalFilename: input.filename,
        note: `メーカー発注書 ${input.makerPurchaseOrderId} の送信証跡（.eml原本）`,
        preOrderReferenceId: null,
        // documents_official_artifact_requires_po: a document of any type the
        // intake does not name as an input carries the seven PO linkage.
        sevenPurchaseOrderId: input.sevenPurchaseOrderId,
        filmSupplyOrderId: input.filmSupplyOrderId,
        makerPurchaseOrderId: input.makerPurchaseOrderId,
        designKey: null,
        verificationStatus: 'unverified' as const,
        verifiedByUserId: null,
        verifiedAt: null,
        verificationNote: null,
        createdByUserId: input.actorUserId,
        createdAt: now,
        updatedAt: now
      };
      await tx.insert(documents).values(newDocument);
      await recordAuditEvent(tx, {
        projectId: input.projectId,
        id: uuidv7(now),
        actorUserId: input.actorUserId,
        action: 'DOCUMENT_CREATED',
        entityType: 'document',
        entityId: documentId,
        afterState: newDocument,
        occurredAt: now,
        requestMetadata: { operation: 'maker_po:send_evidence', documentType: 'send_evidence' }
      });
    }

    const versionRow = {
      id: versionId,
      documentId,
      versionNumber,
      sha256,
      byteSize: input.bytes.length,
      storagePath,
      originalFilename: input.versionFilename ?? input.filename,
      declaredMimeType: MAKER_PO_SEND_EVIDENCE_MIME_TYPE,
      detectedMimeType: null,
      sizeCheckPassed: true,
      typeCheckPassed: true,
      createdByUserId: input.actorUserId,
      createdAt: now
    };
    await tx.insert(documentVersions).values(versionRow);
    await recordAuditEvent(tx, {
      projectId: input.projectId,
      id: uuidv7(now),
      actorUserId: input.actorUserId,
      action: 'DOCUMENT_VERSION_UPLOADED',
      entityType: 'document_version',
      entityId: versionRow.id,
      afterState: {
        ...versionRow,
        issuerEntity: 'kanei',
        makerPurchaseOrderId: input.makerPurchaseOrderId
      },
      occurredAt: now,
      requestMetadata: { operation: 'maker_po:send_evidence', documentId }
    });

    return { documentId, versionId, sha256 };
  }

  app.post('/api/film-supply-orders/:orderId/maker-purchase-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:create', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    // Progressive maker-PO work stays frozen during CR/CANCELLED. Cleanup
    // endpoints remain available, but replacement paper cannot be created.
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は新規作成できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    // P1 integration (P-6): staff draw up the paper, but amounts stay the representative's —
    // staff never read them, so they never write them either (the representative adds or
    // approves the amount on the approval card).
    if (user.role !== 'admin' && body && typeof body === 'object' && body.amounts !== undefined && body.amounts !== null) {
      return context.json({ error: '金額は代表者だけが入力できます。金額なしで下書きを作成してください', code: 'MAKER_PO_AMOUNTS_ADMIN_ONLY' }, 403);
    }
    // P2 R33: the recipient may be chosen from the maker master
    // (recipientAddressId): an active address of this project's maker. A typed
    // recipientAddress sent with it must be the same address. The snapshot keeps
    // the address text exactly as before, so its hash rules do not change.
    let recipientInput: unknown = body?.recipientAddress;
    let recipientAddressId: string | null = null;
    const recipientUnavailable = {
      error: '選んだ送信先は使用できません（この案件の製造先の使用中の宛先ではありません）。送信先を選び直してください',
      code: 'MAKER_RECIPIENT_ADDRESS_UNAVAILABLE'
    };
    if (body?.recipientAddressId !== undefined && body?.recipientAddressId !== null) {
      if (!isUuid(body.recipientAddressId)) return context.json(recipientUnavailable, 422);
      const chosen = await loadUsableMakerRecipientAddress(db, order.projectId, body.recipientAddressId);
      const typed = typeof body.recipientAddress === 'string' ? body.recipientAddress.trim().toLowerCase() : '';
      if (!chosen || (typed !== '' && typed !== chosen.email)) return context.json(recipientUnavailable, 422);
      recipientInput = chosen.email;
      recipientAddressId = chosen.id;
    }
    // P0 R10: the recipient is the maker's mail address and is checked as one
    // here, when the paper is written — not first at the send.
    const recipientCheck = validateMakerPoRecipientAddress(recipientInput);
    if (!recipientCheck.ok) {
      return context.json({ error: recipientCheck.message, code: recipientCheck.code }, 422);
    }
    let amounts: { currency: string; totalAmount: string } | null = null;
    if (body?.amounts !== undefined && body?.amounts !== null) {
      // p7/decide L-2: the same amount rule as PATCH …/amounts (listed currency, plain decimal total).
      const amountsCheck = validateMakerPoAmounts(body.amounts);
      if (!amountsCheck.ok) {
        return context.json({ error: '金額は currency と totalAmount の文字列です', code: 'INVALID_MAKER_PO_AMOUNTS' }, 422);
      }
      amounts = amountsCheck.amounts;
    }
    const now = new Date();

    try {
      const outcome = await db.transaction(async (tx) => {
        // All generation gates are re-evaluated after the order lock. Body
        // parsing precedes this transaction, so a slow client cannot keep a
        // stale gate open while the order or another paper changes.
        await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: orderId,
          expectedStatus: order.status
        });

        const cancelledPapers = await tx.select({ id: makerPurchaseOrders.id })
          .from(makerPurchaseOrders)
          .where(and(
            eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
            eq(makerPurchaseOrders.status, 'CANCELLED'),
            isNull(makerPurchaseOrders.deletedAt)
          ));
        const cancellationGate = evaluateMakerPoCancellationAckGate(await Promise.all(cancelledPapers.map(async (paper) => {
          const events = await tx.select({
            eventType: makerPoEvents.eventType,
            verificationStatus: makerPoEvents.verificationStatus
          }).from(makerPoEvents).where(eq(makerPoEvents.makerPurchaseOrderId, paper.id));
          const [confirmedManualSend] = await tx.select({ id: makerPoSendManualVerifications.id })
            .from(makerPoSendManualVerifications)
            .where(and(
              eq(makerPoSendManualVerifications.makerPurchaseOrderId, paper.id),
              eq(makerPoSendManualVerifications.result, 'confirmed')
            ))
            .limit(1);
          return {
            id: paper.id,
            verifiedSend: confirmedManualSend !== undefined || events.some((event) =>
              event.eventType === 'SEND_EVIDENCE_REGISTERED' && event.verificationStatus === 'VERIFIED'),
            acknowledged: events.some((event) => event.eventType === 'MAKER_CANCELLATION_ACKNOWLEDGED')
          };
        })));
        if (!cancellationGate.ok) {
          return {
            kind: 'ackRequired' as const,
            error: cancellationGate.message,
            code: cancellationGate.code,
            pendingMakerPurchaseOrderId: cancellationGate.pendingMakerPurchaseOrderId
          };
        }

        const creationGate = evaluateMakerPoCreationGate({ orderStatus: order.status });
        if (!creationGate.ok) {
          return { kind: 'invalid' as const, error: creationGate.message, code: creationGate.code };
        }

        // P2 R33: the chosen master address is re-read under a share lock, so a
        // concurrent deactivation either waits for this paper or wins before it.
        if (recipientAddressId && !(await loadUsableMakerRecipientAddress(tx, order.projectId, recipientAddressId, true))) {
          return { kind: 'invalid' as const, ...recipientUnavailable };
        }

        const precedenceRefusal = await sevenPoPrecedenceRefusal(order, tx);
        if (precedenceRefusal) {
          return { kind: 'invalid' as const, error: precedenceRefusal.message, code: precedenceRefusal.code };
        }

        const creationRecheck = await dualApprovalRecheck({
          order: { id: order.id, projectId: order.projectId },
          orderStatus: order.status,
          poId: null,
          stage: 'maker_po:create',
          actorUserId: user.id,
          now
        }, tx);
        if (creationRecheck) return { kind: 'invalid' as const, ...creationRecheck };

        const [activeMakerPo] = await tx.select({
          id: makerPurchaseOrders.id,
          status: makerPurchaseOrders.status
        }).from(makerPurchaseOrders).where(and(
          eq(makerPurchaseOrders.filmSupplyOrderId, orderId),
          isNull(makerPurchaseOrders.deletedAt)
        ))
          .orderBy(sql`case when ${makerPurchaseOrders.status} = 'CANCELLED' then 1 else 0 end`)
          .limit(1)
          .for('update');
        if (activeMakerPo && activeMakerPo.status !== 'CANCELLED') {
          return {
            kind: 'activePaper' as const,
            existingMakerPurchaseOrderId: activeMakerPo.id,
            existingStatus: activeMakerPo.status
          };
        }

        const parts = await loadMakerPoSnapshotParts(tx, orderId);
        const snapshot = buildMakerPoSnapshot({
          order: { id: parts.order.id, code: parts.order.code, sevenPoNumber: parts.sevenPoNumber },
          items: parts.lines,
          artworkFiles: parts.artworkFiles,
          amounts,
          recipientAddress: recipientCheck.address,
          deliveryTerms: parts.deliveryTerms,
          // P4 server2 review2 M-1: the paper is created on the dual approval it
          // was re-checked against just above, so it carries that evidence set
          // too — a paper nothing touched since creation keeps its digest through
          // the card and the approval (creation = card = approval).
          approvalEvidence: await loadMakerPoApprovalEvidence(tx, orderId)
        });
        const snapshotSha256 = computeMakerPoSnapshotSha256(snapshot);
        // P1 R32: the display number MPO-{year}-{n} is the rank by (created_at,
        // id). Creation is serialized by one advisory lock (always taken last,
        // after the order row lock, so no lock cycle) and created_at is made
        // strictly later than every committed row, so a number never moves.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('kanei:maker_po_display_number', 215470))`);
        const [latestPaper] = await tx.select({ createdAt: makerPurchaseOrders.createdAt })
          .from(makerPurchaseOrders).orderBy(desc(makerPurchaseOrders.createdAt)).limit(1);
        const createdAt = latestPaper && latestPaper.createdAt.getTime() >= now.getTime()
          ? new Date(latestPaper.createdAt.getTime() + 1)
          : now;
        const poId = uuidv7(createdAt);
        const purchaseOrder = {
          id: poId,
          filmSupplyOrderId: orderId,
          snapshot,
          snapshotSha256,
          status: 'DRAFT' as const,
          ceoApprovedByUserId: null,
          ceoApprovedAt: null,
          createdByUserId: user.id,
          createdAt,
          updatedAt: createdAt
        };
        await tx.insert(makerPurchaseOrders).values(purchaseOrder);
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_CREATED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          afterState: {
            ...purchaseOrder,
            orderCode: parts.order.code,
            recipientAddressId,
            recipientSource: recipientAddressId ? 'master' : 'typed'
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:create', filmSupplyOrderId: orderId }
        });
        return { kind: 'created' as const, purchaseOrder };
      });

      if (outcome.kind === 'ackRequired') {
        return context.json({
          error: outcome.error,
          code: outcome.code,
          pendingMakerPurchaseOrderId: outcome.pendingMakerPurchaseOrderId
        }, 422);
      }
      if (outcome.kind === 'invalid') {
        return context.json({
          error: outcome.error,
          code: outcome.code,
          ...('missingApprovals' in outcome ? { missingApprovals: outcome.missingApprovals } : {})
        }, 422);
      }
      if (outcome.kind === 'activePaper') {
        return context.json({
          error: `この発注には既に有効なメーカー発注書があります（${outcome.existingMakerPurchaseOrderId}）。発注内容を訂正する場合は、既存の発注書を取り消してから新しい発注書を作成してください。`,
          code: 'MAKER_PO_ALREADY_EXISTS',
          existingMakerPurchaseOrderId: outcome.existingMakerPurchaseOrderId,
          existingStatus: outcome.existingStatus
        }, 422);
      }
      const createdNumbers = await loadMakerPoDisplayNumbers(db, [outcome.purchaseOrder.id]);
      return context.json({
        ...buildMakerPoViewForRole(user.role, outcome.purchaseOrder),
        displayNumber: createdNumbers.get(outcome.purchaseOrder.id) ?? null
      }, 201);
    } catch (error) {
      if (makerPoActiveUniqueViolation(error)) {
        return context.json({
          error: `この発注には既に有効なメーカー発注書があります。発注内容を訂正する場合は、既存の発注書を取り消してから新しい発注書を作成してください。`,
          code: 'MAKER_PO_ALREADY_EXISTS'
        }, 422);
      }
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {
        return context.json({ error: '発注状態がすでに変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  /**
   * P1 integration review M2 (conductor decision): a staff draft carries no amount, so the
   * representative enters or corrects it on the approval card. DRAFT papers only, admin only,
   * and pinned to the content the card showed (expectedSnapshotSha256): when the lines or the
   * approved 版 changed after the card was drawn, nothing is written (409
   * MAKER_PO_SNAPSHOT_CHANGED). The amount becomes part of the stored snapshot, so the hash the
   * approval must then send (approvalSnapshotSha256 in the answer) covers it.
   */
  app.patch('/api/maker-purchase-orders/:poId/amounts', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({ error: '経路パラメータ（poId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    const [existing] = await db.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    if (!canPerform(toActor(user), 'ceo_approve', 'F1', order.projectId).allowed) {
      return context.json({ error: '代表者のみ承認できます', code: 'CEO_ONLY' }, 403);
    }
    const body = await context.req.json().catch(() => null) as { amounts?: unknown; expectedSnapshotSha256?: unknown } | null;
    const expected = body?.expectedSnapshotSha256;
    if (typeof expected !== 'string' || !/^[0-9a-f]{64}$/.test(expected)) {
      return context.json({ error: '承認する発注書の確認値がありません。承認カードを開き直してから承認してください', code: 'EXPECTED_SNAPSHOT_SHA256_REQUIRED' }, 422);
    }
    const amountsCheck = validateMakerPoAmounts(body?.amounts);
    if (!amountsCheck.ok) {
      return context.json({ error: '金額は currency と totalAmount の文字列です', code: 'INVALID_MAKER_PO_AMOUNTS' }, 422);
    }
    const amounts = amountsCheck.amounts;
    if (existing.status !== 'DRAFT') {
      return context.json({ error: '代表承認前のメーカー発注書だけ金額を変更できます', code: 'MAKER_PO_TRANSITION_BLOCKED' }, 422);
    }
    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        const [po] = await tx.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).for('update');
        if (!po || po.status !== 'DRAFT') throw new MakerPoStateConflict();
        const parts = await loadMakerPoSnapshotParts(tx, po.filmSupplyOrderId);
        const approvalEvidence = await loadMakerPoApprovalEvidence(tx, po.filmSupplyOrderId);
        const shown = computeMakerPoSnapshotSha256(rebuildMakerPoSnapshot(parts, po.snapshot as MakerPoSnapshot, 'freeze', approvalEvidence));
        if (shown !== expected) throw new MakerPoSnapshotChangedUnderLock(expected, shown);
        const stored = po.snapshot as MakerPoSnapshot;
        const snapshot = rebuildMakerPoSnapshot(parts, { ...stored, amounts }, 'freeze', approvalEvidence);
        const snapshotSha256 = computeMakerPoSnapshotSha256(snapshot);
        await tx.update(makerPurchaseOrders).set({ snapshot, snapshotSha256, updatedAt: now }).where(eq(makerPurchaseOrders.id, poId));
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_AMOUNTS_SET',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { snapshotSha256: po.snapshotSha256 },
          afterState: { snapshotSha256, amounts },
          requestMetadata: { operation: 'maker_po:set_amounts' },
          occurredAt: now
        });
        return snapshotSha256;
      });
      return context.json({ makerPurchaseOrderId: poId, approvalSnapshotSha256: outcome, amounts });
    } catch (error) {
      if (error instanceof MakerPoSnapshotChangedUnderLock) {
        return context.json({ error: '承認画面を開いた後に発注書の内容（明細・版）が変わりました。最新の内容を確認してから、もう一度承認してください', code: 'MAKER_PO_SNAPSHOT_CHANGED', expectedSnapshotSha256: error.expected, snapshotSha256: error.current }, 409);
      }
      if (error instanceof MakerPoStateConflict) {
        return context.json({ error: '代表承認前のメーカー発注書だけ金額を変更できます', code: 'MAKER_PO_TRANSITION_BLOCKED' }, 422);
      }
      throw error;
    }
  });

  app.post('/api/maker-purchase-orders/:poId/ceo-approval', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);

    // CEO approval is intentionally never delegated: staff attempts get 403
    // (T-31 pattern).
    const decision = canPerform(toActor(user), 'ceo_approve', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '代表者のみ承認できます', code: 'CEO_ONLY' }, 403);

    // A hold freezes the whole maker-PO workflow. Letting the paper advance
    // while the order stays behind makes release unable to catch up (M2).
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は操作できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const poStatus = validateMakerPoStatus(existing.status);
    if (!poStatus.ok) return context.json({ error: poStatus.message, code: poStatus.code }, 422);
    const approval = evaluateMakerPoApproval(poStatus.value);
    if (!approval.ok) {
      return context.json({ error: approval.message, code: approval.code, from: approval.from }, 422);
    }

    // M7-SEC3 FIX 3: the G6 payment gate (design "G6 결제 조건" and its maker-PO
    // approval condition applicable_payment_gate_satisfied). The CEO approves
    // maker paper only for an order whose transaction terms are settled; an
    // order that never recorded a term (or still reads 'undetermined') is
    // refused here, before anything is written.
    const paymentGate = evaluatePaymentGate({ paymentTerms: order.paymentTerms });
    if (!paymentGate.ok) {
      return context.json({
        error: paymentGate.message,
        code: paymentGate.code,
        paymentTerms: paymentGate.paymentTerms
      }, 422);
    }

    // M8-OPER3: the representative's approval is the last pre-send act, so the
    // dual approval it certifies is re-derived here too — a withdrawal recorded
    // between the order reaching MAKER_PO_READY and this approval must not be
    // certified over.
    const approvalRecheck = await dualApprovalRecheck({
      order: { id: order.id, projectId: order.projectId },
      orderStatus: order.status,
      poId,
      stage: 'maker_po:ceo_approve',
      actorUserId: user.id,
      now: new Date()
    });
    if (approvalRecheck) return context.json(approvalRecheck, 422);

    // P0 review M2: the approval pins the payment term the representative
    // decided on. `expectedPaymentTerms` (the term the approval screen showed)
    // is compared with the order's term under the order lock below; a term that
    // changed in between is refused instead of approved over.
    const approvalBody = await context.req.json().catch(() => null) as {
      expectedPaymentTerms?: unknown;
      expectedSnapshotSha256?: unknown;
    } | null;
    let expectedPaymentTerms: string | null = null;
    if (approvalBody?.expectedPaymentTerms !== undefined && approvalBody?.expectedPaymentTerms !== null) {
      const expectedCheck = validatePaymentTermsInput(approvalBody.expectedPaymentTerms);
      if (!expectedCheck.ok) return context.json({ error: expectedCheck.message, code: expectedCheck.code }, 422);
      expectedPaymentTerms = expectedCheck.value;
    }
    // P1 R24: the approval card shows the snapshot this approval would freeze
    // (approvalSnapshotSha256). Sending it back pins the approval to exactly
    // that content; a line or artwork change in between is refused, never
    // approved over. Omitting it keeps the earlier behaviour.
    // P1 integration (API_CONTRACT v3 decision): the snapshot hash is REQUIRED — the representative
    // approves exactly the content the approval card showed (GET …/approval-card approvalSnapshotSha256).
    if (approvalBody?.expectedSnapshotSha256 === undefined || approvalBody?.expectedSnapshotSha256 === null) {
      return context.json({
        error: '承認する発注書の確認値がありません。承認カードを開き直してから承認してください',
        code: 'EXPECTED_SNAPSHOT_SHA256_REQUIRED'
      }, 422);
    }
    let expectedSnapshotSha256: string | null = null;
    if (approvalBody?.expectedSnapshotSha256 !== undefined && approvalBody?.expectedSnapshotSha256 !== null) {
      if (typeof approvalBody.expectedSnapshotSha256 !== 'string' || !/^[0-9a-f]{64}$/.test(approvalBody.expectedSnapshotSha256)) {
        return context.json({
          error: '承認する発注書の確認値が正しくありません。画面を再読み込みしてください',
          code: 'EXPECTED_SNAPSHOT_SHA256_INVALID'
        }, 422);
      }
      expectedSnapshotSha256 = approvalBody.expectedSnapshotSha256;
    }

    // P0 R10: the paper is sent to its recipient mail address and the send
    // evidence is checked against it. A paper frozen before R10 with a postal
    // address or a name could never pass that check, so it is refused before
    // the approval rather than after the send.
    const recipientCheck = validateMakerPoRecipientAddress((existing.snapshot as MakerPoSnapshot | null)?.recipient?.address);
    if (!recipientCheck.ok) {
      return context.json({
        error: 'このメーカー発注書の送信先がメールアドレスではないため承認できません。発注書を取り消し、送信先メールアドレスを入力して作り直してください',
        code: 'RECIPIENT_ADDRESS_INVALID'
      }, 422);
    }

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        const lockedOrder = await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: existing.filmSupplyOrderId,
          expectedStatus: order.status
        });
        // P0 R01: the payment terms stay editable until this approval, so the
        // G6 gate is decided again on the row this transaction holds locked —
        // a change committed while the request waited cannot be approved over.
        const lockedPaymentGate = evaluatePaymentGate({ paymentTerms: lockedOrder.paymentTerms });
        if (!lockedPaymentGate.ok) throw new PaymentGateClosedUnderLock(lockedPaymentGate.paymentTerms);
        if (expectedPaymentTerms !== null && expectedPaymentTerms !== lockedPaymentGate.paymentTerms) {
          throw new PaymentTermsChangedUnderLock(expectedPaymentTerms, lockedPaymentGate.paymentTerms);
        }
        const [po] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!po || po.status !== approval.from) throw new MakerPoStateConflict();

        // The approval re-freezes current order data and stamps the digest it
        // approved: a voided snapshot can only come back through this door.
        // P2 decision: the seven PO row is share-locked before its quantity is
        // frozen, so an order-facts write (which takes it FOR UPDATE and then
        // checks for an approved paper) cannot slip in between.
        if (order.sevenPurchaseOrderId) {
          await tx.select({ id: sevenPurchaseOrders.id }).from(sevenPurchaseOrders)
            .where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).for('share');
        }
        const parts = await loadMakerPoSnapshotParts(tx, po.filmSupplyOrderId);
        // P4 server2 review2 M-1: the evidence set is read here, after the film
        // order row lock (approval record / revoke take the same lock), so a
        // revoke or re-approval committed after the card was read moves the
        // digest and is refused as MAKER_PO_SNAPSHOT_CHANGED below.
        const approvalEvidence = await loadMakerPoApprovalEvidence(tx, po.filmSupplyOrderId);
        const snapshot = rebuildMakerPoSnapshot(parts, po.snapshot as MakerPoSnapshot, 'freeze', approvalEvidence);
        const snapshotSha256 = computeMakerPoSnapshotSha256(snapshot);
        if (expectedSnapshotSha256 !== null && expectedSnapshotSha256 !== snapshotSha256) {
          throw new MakerPoSnapshotChangedUnderLock(expectedSnapshotSha256, snapshotSha256);
        }
        // P4 H4① (conductor decision): 金額 and 希望納期 are required at the
        // representative's approval. Decided once, here, on the snapshot being
        // frozen and the order row this transaction holds locked — after every
        // earlier refusal (payment gate, snapshot pin …), so their order and
        // codes are unchanged, and so a date cleared while the request waited
        // cannot be approved over.
        const lockedFactsGate = evaluateCeoApprovalFacts({
          amounts: snapshot.amounts,
          requestedDeliveryDate: lockedOrder.requestedDeliveryDate
        });
        if (!lockedFactsGate.ok) throw new CeoApprovalFactsMissingUnderLock(lockedFactsGate);

        const updated = await tx.update(makerPurchaseOrders).set({
          snapshot,
          snapshotSha256,
          status: 'APPROVED_FOR_MANUAL_SEND' as const,
          ceoApprovedByUserId: user.id,
          ceoApprovedAt: now,
          updatedAt: now
        }).where(and(
          eq(makerPurchaseOrders.id, poId),
          eq(makerPurchaseOrders.status, po.status)
        )).returning({ id: makerPurchaseOrders.id });
        if (updated.length === 0) throw new MakerPoStateConflict();

        const approvalEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'CEO_APPROVED' as const,
          verificationStatus: 'UNVERIFIED' as const,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(approvalEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_CEO_APPROVED',
          entityType: 'maker_po_event',
          entityId: approvalEvent.id,
          beforeState: { status: po.status, snapshotSha256: po.snapshotSha256 },
          afterState: {
            status: 'APPROVED_FOR_MANUAL_SEND',
            snapshotSha256,
            approvedByUserId: user.id,
            // M7-SEC3 FIX 3: the approval audit names the G6 result it approved
            // under, so the paper trail shows the payment gate was open.
            paymentGate: {
              applicable: true,
              satisfied: true,
              paymentTerms: lockedPaymentGate.paymentTerms,
              gatedOn: lockedPaymentGate.gatedOn
            }
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:ceo_approve', makerPurchaseOrderId: poId }
        });
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_STATUS_CHANGED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: po.status },
          afterState: { status: 'APPROVED_FOR_MANUAL_SEND', snapshotSha256, approvedPaymentTerms: lockedPaymentGate.paymentTerms },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:ceo_approve', expectedPaymentTerms }
        });

        // The film supply order chain mirrors the maker PO when the transition
        // is legal there; exception states (change review, hold) are left alone.
        await mirrorMakerPoFilmOrderTransition(tx, {
          projectId: order.projectId,
          actorUserId: user.id,
          filmSupplyOrderId: po.filmSupplyOrderId,
          expectedStatus: order.status,
          nextStatus: 'APPROVED_FOR_MANUAL_SEND',
          operation: 'maker_po:ceo_approve',
          reason: 'maker_po_approved',
          occurredAt: now
        });

        return {
          purchaseOrder: buildMakerPoViewForRole(user.role, {
            id: poId,
            filmSupplyOrderId: po.filmSupplyOrderId,
            snapshot,
            snapshotSha256,
            status: 'APPROVED_FOR_MANUAL_SEND',
            ceoApprovedByUserId: user.id,
            ceoApprovedAt: now,
            createdByUserId: po.createdByUserId,
            createdAt: po.createdAt,
            updatedAt: now
          }),
          approvalEvent,
          approvedPaymentTerms: lockedPaymentGate.paymentTerms
        };
      });
      return context.json(outcome, 200);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoSnapshotChangedUnderLock) {
        return context.json({
          error: '承認画面を開いた後に発注書の内容（明細・版）が変わりました。最新の内容を確認してから、もう一度承認してください',
          code: 'MAKER_PO_SNAPSHOT_CHANGED',
          expectedSnapshotSha256: error.expected,
          snapshotSha256: error.current
        }, 409);
      }
      if (error instanceof PaymentTermsChangedUnderLock) {
        return context.json({
          error: '承認画面を開いた後に支払条件が変更されました。最新の支払条件を確認してから、もう一度承認してください',
          code: 'PAYMENT_TERMS_CHANGED',
          expectedPaymentTerms: error.expected,
          paymentTerms: error.current
        }, 409);
      }
      if (error instanceof CeoApprovalFactsMissingUnderLock) {
        return context.json({ error: error.gate.message, code: error.gate.code, missing: error.gate.missing }, 422);
      }
      if (error instanceof PaymentGateClosedUnderLock) {
        const closed = evaluatePaymentGate({ paymentTerms: error.paymentTerms });
        return context.json({
          error: closed.ok ? '支払条件がすでに変わっています' : closed.message,
          code: 'PAYMENT_GATE_UNSATISFIED',
          paymentTerms: error.paymentTerms
        }, 422);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // ------------------------------------------------ P1 R24: the representative's
  // approval card. One answer carries every fact the approval certifies: the
  // snapshot this approval would freeze (re-computed from current order data,
  // exactly as the approval endpoint does under its lock) and its digest, the
  // approved artwork per design, each organization's approval with the issuer
  // of its evidence, the seven PO, the recipient and the amount. `blockers`
  // are decided by the same functions the approval endpoint runs; the card
  // never guesses on its own. Admin only: the amount is in it.
  app.get('/api/maker-purchase-orders/:poId/approval-card', async (context) => {
    // P4 server2 review2 L-1: amounts, uploader names and From addresses are never kept by a browser or a shared proxy (every answer).
    context.header('Cache-Control', 'private, no-store');
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [po] = await db.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!po || po.deletedAt) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, po.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'ceo_approve', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '代表者のみ承認できます', code: 'CEO_ONLY' }, 403);

    const [project] = await db.select({ id: projects.id, code: projects.code, name: projects.name })
      .from(projects).where(eq(projects.id, order.projectId)).limit(1);
    const stored = po.snapshot as MakerPoSnapshot;
    const parts = await loadMakerPoSnapshotParts(db, order.id);
    // P4 server2 review2 M-1: the hash the card hands out covers the approval
    // evidence set it shows (same loader as the approval itself).
    const preview = rebuildMakerPoSnapshot(parts, stored, 'freeze', await loadMakerPoApprovalEvidence(db, order.id));
    const approvalSnapshotSha256 = computeMakerPoSnapshotSha256(preview);
    const numbers = await loadMakerPoDisplayNumbers(db, [po.id]);

    const approvalContext = await loadApprovalContext(order.id);
    const gate = deriveOrderApprovalGate(approvalContext.revisions, approvalContext.events, approvalContext.verifications);
    const integrity = await approvalEvidenceIntegrity(approvalContext.events);

    // Evidence and artwork file facts, in two reads.
    const eventIds = gate.designs.flatMap((design) => [design.customer.latestEventId, design.seven.latestEventId])
      .filter((id): id is string => typeof id === 'string');
    const events = approvalContext.events.filter((event) => eventIds.includes(event.id));
    const evidenceVersionIds = events.map((event) => event.evidenceDocumentVersionId).filter((id): id is string => typeof id === 'string');
    const evidenceRows = evidenceVersionIds.length === 0 ? [] : await db.select({
      versionId: documentVersions.id,
      sha256: documentVersions.sha256,
      filename: documents.originalFilename,
      issuerEntity: documents.issuerEntity,
      // P4 server2: who uploaded the file and when (display only: id and display name).
      uploadedAt: documentVersions.createdAt,
      uploaderId: documentVersions.createdByUserId,
      uploaderName: users.displayName
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .leftJoin(users, eq(users.id, documentVersions.createdByUserId))
      .where(inArray(documentVersions.id, evidenceVersionIds));
    const evidenceByVersion = new Map(evidenceRows.map((row) => [row.versionId, row]));
    const eventRows = eventIds.length === 0 ? [] : await db.select({
      id: artworkApprovalEvents.id,
      recordedByUserId: artworkApprovalEvents.recordedByUserId,
      evidenceSource: artworkApprovalEvents.evidenceSource,
      recorderName: users.displayName
    }).from(artworkApprovalEvents)
      .leftJoin(users, eq(users.id, artworkApprovalEvents.recordedByUserId))
      .where(inArray(artworkApprovalEvents.id, eventIds));
    const eventRowById = new Map(eventRows.map((row) => [row.id, row]));
    const revisionIds = gate.designs.map((design) => design.currentRevisionId);
    const revisionFiles = revisionIds.length === 0 ? [] : await db.select({
      revisionId: artworkRevisions.id,
      versionId: artworkRevisions.fileDocumentVersionId,
      filename: documents.originalFilename
    }).from(artworkRevisions)
      .innerJoin(documentVersions, eq(documentVersions.id, artworkRevisions.fileDocumentVersionId))
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(inArray(artworkRevisions.id, revisionIds));
    const revisionFileById = new Map(revisionFiles.map((row) => [row.revisionId, row]));

    const organizationCard = async (state: typeof gate.designs[number]['customer']) => {
      const event = state.latestEventId ? approvalContext.events.find((candidate) => candidate.id === state.latestEventId) : undefined;
      const cardState = state.valid
        ? 'approved'
        : state.revoked
          ? 'revoked'
          : state.pendingEvidenceIdentifier
            ? (state.manualVerification?.result === 'rejected' ? 'rejected' : 'pending_manual_verification')
            : 'missing';
      if (!event) return { state: cardState, approvalEventId: null, evidence: null };
      const evidence = event.evidenceDocumentVersionId ? evidenceByVersion.get(event.evidenceDocumentVersionId) : undefined;
      const facts = event.evidenceDocumentVersionId
        ? await loadApprovalEvidenceIssuerFacts(event.id, event.evidenceDocumentVersionId)
        : { issuerEntity: null, sharedEvidenceException: null, senderDomainCheck: null };
      const expectedIssuerEntity = APPROVAL_ORGANIZATION_ISSUER[state.organization];
      const issuerEntity = facts.issuerEntity ?? evidence?.issuerEntity ?? null;
      const issuerMatchesOrganization = issuerEntity === expectedIssuerEntity;
      // P4 server2 (p4-web2b review M-1): the sender check stored with this
      // approval and the server's wording for it, so the card never reads
      // 「申告どおり」 for a mail from a foreign domain. Display and warning only.
      const senderDomainCheck = facts.senderDomainCheck;
      const eventIntegrity = integrity.get(event.id);
      const sameContentEventId = eventIntegrity?.sameContentEventId
        ?? [...integrity.entries()].find(([, other]) => other.sameContentEventId === event.id)?.[0]
        ?? null;
      const row = eventRowById.get(event.id);
      return {
        state: cardState,
        approvalEventId: event.id,
        decision: event.decision,
        eventTime: event.eventTime,
        recordedAt: event.recordedAt,
        recordedBy: row ? { id: row.recordedByUserId, displayName: row.recorderName ?? null } : null,
        evidence: {
          documentVersionId: event.evidenceDocumentVersionId ?? null,
          filename: evidence?.filename ?? null,
          sha256: evidence?.sha256 ?? null,
          issuerEntity,
          expectedIssuerEntity,
          issuerMatchesOrganization,
          uploadedAt: evidence?.uploadedAt ?? null,
          uploadedBy: evidence?.uploaderId ? { id: evidence.uploaderId, displayName: evidence.uploaderName ?? null } : null,
          // One helper for the card and the gate (round 7): fromAddress, senderDomainCheck,
          // senderVerdict, declarationLine, warnings.
          ...approvalEvidenceSenderFacts({ issuerMatchesOrganization, sharedEvidence: facts.sharedEvidenceException !== null, senderDomainCheck }),
          evidenceSource: row?.evidenceSource ?? null,
          identifierStatus: event.evidenceIdentifierStatus ?? null,
          manualVerification: state.manualVerification,
          sharedEvidenceException: facts.sharedEvidenceException,
          sameContentUsedByOtherOrganization: sameContentEventId !== null
        }
      };
    };
    const designs = [];
    for (const design of gate.designs) {
      designs.push({
        designKey: design.designKey,
        currentRevisionNo: design.currentRevisionNo,
        currentRevisionId: design.currentRevisionId,
        fileSha256: design.fileSha256,
        dualApproved: design.dualApproved,
        organizations: {
          customer: await organizationCard(design.customer),
          seven: await organizationCard(design.seven)
        }
      });
    }

    const [sevenPo] = order.sevenPurchaseOrderId
      ? await db.select({
        id: sevenPurchaseOrders.id,
        poNumber: sevenPurchaseOrders.poNumber,
        officialRegisteredAt: sevenPurchaseOrders.officialRegisteredAt,
        verificationStatus: sevenPurchaseOrders.verificationStatus
      }).from(sevenPurchaseOrders).where(eq(sevenPurchaseOrders.id, order.sevenPurchaseOrderId)).limit(1)
      : [];
    const [masterRecipient] = typeof preview.recipient.address === 'string'
      ? await db.select({ id: makerRecipientAddresses.id }).from(makerRecipientAddresses)
        .innerJoin(projects, eq(projects.makerAccountId, makerRecipientAddresses.accountId))
        .innerJoin(accounts, eq(accounts.id, makerRecipientAddresses.accountId))
        .where(and(
          // Review L-7: the same conditions as the create path (loadUsableMakerRecipientAddress).
          eq(projects.id, order.projectId),
          eq(makerRecipientAddresses.isActive, true),
          eq(accounts.role, 'maker'),
          eq(accounts.isActive, true),
          isNull(accounts.deletedAt),
          eq(makerRecipientAddresses.email, preview.recipient.address.trim().toLowerCase())
        )).limit(1)
      : [];
    const recipientInMaster = masterRecipient !== undefined;
    const [sevenPoFacts] = sevenPo
      ? await db.select().from(sevenPoOrderFacts).where(eq(sevenPoOrderFacts.sevenPurchaseOrderId, sevenPo.id)).limit(1)
      : [];
    const [creator] = await db.select({ id: users.id, displayName: users.displayName })
      .from(users).where(eq(users.id, po.createdByUserId)).limit(1);

    // The same decisions the approval endpoint makes, in its order.
    const blockers: Array<{ code: string; message: string }> = [];
    const poStatus = validateMakerPoStatus(po.status);
    const approvalCheck = poStatus.ok ? evaluateMakerPoApproval(poStatus.value) : null;
    if (String(order.status) === 'CANCELLED') {
      blockers.push({ code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED', message: '取消終了した発注のメーカー発注書は操作できません' });
    } else if (isFrozenFilmOrderStatus(order.status)) {
      blockers.push({ code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED', message: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください' });
    }
    if (!approvalCheck || !approvalCheck.ok) {
      blockers.push({ code: 'MAKER_PO_TRANSITION_BLOCKED', message: 'このメーカー発注書は代表承認できる状態ではありません' });
    }
    const paymentGate = evaluatePaymentGate({ paymentTerms: order.paymentTerms });
    if (!paymentGate.ok) blockers.push({ code: paymentGate.code, message: paymentGate.message });
    // P4 H4①: one blocker per missing fact (金額, 希望納期), same rule as the endpoint.
    blockers.push(...ceoApprovalFactBlockers(preview.amounts, order.requestedDeliveryDate));
    if (!gate.dualApproved) blockers.push({ code: 'DUAL_APPROVAL_REQUIRED', message: '全デザインの両組織承認が必要です' });
    const recipientCheck = validateMakerPoRecipientAddress(stored?.recipient?.address);
    if (!recipientCheck.ok) {
      blockers.push({
        code: 'RECIPIENT_ADDRESS_INVALID',
        message: 'このメーカー発注書の送信先がメールアドレスではないため承認できません。発注書を取り消し、送信先メールアドレスを入力して作り直してください'
      });
    }
    const warnings: Array<{ code: string; message: string }> = [];
    if (!preview.amounts) {
      warnings.push({ code: 'MAKER_PO_AMOUNT_MISSING', message: 'メーカー発注書に金額が記載されていません。担当者に金額の入力を依頼してください' });
    }
    // The drift warning is about order data (明細・版) only: the evidence set is
    // not part of a paper created before its approval, so it is left out of
    // both sides here (P4 server2 review2 M-1).
    // A stored paper without the set is compared with its stored digest exactly as before.
    const snapshotDrifted = computeMakerPoSnapshotSha256(makerPoSnapshotWithoutApprovalEvidence(preview))
      !== (stored.approvalEvidence === undefined
        ? po.snapshotSha256
        : computeMakerPoSnapshotSha256(makerPoSnapshotWithoutApprovalEvidence(stored)));
    if (snapshotDrifted) {
      warnings.push({ code: 'MAKER_PO_SNAPSHOT_DRIFTED', message: '発注書の作成後に明細または版が変わりました。承認すると最新の内容で確定します' });
    }
    const paymentTerms = normalizePaymentTerms(order.paymentTerms);

    return context.json({
      makerPurchaseOrder: {
        id: po.id,
        displayNumber: numbers.get(po.id) ?? null,
        status: po.status,
        createdAt: po.createdAt,
        createdBy: creator ? { id: creator.id, displayName: creator.displayName } : null,
        storedSnapshotSha256: po.snapshotSha256,
        approvalSnapshotSha256,
        snapshotDrifted
      },
      project: project ?? null,
      order: {
        id: order.id,
        code: order.code,
        status: order.status,
        statusLabel: FILM_SUPPLY_ORDER_STATUS_LABELS[order.status as FilmOrderStatus] ?? null,
        paymentTerms,
        paymentTermsLabel: PAYMENT_TERMS_LABELS_JA[paymentTerms],
        // P2 R30: 希望納期・納品予定日 (null = not recorded). Read from the order, not
        // frozen into the snapshot, so the approval hash rules stay as they are.
        requestedDeliveryDate: order.requestedDeliveryDate ?? null,
        plannedDeliveryDate: order.plannedDeliveryDate ?? null,
        // Security review L1: when the order (dates) last changed, so the card can
        // say the facts moved after it was drawn (they are not in the frozen hash).
        updatedAt: order.updatedAt
      },
      snapshot: {
        items: preview.items.map((item) => ({ ...item, quantityDisplay: formatQuantityDisplay(item.orderedQuantity, item.unit) })),
        artworkFiles: preview.specs.artworkFiles.map((file) => {
          const design = gate.designs.find((candidate) => candidate.designKey === file.designKey);
          const revisionFile = design ? revisionFileById.get(design.currentRevisionId) : undefined;
          return {
            ...file,
            fileDocumentVersionId: revisionFile?.versionId ?? null,
            filename: revisionFile?.filename ?? null,
            matchesApprovedRevision: design !== undefined
              && design.currentRevisionNo === file.revisionNo
              && design.fileSha256 === file.fileSha256
          };
        }),
        amounts: preview.amounts
          ? { ...preview.amounts, display: formatAmountDisplay(preview.amounts.currency, preview.amounts.totalAmount) }
          : null,
        recipient: {
          address: preview.recipient.address,
          isEmail: recipientCheck.ok,
          // Security review L2: whether the address is an active master address of
          // this project's maker (a typed address is still allowed, but visible).
          inMakerMaster: recipientInMaster
        },
        sevenPoNumber: preview.order.sevenPoNumber
      },
      // P2 R30: the セブン化学発注書 quantity and amount (this card is admin-only).
      sevenPurchaseOrder: sevenPo
        ? { ...sevenPo, orderFacts: orderFactsViewForRole('admin', sevenPo.id, sevenPoFacts) }
        : null,
      approvals: {
        dualApproved: gate.dualApproved,
        missingApprovals: gate.missingApprovals,
        designs
      },
      blockers,
      warnings,
      canApprove: blockers.length === 0,
      canReturn: po.status === 'DRAFT',
      approveRequest: {
        method: 'POST',
        path: `/api/maker-purchase-orders/${po.id}/ceo-approval`,
        body: { expectedPaymentTerms: paymentTerms, expectedSnapshotSha256: approvalSnapshotSha256 }
      }
    });
  });

  // P1 R24: 差し戻す. The representative sends an unapproved paper back to
  // the staff with a reason. The draft is retired with the same records as a
  // cancellation of unapproved paper (status CANCELLED, MAKER_PO_CANCELLED
  // event), plus one MAKER_PO_RETURNED audit row carrying the reason; the order
  // stays at its ordering step so the staff can correct it and freeze new paper.
  // Only a DRAFT can be returned: approved paper has its own cancellation flow.
  app.post('/api/maker-purchase-orders/:poId/return', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [existing] = await db.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing || existing.deletedAt) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    // The same never-delegated decision as the approval it replaces.
    const decision = canPerform(toActor(user), 'ceo_approve', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '代表者のみ差し戻しできます', code: 'CEO_ONLY' }, 403);

    const body = await context.req.json().catch(() => null) as { reason?: unknown } | null;
    const contextRefusal = projectContextRefusal(body, order.projectId);
    if (contextRefusal) return context.json(contextRefusal, 409);
    const reasonCheck = normalizeRequiredReason(body?.reason);
    if (!reasonCheck.ok) {
      return context.json({
        error: reasonCheck.tooLong
          ? `差し戻しの理由は${REASON_MAX_LENGTH}文字以下にしてください`
          : '差し戻しの理由を入力してください',
        code: reasonCheck.tooLong ? 'MAKER_PO_RETURN_REASON_TOO_LONG' : 'MAKER_PO_RETURN_REASON_REQUIRED'
      }, 422);
    }
    if (existing.status !== 'DRAFT') {
      return context.json({
        error: '差し戻しできるのは代表承認前のメーカー発注書だけです。承認済みの発注書は取消の手順を使ってください',
        code: 'MAKER_PO_RETURN_ONLY_DRAFT',
        from: existing.status
      }, 422);
    }

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Order lock first, paper lock second (the maker-PO lock order).
        const [lockedOrder] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1).for('update');
        if (!lockedOrder || lockedOrder.deletedAt) throw new MakerPoStateConflict();
        const [lockedPaper] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!lockedPaper || lockedPaper.status !== 'DRAFT' || lockedPaper.ceoApprovedAt !== null) {
          throw new MakerPoStateConflict();
        }
        const updated = await tx.update(makerPurchaseOrders)
          .set({ status: 'CANCELLED' as const, updatedAt: now })
          .where(and(eq(makerPurchaseOrders.id, poId), eq(makerPurchaseOrders.status, 'DRAFT')))
          .returning({ id: makerPurchaseOrders.id });
        if (updated.length === 0) throw new MakerPoStateConflict();
        const cancelEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'MAKER_PO_CANCELLED' as const,
          verificationStatus: 'UNVERIFIED' as const,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(cancelEvent);
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_CANCELLED',
          entityType: 'maker_po_event',
          entityId: cancelEvent.id,
          beforeState: { status: 'DRAFT' },
          afterState: {
            status: 'CANCELLED',
            note: reasonCheck.text,
            cancellationKind: 'returned_before_ceo_approval',
            verifiedSend: false,
            newMakerPoRequiresCancellationAcknowledgement: false,
            rowsDeleted: false,
            replacementStep: 'correct_then_create_new_maker_po'
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:return', makerPurchaseOrderId: poId }
        });
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_STATUS_CHANGED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: 'DRAFT' },
          afterState: { status: 'CANCELLED' },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:return' }
        });
        const returnAuditId = uuidv7(new Date(now.getTime() + 1));
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: returnAuditId,
          actorUserId: user.id,
          action: 'MAKER_PO_RETURNED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: 'DRAFT', snapshotSha256: lockedPaper.snapshotSha256 },
          afterState: {
            status: 'CANCELLED',
            reason: reasonCheck.text,
            returnedToUserId: lockedPaper.createdByUserId,
            filmSupplyOrderId: lockedOrder.id,
            orderStatus: lockedOrder.status
          },
          occurredAt: new Date(now.getTime() + 1),
          requestMetadata: { operation: 'maker_po:return', makerPurchaseOrderId: poId }
        });
        return { returnAuditId };
      });
      const numbers = await loadMakerPoDisplayNumbers(db, [poId]);
      return context.json({
        status: 'CANCELLED',
        returned: true,
        makerPurchaseOrderId: poId,
        displayNumber: numbers.get(poId) ?? null,
        reason: reasonCheck.text,
        auditEventId: outcome.returnAuditId
      }, 200);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {
        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // ------------------------------------------- P1 R25: the representative's
  // queue. Every task only the representative can do, across all projects, in
  // one answer with the facts and a deep link — read with dedicated queries
  // (no replay of 30×500 audit events). Admin only: amounts are in it.
  app.get('/api/representative-queue', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    if (!canPerform(toActor(user), 'ceo_approve', 'F1').allowed) {
      return context.json({ error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' }, 403);
    }
    const requestedLimit = Number(context.req.query('limit') ?? '100');
    const limit = Number.isInteger(requestedLimit) && requestedLimit > 0 ? Math.min(requestedLimit, 500) : 100;
    let truncated = false;
    const capped = <T,>(rows: T[]): T[] => {
      if (rows.length > limit) {
        truncated = true;
        return rows.slice(0, limit);
      }
      return rows;
    };

    type QueueProject = { id: string; code: string; name: string };
    // P4 M18: 希望納期・納品予定日 on every queue order (YYYY-MM-DD or null).
    type QueueOrder = {
      id: string; code: string; status: string; paymentTerms: string;
      requestedDeliveryDate: string | null; plannedDeliveryDate: string | null;
    };
    const projectOf = (row: { projectId: string; projectCode: string; projectName: string }): QueueProject => (
      { id: row.projectId, code: row.projectCode, name: row.projectName }
    );
    const orderOf = (row: {
      orderId: string; orderCode: string; orderStatus: string; paymentTerms: string | null;
      requestedDeliveryDate: string | null; plannedDeliveryDate: string | null;
    }): QueueOrder => ({
      id: row.orderId,
      code: row.orderCode,
      status: row.orderStatus,
      paymentTerms: normalizePaymentTerms(row.paymentTerms),
      requestedDeliveryDate: row.requestedDeliveryDate ?? null,
      plannedDeliveryDate: row.plannedDeliveryDate ?? null
    });
    const orderColumns = {
      orderId: filmSupplyOrders.id,
      orderCode: filmSupplyOrders.code,
      orderStatus: sql<string>`${filmSupplyOrders.status}::text`,
      paymentTerms: filmSupplyOrders.paymentTerms,
      requestedDeliveryDate: filmSupplyOrders.requestedDeliveryDate,
      plannedDeliveryDate: filmSupplyOrders.plannedDeliveryDate,
      orderUpdatedAt: filmSupplyOrders.updatedAt,
      holdReason: filmSupplyOrders.holdReason,
      projectId: projects.id,
      projectCode: projects.code,
      projectName: projects.name
    };
    const liveOrder = and(isNull(filmSupplyOrders.deletedAt), sql`${filmSupplyOrders.status}::text <> 'CANCELLED'`, isNull(projects.deletedAt));
    const link = (step: string, row: { projectCode: string; orderCode: string; projectId: string; orderId: string },
      extra: Record<string, unknown>) => ({ step, projectCode: row.projectCode, orderCode: row.orderCode, projectId: row.projectId, orderId: row.orderId, ...extra });
    const amountsOf = (snapshot: unknown) => {
      const amounts = (snapshot as MakerPoSnapshot | null)?.amounts ?? null;
      return amounts ? { ...amounts, display: formatAmountDisplay(amounts.currency, amounts.totalAmount) } : null;
    };
    const items: Array<Record<string, unknown> & { waitingSince: Date | string | null; key: string; kind: string }> = [];
    // A raw SQL time comes back from the driver as text ("2026-11-10 03:00:00+00"); the answer carries every time as a Date (ISO).
    const asTime = (value: Date | string | null | undefined): Date | null => (value ? new Date(value) : null);

    // 1. 承認証跡の確認: the latest approval of a current revision, recorded as
    // pending manual verification, with no verification yet. One bounded query
    // (P1 review M8: no per-order context load), then one batch for the
    // shared-evidence exceptions.
    const pendingEvidenceRows = capped(await db.select({
      ...orderColumns,
      eventId: artworkApprovalEvents.id,
      organization: sql<string>`${artworkApprovalEvents.organization}::text`,
      eventRecordedAt: artworkApprovalEvents.recordedAt,
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo,
      recorderId: users.id,
      recorderName: users.displayName,
      evidenceIssuerEntity: sql<string | null>`(select d.issuer_entity::text from document_versions v join documents d on d.id = v.document_id where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      // P4 N4: what the representative's check card shows about the file.
      evidenceVersionId: artworkApprovalEvents.evidenceDocumentVersionId,
      evidenceFilename: sql<string | null>`(select v.original_filename from document_versions v where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      evidenceUploadedAt: sql<string | null>`(select v.created_at from document_versions v where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      evidenceUploaderId: sql<string | null>`(select v.created_by_user_id::text from document_versions v where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      evidenceUploaderName: sql<string | null>`(select u.display_name from document_versions v join users u on u.id = v.created_by_user_id where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      // Round 2 (p5-int review M-1): the same paper (same version or same bytes) was rejected before.
      previousRejection: sql<{ approvalEventId: string; matchedOn: string; verifierName: string; rejectedAt: string; reasonNote: string | null } | null>`(
        select json_build_object('approvalEventId', e3.id, 'verifierName', v3.verifier_name, 'rejectedAt', v3.recorded_at, 'reasonNote', v3.reason_note,
          'matchedOn', case when e3.evidence_document_version_id = ${artworkApprovalEvents.evidenceDocumentVersionId} then 'same_version' else 'same_content' end)
        from artwork_approval_events e3
        join document_versions d3 on d3.id = e3.evidence_document_version_id
        join lateral (select v.result, v.verifier_name, v.recorded_at, v.reason_note from evidence_manual_verifications v
          where v.approval_event_id = e3.id order by v.recorded_at desc, v.id desc limit 1) v3 on true
        where e3.artwork_revision_id = ${artworkApprovalEvents.artworkRevisionId} and e3.organization = ${artworkApprovalEvents.organization}
          and e3.decision::text = 'APPROVE' and e3.id <> ${artworkApprovalEvents.id}
          and (e3.recorded_at, e3.id) < (${artworkApprovalEvents.recordedAt}, ${artworkApprovalEvents.id})
          and v3.result = 'rejected'
          and (e3.evidence_document_version_id = ${artworkApprovalEvents.evidenceDocumentVersionId}
            or d3.sha256 = (select d4.sha256 from document_versions d4 where d4.id = ${artworkApprovalEvents.evidenceDocumentVersionId}))
        order by e3.recorded_at desc, e3.id desc limit 1)`
    }).from(artworkApprovalEvents)
      .innerJoin(artworkRevisions, eq(artworkRevisions.id, artworkApprovalEvents.artworkRevisionId))
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, artworkRevisions.filmSupplyOrderId))
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .leftJoin(users, eq(users.id, artworkApprovalEvents.recordedByUserId))
      .where(and(
        eq(artworkApprovalEvents.evidenceIdentifierStatus, 'pending_manual_verification'),
        eq(artworkApprovalEvents.decision, 'APPROVE'),
        sql`not exists (select 1 from evidence_manual_verifications v where v.approval_event_id = ${artworkApprovalEvents.id})`,
        sql`${artworkRevisions.revisionNo} = (select max(r2.revision_no) from artwork_revisions r2 where r2.film_supply_order_id = ${artworkRevisions.filmSupplyOrderId} and r2.design_key = ${artworkRevisions.designKey})`,
        sql`not exists (select 1 from artwork_approval_events e2 where e2.artwork_revision_id = ${artworkApprovalEvents.artworkRevisionId} and e2.organization = ${artworkApprovalEvents.organization} and (e2.recorded_at, e2.id) > (${artworkApprovalEvents.recordedAt}, ${artworkApprovalEvents.id}))`,
        liveOrder
      ))
      .orderBy(asc(artworkApprovalEvents.recordedAt), asc(artworkApprovalEvents.id))
      .limit(limit + 1));
    const exceptionRows = pendingEvidenceRows.length === 0 ? [] : await db.select({
      entityId: auditEvents.entityId,
      reason: sql<string | null>`${auditEvents.afterState} -> 'sharedEvidenceException' ->> 'reason'`,
      // P4 N4: recorded with the approval (null for approvals recorded before P4).
      senderDomainCheck: sql<EvidenceSenderDomainCheck | null>`${auditEvents.afterState} -> 'senderDomainCheck'`
    }).from(auditEvents)
      .where(and(
        eq(auditEvents.entityType, 'artwork_approval_event'),
        eq(auditEvents.action, 'ARTWORK_APPROVAL_RECORDED'),
        inArray(auditEvents.entityId, pendingEvidenceRows.map((row) => row.eventId))
      ));
    const exceptionByEvent = new Map(exceptionRows.filter((row) => row.reason).map((row) => [row.entityId, { reason: row.reason! }]));
    const senderDomainByEvent = new Map(exceptionRows.filter((row) => row.senderDomainCheck).map((row) => [row.entityId, row.senderDomainCheck!]));
    for (const row of pendingEvidenceRows) {
      const organization = row.organization as ApprovalOrganization;
      const expectedIssuerEntity = APPROVAL_ORGANIZATION_ISSUER[organization];
      const sharedEvidenceException = exceptionByEvent.get(row.eventId) ?? null;
      const senderDomainCheck = senderDomainByEvent.get(row.eventId) ?? null;
      items.push({
        key: `approval_evidence_verification:${row.eventId}`,
        kind: 'approval_evidence_verification',
        label: '承認証跡の確認',
        // P4 N11/M13: which organization and design this row is about, so two
        // rows of one order (顧客 / セブン化学, 表面 / 裏面) can be told apart.
        organization,
        designKey: row.designKey,
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: null,
        subjectId: row.eventId,
        waitingSince: row.eventRecordedAt,
        requestedBy: row.recorderId ? { id: row.recorderId, displayName: row.recorderName } : null,
        detail: {
          designKey: row.designKey,
          revisionNo: row.revisionNo,
          organization,
          evidenceIssuerEntity: row.evidenceIssuerEntity,
          expectedIssuerEntity,
          issuerMatchesOrganization: row.evidenceIssuerEntity === expectedIssuerEntity,
          sharedEvidenceException,
          confirmable: row.evidenceIssuerEntity === expectedIssuerEntity || sharedEvidenceException !== null,
          // P4 N4: the file, who uploaded it and — for an EML — its From check.
          // `confirmable` does not change; N4(b): a mismatch is why the row is here.
          evidence: {
            documentVersionId: row.evidenceVersionId,
            filename: row.evidenceFilename,
            uploadedAt: row.evidenceUploadedAt,
            uploadedBy: row.evidenceUploaderId ? { id: row.evidenceUploaderId, displayName: row.evidenceUploaderName } : null,
            fromAddress: senderDomainCheck?.fromAddress ?? null,
            senderDomainCheck
          },
          warnings: (() => {
            const warning = evidenceSenderDomainWarning(senderDomainCheck);
            return warning ? [warning] : [];
          })(),
          manualCheckReason: senderManualCheckReason(senderDomainCheck),
          // Round 2 (M-1): 「前回却下した書類と同じ内容です」 — this queue is the representative's (admin only).
          previouslyRejected: row.previousRejection ?? null
        },
        // N4(b): the queue's one-line reason (「差出人のドメインが登録先と違います」), when it is the sender.
        ...(senderManualCheckReason(senderDomainCheck)
          ? { reason: senderManualCheckReason(senderDomainCheck)! }
          : {}),
        deepLink: link('approval', row, {
          subjectId: row.eventId,
          action: { method: 'POST', path: `/api/artwork-approval-events/${row.eventId}/verification` }
        })
      });
    }

    // 2. 送信の確認: a send evidence waiting for the manual verification.
    const pendingSends = capped(await db.select({
      ...orderColumns,
      eventId: makerPoEvents.id,
      recordedAt: makerPoEvents.recordedAt,
      sentAt: makerPoEvents.sentAt,
      verificationNote: makerPoEvents.verificationNote,
      recorderId: users.id,
      recorderName: users.displayName,
      poId: makerPurchaseOrders.id,
      poStatus: sql<string>`${makerPurchaseOrders.status}::text`,
      poSnapshot: makerPurchaseOrders.snapshot
    }).from(makerPoEvents)
      .innerJoin(makerPurchaseOrders, eq(makerPurchaseOrders.id, makerPoEvents.makerPurchaseOrderId))
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, makerPurchaseOrders.filmSupplyOrderId))
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .leftJoin(users, eq(users.id, makerPoEvents.recordedByUserId))
      .where(and(
        eq(makerPoEvents.eventType, 'SEND_EVIDENCE_REGISTERED'),
        eq(makerPoEvents.verificationStatus, 'PENDING_MANUAL_VERIFICATION'),
        ne(makerPurchaseOrders.status, 'CANCELLED'),
        isNull(makerPurchaseOrders.deletedAt),
        sql`not exists (select 1 from maker_po_send_manual_verifications v where v.maker_po_event_id = ${makerPoEvents.id})`,
        liveOrder
      ))
      .orderBy(makerPoEvents.recordedAt)
      .limit(limit + 1));

    // 3–5. maker paper: DRAFT (代表承認), sent (最終受入), cancelled after a
    // proven send and not acknowledged (取消確認). One query per kind, the
    // condition in SQL and limit+1 rows (P1 review M8: every CANCELLED paper
    // ever written is no longer read).
    const paperColumns = {
      ...orderColumns,
      poId: makerPurchaseOrders.id,
      poStatus: sql<string>`${makerPurchaseOrders.status}::text`,
      poSnapshot: makerPurchaseOrders.snapshot,
      poCreatedAt: makerPurchaseOrders.createdAt,
      poUpdatedAt: makerPurchaseOrders.updatedAt,
      creatorId: users.id,
      creatorName: users.displayName,
      provisionalAt: sql<Date | null>`(select max(e.recorded_at) from maker_po_events e where e.maker_purchase_order_id = ${makerPurchaseOrders.id} and e.provisional = true)`,
      // "Waiting since" of the paper kinds is the time of the RECORD that put the paper into the waiting state (never the
      // paper row's updated_at, which moves with any later edit); null when no such record exists (old data).
      // Sent: the newest proven send (an EML check that passed, or a confirmed manual verification).
      sentAt: sql<Date | null>`greatest(
        (select max(e.recorded_at) from maker_po_events e where e.maker_purchase_order_id = ${makerPurchaseOrders.id} and e.event_type = 'SEND_EVIDENCE_REGISTERED' and e.verification_status = 'VERIFIED'),
        (select max(v.recorded_at) from maker_po_send_manual_verifications v where v.maker_purchase_order_id = ${makerPurchaseOrders.id} and v.result = 'confirmed'))`,
      // Cancelled: the record of the cancellation.
      cancelledAt: sql<Date | null>`(select max(e.recorded_at) from maker_po_events e where e.maker_purchase_order_id = ${makerPurchaseOrders.id} and e.event_type = 'MAKER_PO_CANCELLED')`
    };
    const provenSendSql = sql`(exists (select 1 from maker_po_events e where e.maker_purchase_order_id = ${makerPurchaseOrders.id} and e.event_type = 'SEND_EVIDENCE_REGISTERED' and e.verification_status = 'VERIFIED') or exists (select 1 from maker_po_send_manual_verifications v where v.maker_purchase_order_id = ${makerPurchaseOrders.id} and v.result = 'confirmed'))`;
    const papersWhere = async (condition: ReturnType<typeof and>) => capped(await db.select(paperColumns).from(makerPurchaseOrders)
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, makerPurchaseOrders.filmSupplyOrderId))
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .leftJoin(users, eq(users.id, makerPurchaseOrders.createdByUserId))
      .where(and(isNull(makerPurchaseOrders.deletedAt), liveOrder, condition))
      .orderBy(asc(makerPurchaseOrders.createdAt), asc(makerPurchaseOrders.id))
      .limit(limit + 1));
    const draftPapers = await papersWhere(and(eq(makerPurchaseOrders.status, 'DRAFT')));
    const sentPapers = await papersWhere(and(eq(makerPurchaseOrders.status, 'MAKER_PO_SENT_MANUALLY')));
    const unacknowledgedCancels = await papersWhere(and(
      eq(makerPurchaseOrders.status, 'CANCELLED'),
      provenSendSql,
      sql`not exists (select 1 from maker_po_events e where e.maker_purchase_order_id = ${makerPurchaseOrders.id} and e.event_type = 'MAKER_CANCELLATION_ACKNOWLEDGED')`
    ));

    const numbers = await loadMakerPoDisplayNumbers(db, [
      ...pendingSends.map((row) => row.poId),
      ...draftPapers.map((row) => row.poId),
      ...sentPapers.map((row) => row.poId),
      ...unacknowledgedCancels.map((row) => row.poId)
    ]);
    const paperOf = (row: { poId: string; poStatus: string; poSnapshot: unknown }) => ({
      id: row.poId,
      displayNumber: numbers.get(row.poId) ?? null,
      status: row.poStatus,
      amounts: amountsOf(row.poSnapshot)
    });

    for (const row of pendingSends) {
      items.push({
        key: `send_verification:${row.eventId}`,
        kind: 'send_verification',
        label: '送信の確認',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: paperOf(row),
        subjectId: row.eventId,
        waitingSince: row.recordedAt,
        requestedBy: row.recorderId ? { id: row.recorderId, displayName: row.recorderName } : null,
        detail: { sentAt: row.sentAt, verificationNote: row.verificationNote },
        deepLink: link('send', row, {
          makerPurchaseOrderId: row.poId,
          subjectId: row.eventId,
          action: { method: 'POST', path: `/api/maker-po-events/${row.eventId}/send-manual-verification` }
        })
      });
    }
    for (const row of draftPapers) {
      const paymentGate = evaluatePaymentGate({ paymentTerms: row.paymentTerms });
      const blockers = [
        ...(isFrozenFilmOrderStatus(row.orderStatus as FilmOrderStatus)
          ? [{ code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED', message: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください' }]
          : []),
        ...(paymentGate.ok ? [] : [{ code: paymentGate.code, message: paymentGate.message }]),
        // P4 H4①: the same 金額・希望納期 gate as the approval endpoint.
        ...ceoApprovalFactBlockers((row.poSnapshot as MakerPoSnapshot | null)?.amounts ?? null, row.requestedDeliveryDate)
      ];
      items.push({
        key: `maker_po_ceo_approval:${row.poId}`,
        kind: 'maker_po_ceo_approval',
        label: '代表承認',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: paperOf(row),
        subjectId: row.poId,
        waitingSince: row.poCreatedAt,
        requestedBy: row.creatorId ? { id: row.creatorId, displayName: row.creatorName } : null,
        detail: { blockers },
        deepLink: link('approval_card', row, {
          makerPurchaseOrderId: row.poId,
          subjectId: row.poId,
          card: { method: 'GET', path: `/api/maker-purchase-orders/${row.poId}/approval-card` },
          action: { method: 'POST', path: `/api/maker-purchase-orders/${row.poId}/ceo-approval` }
        })
      });
    }
    for (const row of sentPapers) {
      items.push({
        key: `maker_po_final_acceptance:${row.poId}`,
        kind: 'maker_po_final_acceptance',
        label: '最終受入',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: paperOf(row),
        subjectId: row.poId,
        waitingSince: asTime(row.provisionalAt ?? row.sentAt),
        requestedBy: null,
        detail: { provisionalAcceptanceRecorded: row.provisionalAt !== null, provisionalRecordedAt: row.provisionalAt },
        deepLink: link('acceptance', row, {
          makerPurchaseOrderId: row.poId,
          subjectId: row.poId,
          action: { method: 'POST', path: `/api/maker-purchase-orders/${row.poId}/accept-evidence` }
        })
      });
    }
    for (const row of unacknowledgedCancels) {
      items.push({
        key: `cancellation_acknowledgement:${row.poId}`,
        kind: 'cancellation_acknowledgement',
        label: '取消確認',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: paperOf(row),
        subjectId: row.poId,
        waitingSince: asTime(row.cancelledAt),
        requestedBy: null,
        detail: {},
        deepLink: link('cancellation_ack', row, {
          makerPurchaseOrderId: row.poId,
          subjectId: row.poId,
          action: { method: 'POST', path: `/api/maker-purchase-orders/${row.poId}/cancellation-acknowledgement` }
        })
      });
    }

    // 6–8. order states that wait for the representative. One bounded query
    // per kind (P1 review M8), the exception origins read in one batch.
    const ordersWhere = async <X extends Record<string, ReturnType<typeof sql>>>(condition: ReturnType<typeof and>, extra?: X) => capped(await db.select({ ...orderColumns, ...(extra ?? ({} as X)) }).from(filmSupplyOrders)
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .where(and(liveOrder, condition))
      .orderBy(asc(filmSupplyOrders.updatedAt), asc(filmSupplyOrders.id))
      .limit(limit + 1));
    // Waiting to create a maker paper since: the newest record that moved the order into MAKER_PO_READY — by a transition
    // (auto-advance, a paper cancelled back to the step) or by the order coming back from a hold (HOLD_RELEASED) or a
    // cancellation review (CANCELLATION_REVIEW_RESOLVED), each with its own audit action (its audit row),
    // or the newest cancellation of a paper of this order (a new paper is then needed) — whichever is later; null for old data.
    const readySince = sql<Date | null>`greatest(
      (select max(a.occurred_at) from audit_events a where a.entity_type = 'film_supply_order' and a.entity_id = ${filmSupplyOrders.id}::text
        and a.action in ('FILM_SUPPLY_ORDER_TRANSITIONED', 'FILM_SUPPLY_ORDER_HOLD_RELEASED', 'FILM_SUPPLY_ORDER_CANCELLATION_REVIEW_RESOLVED')
        and a.after_state ->> 'status' = 'MAKER_PO_READY'),
      (select max(e.recorded_at) from maker_po_events e join maker_purchase_orders m on m.id = e.maker_purchase_order_id
        where m.film_supply_order_id = ${filmSupplyOrders.id} and e.event_type = 'MAKER_PO_CANCELLED'))`;
    const creationOrders = await ordersWhere(and(
      sql`${filmSupplyOrders.status}::text = 'MAKER_PO_READY'`,
      sql`not exists (select 1 from maker_purchase_orders m where m.film_supply_order_id = ${filmSupplyOrders.id} and m.status <> 'CANCELLED' and m.deleted_at is null)`,
      sql`not exists (select 1 from maker_purchase_orders m where m.film_supply_order_id = ${filmSupplyOrders.id} and m.status = 'CANCELLED' and m.deleted_at is null
        and (exists (select 1 from maker_po_events e where e.maker_purchase_order_id = m.id and e.event_type = 'SEND_EVIDENCE_REGISTERED' and e.verification_status = 'VERIFIED')
          or exists (select 1 from maker_po_send_manual_verifications v where v.maker_purchase_order_id = m.id and v.result = 'confirmed'))
        and not exists (select 1 from maker_po_events e where e.maker_purchase_order_id = m.id and e.event_type = 'MAKER_CANCELLATION_ACKNOWLEDGED'))`
    ), { readySince });
    for (const row of creationOrders) {
      const paymentGate = evaluatePaymentGate({ paymentTerms: row.paymentTerms });
      items.push({
        key: `maker_po_creation:${row.orderId}`,
        kind: 'maker_po_creation',
        label: '発注書の作成',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: null,
        subjectId: row.orderId,
        waitingSince: asTime(row.readySince),
        requestedBy: null,
        detail: { blockers: paymentGate.ok ? [] : [{ code: paymentGate.code, message: paymentGate.message }] },
        deepLink: link('maker_po', row, {
          subjectId: row.orderId,
          action: { method: 'POST', path: `/api/film-supply-orders/${row.orderId}/maker-purchase-orders` }
        })
      });
    }
    // One read per state (two for the whole queue, whatever the number of orders): the newest audit row that moved
    // each order INTO the state. It gives the state the order left and WHEN it entered — the only honest "waiting
    // since" (the order row's updated_at moves with any later edit, and for old data without a trail row there is no
    // time at all: the queue then says none).
    const exceptionOrigins = async (status: 'ON_HOLD' | 'CANCELLATION_REVIEW', orderIds: string[]) => {
      const out = new Map<string, { origin: NormalFilmSupplyOrderState | null; enteredAt: Date | null }>();
      if (orderIds.length === 0) return out;
      const result = await db.execute(sql`
        select distinct on (entity_id) entity_id::text as entity_id, before_state ->> 'status' as origin, occurred_at as entered_at
        from audit_events
        where entity_type = 'film_supply_order' and action = 'FILM_SUPPLY_ORDER_TRANSITIONED'
          and after_state ->> 'status' = ${status}
          and entity_id in (${sql.join(orderIds.map((id) => sql`${id}`), sql`, `)})
        order by entity_id, occurred_at desc, id desc
      `);
      for (const row of (result as unknown as { rows: Array<{ entity_id: string; origin: string | null; entered_at: Date | string | null }> }).rows) {
        out.set(row.entity_id, {
          origin: filmSupplyOrderStateForValue(row.origin) ?? null,
          enteredAt: row.entered_at ? new Date(row.entered_at) : null
        });
      }
      return out;
    };
    for (const [status, kind, label, step, path] of [
      ['ON_HOLD', 'hold_release', '保留の解除', 'hold', 'hold-release'],
      ['CANCELLATION_REVIEW', 'cancellation_review', '取消レビュー', 'cancellation_review', 'cancellation-review-resolve']
    ] as const) {
      const rows = await ordersWhere(and(sql`${filmSupplyOrders.status}::text = ${status}`));
      const origins = await exceptionOrigins(status, rows.map((row) => row.orderId));
      for (const row of rows) {
        const entry = origins.get(row.orderId);
        const origin = entry?.origin ?? undefined;
        items.push({
          key: `${kind}:${row.orderId}`,
          kind,
          label,
          project: projectOf(row),
          order: orderOf(row),
          makerPurchaseOrder: null,
          subjectId: row.orderId,
          // The time the order ENTERED the state, from its audit row; null when the trail has none (old data).
          waitingSince: entry?.enteredAt ?? null,
          requestedBy: null,
          detail: {
            origin: origin ?? null,
            originLabel: origin ? FILM_SUPPLY_ORDER_STATUS_LABELS[origin] : null,
            ...(status === 'ON_HOLD' ? { holdReason: row.holdReason } : {})
          },
          deepLink: link(step, row, {
            subjectId: row.orderId,
            action: { method: 'POST', path: `/api/film-supply-orders/${row.orderId}/${path}` }
          })
        });
      }
    }

    // 9. P4 H14 (server side): 納品の確認 waiting for the representative. A
    // film delivery without a confirmation on a live order whose receipt
    // evidence (acceptance_evidence of that order) was uploaded by someone who
    // is not the representative: P-4 forbids that uploader to confirm on their
    // own evidence (SELF_VERIFICATION_FORBIDDEN), so the representative's
    // confirmation is the way forward. The action is the existing confirmation
    // endpoint (and, while the evidence is unverified, the document check).
    // No amounts: quantities only.
    const deliveryRows = capped(await db.select({
      ...orderColumns,
      deliveryId: filmDeliveries.id,
      deliverySequence: filmDeliveries.deliverySequence,
      deliveredAt: filmDeliveries.deliveredAt,
      deliveredQuantity: filmDeliveries.deliveredQuantity,
      unit: sql<string>`${filmDeliveries.unit}::text`,
      lineNumber: filmSupplyOrderLines.lineNumber,
      lineDescription: filmSupplyOrderLines.description
    }).from(filmDeliveries)
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, filmDeliveries.filmSupplyOrderId))
      .innerJoin(filmSupplyOrderLines, eq(filmSupplyOrderLines.id, filmDeliveries.filmSupplyOrderLineId))
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .where(and(
        liveOrder,
        sql`not exists (select 1 from delivery_confirmations c where c.film_delivery_id = ${filmDeliveries.id})`,
        nonAdminReceiptEvidenceExistsSql(sql`${filmDeliveries.filmSupplyOrderId}`)
      ))
      .orderBy(asc(filmDeliveries.createdAt), asc(filmDeliveries.id))
      .limit(limit + 1));
    const deliveryOrderIds = [...new Set(deliveryRows.map((row) => row.orderId))];
    const receiptEvidence = deliveryOrderIds.length === 0 ? [] : await db.select({
      orderId: documents.filmSupplyOrderId,
      documentId: documents.id,
      verificationStatus: sql<string>`${documents.verificationStatus}::text`,
      // P5 R8: the issuer the uploader declared (顧客・セブン化学・…), as on every evidence row.
      issuerEntity: sql<string | null>`${documents.issuerEntity}::text`,
      versionId: documentVersions.id,
      filename: documentVersions.originalFilename,
      uploadedAt: documentVersions.createdAt,
      uploaderId: users.id,
      uploaderName: users.displayName,
      uploaderRole: sql<string>`${users.role}::text`
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .innerJoin(users, eq(users.id, documentVersions.createdByUserId))
      // P4 server2 (web2a review L-1): receipt evidence only — an acceptance_evidence
      // bound to a maker PO is the maker's 受入 of the paper (step 10), not the film's 受領.
      .where(and(
        eq(documents.documentType, 'acceptance_evidence'),
        isNull(documents.makerPurchaseOrderId),
        // review4 M-1: nor an unbound copy (same bytes) of a maker-PO-bound document.
        sql`not ${evidenceFromMakerPoSql()}`,
        inArray(documents.filmSupplyOrderId, deliveryOrderIds)
      ))
      .orderBy(asc(documentVersions.createdAt), asc(documentVersions.id));
    for (const row of deliveryRows) {
      const evidence = receiptEvidence.filter((candidate) => candidate.orderId === row.orderId);
      const staffEvidence = evidence.filter((candidate) => candidate.uploaderRole !== 'admin');
      const latest = staffEvidence[staffEvidence.length - 1];
      items.push({
        key: `delivery_confirmation:${row.deliveryId}`,
        kind: 'delivery_confirmation',
        label: '納品の確認',
        project: projectOf(row),
        order: orderOf(row),
        makerPurchaseOrder: null,
        subjectId: row.deliveryId,
        waitingSince: latest?.uploadedAt ?? row.deliveredAt,
        requestedBy: latest ? { id: latest.uploaderId, displayName: latest.uploaderName } : null,
        detail: {
          delivery: {
            id: row.deliveryId,
            sequence: row.deliverySequence,
            deliveredAt: row.deliveredAt,
            quantity: String(row.deliveredQuantity),
            unit: row.unit,
            display: formatQuantityDisplay(row.deliveredQuantity, row.unit),
            line: { lineNumber: row.lineNumber, description: row.lineDescription }
          },
          reason: {
            code: 'SELF_VERIFICATION_FORBIDDEN',
            message: '受領証跡を登録した担当者は自分で納品を確認できません。代表者が確認してください'
          },
          // P5 R8: the declared issuer of the receipt the row waits on (the latest staff
          // upload), in the same field as the 承認証跡の確認 row — the web draws it as given.
          evidenceIssuerEntity: latest?.issuerEntity ?? null,
          evidence: evidence.map((candidate) => ({
            documentId: candidate.documentId,
            documentVersionId: candidate.versionId,
            issuerEntity: candidate.issuerEntity,
            filename: candidate.filename,
            verificationStatus: candidate.verificationStatus,
            uploadedAt: candidate.uploadedAt,
            uploadedBy: { id: candidate.uploaderId, displayName: candidate.uploaderName }
          })),
          documentVerificationRequired: !evidence.some((candidate) => candidate.verificationStatus === 'verified')
        },
        deepLink: link('delivery', row, {
          subjectId: row.deliveryId,
          action: { method: 'POST', path: `/api/film-deliveries/${row.deliveryId}/confirmation` },
          ...(latest && latest.verificationStatus !== 'verified'
            ? { documentAction: { method: 'POST', path: `/api/documents/${latest.documentId}/verify` } }
            : {})
        })
      });
    }

    // Blocked (P4 server2): every open order whose payment term is still 未定,
    // from its creation (DRAFT) on and whatever its state — the same rule as the
    // project order list's `attention` (paymentTermsAttention). Only orders that
    // are over (PAYMENT_TERMS_ATTENTION_CLOSED_STATES) leave the list. Until P4
    // only DUAL_APPROVED / MAKER_PO_READY were listed, so a new 未定 order reached
    // the home screen only once it already blocked the approval.
    // Undetermined since: the newest record that set the term to 未定 (its audit row); when the term was never changed
    // it is still the value the order was created with, so the creation RECORD's time when that record says 未定 (never the order row's created_at: an order made undetermined by a migration or a direct write has no such record); null when the trail has only other
    // changes (old data).
    const undeterminedSince = sql<Date | null>`coalesce(
      (select max(a.occurred_at) from audit_events a where a.entity_type = 'film_supply_order' and a.entity_id = ${filmSupplyOrders.id}::text
        and a.action = 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED' and a.after_state ->> 'paymentTerms' = 'undetermined'),
      case when not exists (select 1 from audit_events a where a.entity_type = 'film_supply_order' and a.entity_id = ${filmSupplyOrders.id}::text
        and a.action = 'FILM_SUPPLY_ORDER_PAYMENT_TERMS_UPDATED')
        -- never changed: the creation record says what the term was created as; only 「未定」 written there counts
        then (select max(a.occurred_at) from audit_events a where a.entity_type = 'film_supply_order' and a.entity_id = ${filmSupplyOrders.id}::text
          and a.action = 'FILM_SUPPLY_ORDER_CREATED' and a.after_state ->> 'paymentTerms' = 'undetermined') end)`;
    const blockedRows = (await ordersWhere(and(
      notInArray(sql`${filmSupplyOrders.status}::text`, [...PAYMENT_TERMS_ATTENTION_CLOSED_STATES]),
      sql`coalesce(${filmSupplyOrders.paymentTerms}, 'undetermined') = 'undetermined'`
    ), { undeterminedSince })).filter((row) => paymentTermsAttention({ orderStatus: row.orderStatus, paymentTerms: row.paymentTerms }).length > 0);
    // Whether the PATCH in deepLink.action can succeed now (P-5: frozen states
    // and a CEO-approved paper lock the term). One batch query, no amounts.
    const blockedApprovedPapers = blockedRows.length === 0 ? [] : await db.select({ filmSupplyOrderId: makerPurchaseOrders.filmSupplyOrderId })
      .from(makerPurchaseOrders)
      .where(liveApprovedPaperOf(blockedRows.map((row) => row.orderId)));
    const blockedApprovedOrderIds = new Set(blockedApprovedPapers.map((paper) => paper.filmSupplyOrderId));
    const blocked: Array<Record<string, unknown>> = blockedRows
      .map((row) => {
        const termsChange = evaluatePaymentTermsChange({
          orderStatus: row.orderStatus,
          approvedPaperExists: blockedApprovedOrderIds.has(row.orderId)
        });
        const [reason] = paymentTermsAttention({ orderStatus: row.orderStatus, paymentTerms: row.paymentTerms });
        return {
          key: `payment_terms_undetermined:${row.orderId}`,
          kind: 'payment_terms_undetermined',
          project: projectOf(row),
          order: orderOf(row),
          reason,
          fixableBy: ['admin', 'staff'],
          // P4 server2: false when the term is locked (frozen state or approved paper);
          // `paymentTermsLock` then says why, and the PATCH would answer 422 PAYMENT_TERMS_LOCKED.
          paymentTermsEditable: termsChange.ok,
          paymentTermsLock: termsChange.ok ? null : { code: termsChange.code, reason: termsChange.reason, message: termsChange.message },
          waitingSince: asTime(row.undeterminedSince),
          deepLink: link('payment_terms', row, {
            subjectId: row.orderId,
            action: { method: 'PATCH', path: `/api/film-supply-orders/${row.orderId}/payment-terms` }
          })
        };
      });

    // P5 R1 (却下 dead end): an approval the representative REJECTED at the
    // manual check leaves the work list above (nothing waits for a check), but
    // the order cannot move until that organization's approval is recorded
    // again on other evidence — by staff or by the representative. Listed here
    // as stuck with the reason and who rejected it, never silently dropped.
    // The latest event of that organization on the current revision is the
    // rejected APPROVE itself (a newer event — the replacement — removes the row).
    const latestVerification = (column: string) => sql.raw(`(select v.${column} from evidence_manual_verifications v where v.approval_event_id = artwork_approval_events.id order by v.recorded_at desc, v.id desc limit 1)`);
    // p7/queue (review M-3): cut like every other kind — one row more is read, so a cut says `truncated` too.
    const rejectedRows = capped(await db.select({
      ...orderColumns,
      eventId: artworkApprovalEvents.id,
      revisionId: artworkApprovalEvents.artworkRevisionId,
      organization: sql<string>`${artworkApprovalEvents.organization}::text`,
      designKey: artworkRevisions.designKey,
      revisionNo: artworkRevisions.revisionNo,
      rejectedAt: sql<string | null>`${latestVerification('recorded_at')}`,
      verifierName: sql<string | null>`${latestVerification('verifier_name')}`,
      reasonNote: sql<string | null>`${latestVerification('reason_note')}`,
      evidenceIssuerEntity: sql<string | null>`(select d.issuer_entity::text from document_versions v join documents d on d.id = v.document_id where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`,
      evidenceFilename: sql<string | null>`(select v.original_filename from document_versions v where v.id = ${artworkApprovalEvents.evidenceDocumentVersionId})`
    }).from(artworkApprovalEvents)
      .innerJoin(artworkRevisions, eq(artworkRevisions.id, artworkApprovalEvents.artworkRevisionId))
      .innerJoin(filmSupplyOrders, eq(filmSupplyOrders.id, artworkRevisions.filmSupplyOrderId))
      .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
      .where(and(
        eq(artworkApprovalEvents.evidenceIdentifierStatus, 'pending_manual_verification'),
        eq(artworkApprovalEvents.decision, 'APPROVE'),
        sql`${latestVerification('result')} = 'rejected'`,
        sql`${artworkRevisions.revisionNo} = (select max(r2.revision_no) from artwork_revisions r2 where r2.film_supply_order_id = ${artworkRevisions.filmSupplyOrderId} and r2.design_key = ${artworkRevisions.designKey})`,
        sql`not exists (select 1 from artwork_approval_events e2 where e2.artwork_revision_id = ${artworkApprovalEvents.artworkRevisionId} and e2.organization = ${artworkApprovalEvents.organization} and (e2.recorded_at, e2.id) > (${artworkApprovalEvents.recordedAt}, ${artworkApprovalEvents.id}))`,
        liveOrder
      ))
      .orderBy(asc(artworkApprovalEvents.recordedAt), asc(artworkApprovalEvents.id))
      .limit(limit + 1));
    for (const row of rejectedRows) {
      const organization = row.organization as ApprovalOrganization;
      const organizationName = organization === 'customer' ? '顧客' : 'セブン化学';
      blocked.push({
        key: `approval_evidence_rejected:${row.eventId}`,
        kind: 'approval_evidence_rejected',
        label: '却下した承認証跡の差し替え',
        organization,
        designKey: row.designKey,
        project: projectOf(row),
        order: orderOf(row),
        reason: {
          code: 'APPROVAL_EVIDENCE_REJECTED',
          message: `${organizationName}の承認証跡（デザイン ${row.designKey}）は却下されました。別の承認書類で${organizationName}の承認を記録し直すまで進めません`
        },
        fixableBy: ['admin', 'staff'],
        waitingSince: row.rejectedAt,
        detail: {
          designKey: row.designKey,
          revisionNo: row.revisionNo,
          organization,
          rejection: { verifierName: row.verifierName, rejectedAt: row.rejectedAt, reasonNote: row.reasonNote },
          // The rejected file, with its declared issuer (the same field the check row uses — the web draws it as given).
          evidenceIssuerEntity: row.evidenceIssuerEntity,
          evidence: { filename: row.evidenceFilename }
        },
        deepLink: link('approval', row, {
          subjectId: row.eventId,
          action: { method: 'POST', path: `/api/artwork-revisions/${row.revisionId}/approvals` }
        })
      });
    }

    // P4 N11/M13: every item names its organization and design (null when the
    // kind is not about one), so the web never has to dig them out of detail.
    for (const item of items) {
      if (!('organization' in item)) item.organization = null;
      if (!('designKey' in item)) item.designKey = null;
    }
    const time = (value: Date | string | null) => (value ? new Date(value).getTime() : Number.MAX_SAFE_INTEGER);
    items.sort((a, b) => time(a.waitingSince) - time(b.waitingSince) || a.key.localeCompare(b.key));
    const byKind: Record<string, number> = {};
    for (const item of items) byKind[item.kind] = (byKind[item.kind] ?? 0) + 1;
    return context.json({
      generatedAt: new Date(),
      items,
      blocked,
      counts: { items: items.length, blocked: blocked.length, byKind },
      // Effective per-kind limit (default 100, at most 500).
      limit,
      truncated
    });
  });

  // P0 R12: the send-evidence picker reads its choices here. Only this order's
  // send_evidence versions are offered, and those that belong to a cancelled
  // maker PO (bound to it or cited by its send) are left out — the count of the
  // hidden ones is returned so the screen can say why fewer files appear.
  app.get('/api/maker-purchase-orders/:poId/send-evidence-candidates', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }
    const [paper] = await db.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!paper || paper.deletedAt) {
      return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    }
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, paper.filmSupplyOrderId)).limit(1);
    if (!order || order.deletedAt) {
      return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    }
    const decision = canPerform(toActor(user), 'maker_po:send_evidence', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const versions = await db.select({
      documentId: documents.id,
      versionId: documentVersions.id,
      versionNumber: documentVersions.versionNumber,
      originalFilename: documentVersions.originalFilename,
      makerPurchaseOrderId: documents.makerPurchaseOrderId,
      sha256: documentVersions.sha256,
      storagePath: documentVersions.storagePath,
      createdAt: documentVersions.createdAt
    }).from(documentVersions)
      .innerJoin(documents, eq(documents.id, documentVersions.documentId))
      .where(and(
        eq(documents.projectId, order.projectId),
        eq(documents.filmSupplyOrderId, order.id),
        eq(documents.documentType, 'send_evidence')
      ))
      .orderBy(desc(documentVersions.createdAt));
    const candidates: Array<Omit<(typeof versions)[number], 'makerPurchaseOrderId' | 'sha256' | 'storagePath'>> = [];
    let excludedCancelledCount = 0;
    for (const version of versions) {
      if (await sendEvidenceBelongsToCancelledPaper(db, version, poId)) {
        excludedCancelledCount += 1;
        continue;
      }
      const { makerPurchaseOrderId: _bound, sha256: _sha256, storagePath: _path, ...visible } = version;
      candidates.push(visible);
    }
    return context.json({ makerPurchaseOrderId: poId, candidates, excludedCancelledCount });
  });

  app.post('/api/maker-purchase-orders/:poId/send-evidence', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:send_evidence', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    // A hold freezes the whole maker-PO workflow. Letting the paper advance
    // while the order stays behind makes release unable to catch up (M2).
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は操作できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    if (hasUnsafePostgresText(body)) {
      return context.json({ error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED' }, 422);
    }
    const sentAt = parseOptionalDate(body?.sentAt);
    if (!sentAt.ok) return context.json({ error: '送信日時が不正です', code: 'INVALID_DATE' }, 422);
    const sendEvidenceId = optionalUuidInput(body?.evidenceDocumentVersionId);
    if (!sendEvidenceId.ok) {
      return context.json({
        error: '引用された送信証跡のドキュメントバージョンIDが不正です',
        code: 'SEND_EVIDENCE_DOCUMENT_VERSION_INVALID'
      }, 422);
    }

    // M8-HARDEN FIX C2: a send claimed more than ten minutes ahead of the server
    // clock is impossible, not early. The comparison is UTC (Date.getTime), so a
    // timezone-shifted client value cannot slip past it. Malformed request
    // fields are refused here, before the boundary re-check writes its audit row
    // — the same place INVALID_DATE is refused.
    const serverNow = new Date();
    if (sentAt.date !== null) {
      const currency = evaluateMakerPoSentAtCurrency({ sentAt: sentAt.date, now: serverNow });
      if (!currency.ok) {
        return context.json({
          error: currency.message,
          code: currency.code,
          serverNow: currency.serverNow,
          sentAt: currency.sentAt
        }, 422);
      }
    }
    // FIX C1: the evidence itself arrives inline — the original .eml exported
    // from Thunderbird's Sent folder. Its bytes are stored as the send_evidence
    // document of this paper and then verified as an email; a cited document
    // version keeps working the same way, through its stored bytes.
    let inlineEmlBytes: Buffer | null = null;
    if (body?.contentBase64 !== undefined && body?.contentBase64 !== null) {
      if (typeof body.contentBase64 !== 'string' || body.contentBase64.length === 0) {
        return context.json({
          error: 'contentBase64 には送信証跡（.eml原本）のBase64データを指定してください',
          code: 'SEND_EVIDENCE_CONTENT_REQUIRED'
        }, 422);
      }
      inlineEmlBytes = Buffer.from(body.contentBase64, 'base64');
      if (inlineEmlBytes.length === 0) {
        return context.json({
          error: 'contentBase64 を送信証跡のバイト列として解釈できませんでした',
          code: 'SEND_EVIDENCE_CONTENT_INVALID'
        }, 422);
      }
      if (inlineEmlBytes.length > documentMaxBytes()) {
        return context.json({
          error: `送信証跡が ${documentMaxBytes()} バイトの上限を超えています`,
          code: 'DOCUMENT_TOO_LARGE'
        }, 422);
      }
    }

    // M8-OPER3: the send is the point of no return, so the gate is re-derived
    // here — but only for paper that has not shipped yet. A send already proven
    // by a verified evidence document is history: the re-check is recorded in
    // the audit trail and the registration is answered normally.
    const sendRecheck = await dualApprovalRecheck({
      order: { id: order.id, projectId: order.projectId },
      orderStatus: order.status,
      poId,
      stage: 'maker_po:send_evidence',
      actorUserId: user.id,
      now: new Date()
    });
    if (sendRecheck) return context.json(sendRecheck, 422);

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: existing.filmSupplyOrderId,
          expectedStatus: order.status
        });
        const [po] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!po) throw new MakerPoStateConflict();
        const poStatus = validateMakerPoStatus(po.status);
        if (!poStatus.ok) return { kind: 'error' as const, code: poStatus.code, message: poStatus.message };

        const sendGate = evaluateMakerPoSendTransition(poStatus.value);
        if (!sendGate.ok) {
          return { kind: 'blocked' as const, code: sendGate.code, from: sendGate.from, message: sendGate.message };
        }

        // Snapshot identity at the moment of registration (G10): the digest is
        // recomputed from current order data and compared with the approved one.
        const parts = await loadMakerPoSnapshotParts(tx, po.filmSupplyOrderId);
        const storedSnapshot = po.snapshot as MakerPoSnapshot;
        const currentSnapshot = rebuildMakerPoSnapshot(parts, storedSnapshot);
        const currentSnapshotSha256 = computeMakerPoSnapshotSha256(currentSnapshot);
        const requestedEvidenceId = typeof body?.evidenceDocumentVersionId === 'string'
          && body.evidenceDocumentVersionId.length > 0
          ? body.evidenceDocumentVersionId as string
          : null;

        // M8-HARDEN FIX C1: resolve the evidence bytes. The inline .eml payload
        // is stored first (one logical send_evidence document per paper,
        // append-only versions), and a cited document version is read back from
        // its stored bytes — either way the verification runs on the evidence
        // itself, never on the facts the request merely declares.
        let emlBytes: Buffer | null = inlineEmlBytes;
        let evidenceDocument: MakerPoEvidenceDocument | null = null;
        let evidenceDocumentVersionId: string | null = requestedEvidenceId;
        if (inlineEmlBytes !== null) {
          // Review M6: an inline re-upload of a cancelled paper's mail is refused
          // exactly like citing its stored version.
          if (await sendEvidenceBelongsToCancelledPaper(tx, { bytes: inlineEmlBytes }, poId)) {
            return {
              kind: 'invalid' as const,
              code: 'SEND_EVIDENCE_FROM_CANCELLED_PO',
              message: 'この送信証跡は取り消し済みのメーカー発注書の送信メールです。現在の発注書を送信したメールのEMLを登録してください'
            };
          }
          const stored = await storeMakerPoSendEvidenceDocument(tx, {
            projectId: order.projectId,
            makerPurchaseOrderId: poId,
            filmSupplyOrderId: order.id,
            sevenPurchaseOrderId: order.sevenPurchaseOrderId,
            actorUserId: user.id,
            bytes: inlineEmlBytes,
            filename: `maker-po-${poId}-send-evidence.eml`,
            // p6 X3: the uploaded file's own name is the version's display name (the document key above stays per paper).
            versionFilename: sendEvidenceDisplayFilename(body?.filename)
          });
          evidenceDocument = await loadMakerPoEvidenceDocument(tx, stored.versionId);
          evidenceDocumentVersionId = stored.versionId;
        } else if (requestedEvidenceId !== null) {
          evidenceDocument = await loadMakerPoEvidenceDocument(tx, requestedEvidenceId);
          // P0 R12: the send mail of a cancelled paper proves that paper's send,
          // never a replacement paper's. A version bound to, or already cited
          // by, a cancelled maker PO is refused before anything is recorded.
          if (evidenceDocument !== null
            && await sendEvidenceBelongsToCancelledPaper(tx, evidenceDocument, poId)) {
            return {
              kind: 'invalid' as const,
              code: 'SEND_EVIDENCE_FROM_CANCELLED_PO',
              message: 'この送信証跡は取り消し済みのメーカー発注書の送信メールです。現在の発注書を送信したメールのEMLを登録してください'
            };
          }
          if (evidenceDocument !== null) {
            try {
              emlBytes = await readFile(evidenceDocument.storagePath ?? '');
            } catch {
              // The bytes behind the cited version are gone, so nothing about
              // them can be verified — the same refusal the approval path gives.
              return {
                kind: 'invalid' as const,
                code: 'SEND_EVIDENCE_DOCUMENT_UNREADABLE',
                message: '引用された送信証跡ファイルが読み取れないため、内容を検証できません'
              };
            }
          }
        }

        const evaluation = evaluateMakerPoSendEvidence({
          evidenceDocumentVersionId,
          senderAddress: body?.senderAddress,
          recipients: body?.recipients,
          sentAt: sentAt.date,
          attachmentHashes: body?.attachmentHashes,
          emlBytes
        }, {
          order: { id: order.id, projectId: order.projectId },
          approvedSnapshotSha256: po.snapshotSha256,
          currentSnapshotSha256,
          snapshot: currentSnapshot,
          evidenceDocument,
          ceoApprovedAt: po.ceoApprovedAt,
          now
        });

        if (!evaluation.ok) {
          if (evaluation.outcome === 'invalid_request') {
            return { kind: 'invalid' as const, code: evaluation.code, message: evaluation.message };
          }

          // A refused send is itself recorded: SNAPSHOT_VOIDED marks the frozen
          // paper dead (a fresh CEO approval is required), SEND_REJECTED records
          // that a send was claimed and did not check out.
          const targetStatus = evaluation.outcome === 'snapshot_voided'
            ? 'SNAPSHOT_VOIDED' as const
            : poStatus.value;
          if (targetStatus !== poStatus.value) {
            const voided = await tx.update(makerPurchaseOrders).set({ status: targetStatus, updatedAt: now })
              .where(and(eq(makerPurchaseOrders.id, poId), eq(makerPurchaseOrders.status, poStatus.value)))
              .returning({ id: makerPurchaseOrders.id });
            if (voided.length === 0) throw new MakerPoStateConflict();
            await recordAuditEvent(tx, {
              projectId: order.projectId,
              id: uuidv7(now),
              actorUserId: user.id,
              action: 'MAKER_PO_STATUS_CHANGED',
              entityType: 'maker_purchase_order',
              entityId: poId,
              beforeState: { status: poStatus.value },
              afterState: { status: targetStatus, approvedSnapshotSha256: po.snapshotSha256, currentSnapshotSha256 },
              occurredAt: now,
              requestMetadata: { operation: 'maker_po:send_evidence', reason: 'snapshot_mismatch' }
            });
          }
          const refusedEvent = {
            id: uuidv7(now),
            makerPurchaseOrderId: poId,
            eventType: evaluation.outcome === 'snapshot_voided' ? 'SNAPSHOT_VOIDED' as const : 'SEND_REJECTED' as const,
            evidenceDocumentVersionId: evidenceDocument?.versionId ?? null,
            senderAddress: typeof body?.senderAddress === 'string' && body.senderAddress.trim().length > 0
              ? body.senderAddress.trim()
              : null,
            recipients: Array.isArray(body?.recipients) ? body.recipients : null,
            sentAt: sentAt.date,
            attachmentHashes: null,
            verificationStatus: 'UNVERIFIED' as const,
            recordedByUserId: user.id,
            recordedAt: now
          };
          await tx.insert(makerPoEvents).values(refusedEvent);
          await recordAuditEvent(tx, {
            projectId: order.projectId,
            id: uuidv7(now),
            actorUserId: user.id,
            action: evaluation.outcome === 'snapshot_voided' ? 'MAKER_PO_SNAPSHOT_VOIDED' : 'MAKER_PO_SEND_REJECTED',
            entityType: 'maker_po_event',
            entityId: refusedEvent.id,
            beforeState: { status: poStatus.value },
            afterState: {
              status: targetStatus,
              code: evaluation.code,
              approvedSnapshotSha256: po.snapshotSha256,
              currentSnapshotSha256
            },
            occurredAt: now,
            requestMetadata: { operation: 'maker_po:send_evidence', makerPurchaseOrderId: poId }
          });
          return {
            kind: 'refused' as const,
            evaluation,
            event: refusedEvent,
            status: targetStatus,
            snapshotHashes: { approved: po.snapshotSha256, current: currentSnapshotSha256 }
          };
        }

        // P4 review M-1 (fail closed): the EML Date original value (N2) can be
        // up to the skew tolerance away from the declared sentAt, so the M8-HARDEN
        // FIX C2 future gate that already ran on the declared value runs again on
        // the time this send is judged by and stored with. A send dated more than
        // the allowed skew ahead of the server clock is refused exactly as before
        // (422 SENT_AT_IN_FUTURE); throwing rolls the whole registration back,
        // the inline evidence document included.
        if (evaluation.verificationStatus !== 'UNVERIFIED') {
          const judgedSentAt = typeof evaluation.sentAt === 'string' ? new Date(evaluation.sentAt) : evaluation.sentAt;
          const judgedCurrency = evaluateMakerPoSentAtCurrency({ sentAt: judgedSentAt, now });
          if (!judgedCurrency.ok) throw new SentAtInFutureUnderEvidence(judgedCurrency);
        }

        // M8-HARDEN FIX C1: only a VERIFIED send moves the paper. A pending one
        // leaves the paper where it is — the send is recorded with its failed
        // checks and a corrected .eml can be registered afterwards; an
        // UNVERIFIED (timestamp-only) registration still parks it in the T-21
        // dead end.
        const targetStatus = evaluation.verificationStatus === 'VERIFIED'
          ? 'MAKER_PO_SENT_MANUALLY' as const
          : evaluation.verificationStatus === 'UNVERIFIED'
            ? 'SEND_UNVERIFIED' as const
            : poStatus.value;
        const updated = await tx.update(makerPurchaseOrders).set({ status: targetStatus, updatedAt: now })
          .where(and(eq(makerPurchaseOrders.id, poId), eq(makerPurchaseOrders.status, poStatus.value)))
          .returning({ id: makerPurchaseOrders.id });
        if (updated.length === 0) throw new MakerPoStateConflict();

        const sentAtValue = typeof evaluation.sentAt === 'string' ? new Date(evaluation.sentAt) : evaluation.sentAt;
        // Narrowed once: the timestamp-only shape carries no evidence facts, the
        // other two carry the verification result and the facts it proved.
        const evidenceFacts = evaluation.verificationStatus === 'UNVERIFIED'
          ? {
            evidenceDocumentVersionId: null as string | null,
            senderAddress: null as string | null,
            recipients: null as Array<string> | null,
            attachmentHashes: null as Array<string> | null,
            verificationMethod: null as string | null,
            verificationChecks: null as unknown,
            verificationNote: null as string | null,
            pendingCode: null as string | null,
            pendingCodes: [] as string[]
          }
          : {
            evidenceDocumentVersionId: evaluation.evidenceDocumentVersionId,
            senderAddress: evaluation.senderAddress,
            recipients: evaluation.recipients,
            attachmentHashes: evaluation.attachmentHashes,
            verificationMethod: evaluation.verification.verificationMethod,
            verificationChecks: evaluation.verification.verificationChecks,
            verificationNote: evaluation.verificationStatus === 'PENDING_MANUAL_VERIFICATION'
              ? evaluation.reasonNote
              : null,
            pendingCode: evaluation.verificationStatus === 'PENDING_MANUAL_VERIFICATION'
              ? evaluation.pendingCode
              : null,
            pendingCodes: evaluation.verificationStatus === 'PENDING_MANUAL_VERIFICATION'
              ? evaluation.pendingCodes
              : []
          };
        const sendEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'SEND_EVIDENCE_REGISTERED' as const,
          evidenceDocumentVersionId: evidenceFacts.evidenceDocumentVersionId,
          senderAddress: evidenceFacts.senderAddress,
          recipients: evidenceFacts.recipients,
          sentAt: sentAtValue,
          attachmentHashes: evidenceFacts.attachmentHashes,
          verificationStatus: evaluation.verificationStatus,
          // M8-HARDEN FIX C1: how the evidence was verified, the machine-readable
          // check list, and — when pending — why a human has to look at it.
          verificationMethod: evidenceFacts.verificationMethod,
          verificationChecks: evidenceFacts.verificationChecks,
          verificationNote: evidenceFacts.verificationNote,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(sendEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: evaluation.verificationStatus === 'VERIFIED'
            ? 'MAKER_PO_SEND_EVIDENCE_REGISTERED'
            : evaluation.verificationStatus === 'PENDING_MANUAL_VERIFICATION'
              ? 'MAKER_PO_SEND_PENDING_MANUAL_VERIFICATION'
              : 'MAKER_PO_SEND_RECORDED_UNVERIFIED',
          entityType: 'maker_po_event',
          entityId: sendEvent.id,
          beforeState: { status: poStatus.value },
          afterState: {
            status: targetStatus,
            event: sendEvent,
            // FIX C1: an EML being stored is not proof of delivery. VERIFIED
            // means the email content and its recipient were verified; delivery
            // is asserted only by the representative's manual verification.
            deliveryAsserted: evaluation.verificationStatus === 'VERIFIED'
              ? 'not_asserted_by_this_event'
              : null
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:send_evidence', makerPurchaseOrderId: poId }
        });
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_STATUS_CHANGED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: poStatus.value },
          afterState: { status: targetStatus },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:send_evidence' }
        });

        if (targetStatus === 'MAKER_PO_SENT_MANUALLY') {
          await mirrorMakerPoFilmOrderTransition(tx, {
            projectId: order.projectId,
            actorUserId: user.id,
            filmSupplyOrderId: po.filmSupplyOrderId,
            expectedStatus: order.status,
            nextStatus: 'MAKER_PO_SENT_MANUALLY',
            operation: 'maker_po:send_evidence',
            reason: 'maker_po_sent',
            occurredAt: now
          });
        }

        return {
          kind: 'applied' as const,
          status: targetStatus,
          verificationStatus: evaluation.verificationStatus,
          verificationMethod: evidenceFacts.verificationMethod,
          verificationChecks: evidenceFacts.verificationChecks,
          verificationNote: evidenceFacts.verificationNote,
          pendingCode: evidenceFacts.pendingCode,
          pendingCodes: evidenceFacts.pendingCodes,
          event: sendEvent,
          // M8-OPERATOR FIX 1: staff register the send, so their answer carries
          // the work view; an admin caller still gets the whole frozen paper.
          purchaseOrder: buildMakerPoViewForRole(user.role, {
            id: poId,
            filmSupplyOrderId: po.filmSupplyOrderId,
            snapshot: storedSnapshot,
            snapshotSha256: po.snapshotSha256,
            status: targetStatus,
            ceoApprovedByUserId: po.ceoApprovedByUserId,
            ceoApprovedAt: po.ceoApprovedAt,
            createdByUserId: po.createdByUserId,
            createdAt: po.createdAt,
            updatedAt: now
          })
        };
      });

      if (outcome.kind === 'error') return context.json({ error: outcome.message, code: outcome.code }, 422);
      if (outcome.kind === 'blocked') {
        return context.json({ error: outcome.message, code: outcome.code, from: outcome.from }, 422);
      }
      if (outcome.kind === 'invalid') return context.json({ error: outcome.message, code: outcome.code }, 422);
      if (outcome.kind === 'refused') {
        return context.json({
          error: outcome.evaluation.message,
          code: outcome.evaluation.code,
          status: outcome.status,
          event: outcome.event,
          approvedSnapshotSha256: outcome.evaluation.outcome === 'snapshot_voided'
            ? outcome.snapshotHashes.approved
            : undefined,
          currentSnapshotSha256: outcome.evaluation.outcome === 'snapshot_voided'
            ? outcome.snapshotHashes.current
            : undefined
        }, 422);
      }
      return context.json({
        status: outcome.status,
        verificationStatus: outcome.verificationStatus,
        // FIX C1: what the evidence was verified as, the check list a reviewer
        // reads, and the reason a pending registration waits for a human.
        verificationMethod: outcome.verificationMethod,
        verificationChecks: outcome.verificationChecks,
        verificationNote: outcome.verificationNote,
        pendingCode: outcome.pendingCode,
        pendingCodes: outcome.pendingCodes,
        // Storing the EML is not proof of delivery: VERIFIED means the email
        // content and its recipient were verified against the frozen paper.
        // Delivery is asserted only by the representative's manual verification.
        deliveryAssertedByManualVerification: false,
        event: outcome.event,
        purchaseOrder: outcome.purchaseOrder
      }, 200);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      if (error instanceof SentAtInFutureUnderEvidence) {
        return context.json({
          error: error.gate.message,
          code: error.gate.code,
          serverNow: error.gate.serverNow,
          sentAt: error.gate.sentAt
        }, 422);
      }
      throw error;
    }
  });

  // M8-HARDEN FIX C1: the manual verification of a send event whose evidence
  // could not be auto-verified. Mirrors the approval-evidence manual
  // verification (M8-OPER2): an append-only record naming the verifier, the
  // time they checked and the reason. This is the only place a delivery is
  // asserted — storing or even verifying the EML is not proof of delivery.
  //
  // M8-HARDEN2 FIX 3: a 'confirmed' verification is also what lets the chain
  // proceed — the paper moves to MAKER_PO_SENT_MANUALLY exactly as a VERIFIED
  // send would have moved it, so acceptance becomes reachable. While the send
  // event is still only PENDING_MANUAL_VERIFICATION the acceptance gate stays
  // shut. A 'rejected' verification asserts no delivery and moves nothing.
  // Double-processing is refused, not idempotent: a second 'confirmed' record
  // for the same event is 422 MAKER_PO_SEND_ALREADY_CONFIRMED (a retraction is
  // a new record, never an edit), per the migration 0018 rules the table
  // enforces with its append-only trigger.
  app.post('/api/maker-po-events/:eventId/send-manual-verification', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const eventId = context.req.param('eventId');
    if (!isUuid(eventId)) {
      return context.json({
        error: '経路パラメータ（eventId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [target] = await db.select().from(makerPoEvents)
      .where(eq(makerPoEvents.id, eventId)).limit(1);
    if (!target) return context.json({ error: 'メーカー発注イベントが見つかりません', code: 'MAKER_PO_EVENT_NOT_FOUND' }, 404);
    const [po] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, target.makerPurchaseOrderId)).limit(1);
    if (!po) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, po.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);

    // Representative only: this record asserts a delivery, so it is never
    // delegated (the same rule as the approval evidence verification).
    const decision = canPerform(toActor(user), 'maker_po:verify_send', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    // A hold freezes the whole maker-PO workflow. Letting the paper advance
    // while the order stays behind makes release unable to catch up (M2).
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は操作できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const resultCheck = validateEvidenceVerificationResult(body?.result);
    if (!resultCheck.ok) return context.json({ error: resultCheck.message, code: resultCheck.code }, 422);
    // P0 R11: the verifier and the verification time are the logged-in
    // representative and the server clock, never client input.
    const verifier = await sessionVerifierIdentity(user.id);
    if (typeof body?.reasonNote !== 'string' || body.reasonNote.trim().length === 0) {
      return context.json({
        error: '根拠（reasonNote）は必須です。何を確認して納品を断定したかを記録してください',
        code: 'VERIFICATION_REASON_REQUIRED'
      }, 422);
    }
    if (target.eventType !== 'SEND_EVIDENCE_REGISTERED') {
      return context.json({
        error: '送信イベントのみ手動確認の対象です',
        code: 'MAKER_PO_SEND_VERIFICATION_TARGET_INVALID'
      }, 422);
    }
    if (target.verificationStatus !== 'PENDING_MANUAL_VERIFICATION') {
      return context.json({
        error: 'この送信イベントは手動確認待ちではありません。確認済み・自動検証済み・未検証のイベントは確認できません',
        code: 'MAKER_PO_SEND_NOT_PENDING_MANUAL_VERIFICATION'
      }, 422);
    }
    // A 'confirmed' verification is final, exactly like the approval evidence
    // one: the only append-only way to retract it is a new event, never an edit.
    const existingVerifications = await db.select({ result: makerPoSendManualVerifications.result })
      .from(makerPoSendManualVerifications)
      .where(eq(makerPoSendManualVerifications.makerPoEventId, target.id));
    if (existingVerifications.some((verification) => verification.result === 'confirmed')) {
      return context.json({
        error: 'この送信イベントはすでに確認済みです。納品の断定を取り消す場合は、新しい記録として残してください',
        code: 'MAKER_PO_SEND_ALREADY_CONFIRMED'
      }, 422);
    }

    const selfDecision = await selfVerificationFacts(user, [target.evidenceDocumentVersionId], [target.recordedByUserId]);
    if ('refusal' in selfDecision) return context.json(selfDecision.refusal, 403);
    const selfCheck = selfDecision.facts;
    const now = new Date();
    const verification = {
      id: uuidv7(now),
      makerPoEventId: target.id,
      makerPurchaseOrderId: po.id,
      result: resultCheck.value,
      verifierName: verifier.name,
      verifiedAt: now,
      reasonNote: body.reasonNote.trim(),
      recordedByUserId: user.id,
      recordedAt: now
    };
    try {
    const outcome = await db.transaction(async (tx) => {
        await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: po.filmSupplyOrderId,
          expectedStatus: order.status
        });
      // A pending send can outlive a cancelled paper. Refuse a post-cancellation
      // delivery assertion so it cannot authorize replacement work beside a
      // paper the representative already cancelled.
      const [lockedPaper] = await tx.select().from(makerPurchaseOrders)
        .where(eq(makerPurchaseOrders.id, po.id)).limit(1).for('update');
      if (!lockedPaper) throw new MakerPoStateConflict();
      if (lockedPaper.status === 'CANCELLED') {
        return {
          kind: 'cancelled' as const,
          code: 'MAKER_PO_CANCELLED_SEND_CONFIRMATION_BLOCKED' as const,
          message: '取り消し済みのメーカー発注書の送信は確認できません'
        };
      }
      if (resultCheck.value === 'confirmed') {
        const [racingConfirmed] = await tx.select({ id: makerPoSendManualVerifications.id })
          .from(makerPoSendManualVerifications)
          .where(and(
            eq(makerPoSendManualVerifications.makerPoEventId, target.id),
            eq(makerPoSendManualVerifications.result, 'confirmed')
          ))
          .limit(1);
        if (racingConfirmed) {
          return { kind: 'duplicateConfirmed' as const };
        }
      }
      await tx.insert(makerPoSendManualVerifications).values(verification);
      await recordAuditEvent(tx, {
        projectId: order.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'MAKER_PO_SEND_MANUAL_VERIFICATION_RECORDED',
        entityType: 'maker_po_event',
        entityId: target.id,
        afterState: {
          ...verification,
          verificationType: 'maker_po_send_manual_verification',
          // The delivery assertion lives here and only here.
          deliveryAsserted: resultCheck.value === 'confirmed',
          verifiedByUserId: user.id,
          ...selfCheck
        },
        occurredAt: now,
        requestMetadata: {
          operation: 'maker_po:verify_send',
          filmSupplyOrderId: order.id,
          makerPurchaseOrderId: po.id
        }
      });

      // M8-HARDEN2 FIX 3: a confirmed verification is the delivery assertion a
      // VERIFIED send never was, so it carries the paper across the same step a
      // VERIFIED send does — the paper leaves the company and the acceptance
      // gate opens. A rejected verification asserts the opposite and moves
      // nothing. The move is guarded by the status the paper still holds: paper
      // that has already moved on (a corrected .eml verified in the meantime) or
      // that was cancelled after the pending send is left exactly where it is.
      let statusChanged: { from: string; to: string } | null = null;
      if (resultCheck.value === 'confirmed') {
        // Only the state a VERIFIED send would have moved — the approved paper a
        // pending send left where it was — may be carried forward. Paper that has
        // moved on since (voided, cancelled, already sent, accepted) stays put.
        const poStatus = validateMakerPoStatus(po.status);
        if (poStatus.ok && transitionMakerPurchaseOrder(poStatus.value, 'MAKER_PO_SENT_MANUALLY').ok) {
          const moved = await tx.update(makerPurchaseOrders)
            .set({ status: 'MAKER_PO_SENT_MANUALLY' as const, updatedAt: now })
            .where(and(
              eq(makerPurchaseOrders.id, po.id),
              eq(makerPurchaseOrders.status, poStatus.value)
            ))
            .returning({ id: makerPurchaseOrders.id, status: makerPurchaseOrders.status });
          if (moved.length > 0) {
            statusChanged = { from: poStatus.value, to: 'MAKER_PO_SENT_MANUALLY' };
            await recordAuditEvent(tx, {
              projectId: order.projectId,
              id: uuidv7(now),
              actorUserId: user.id,
              action: 'MAKER_PO_STATUS_CHANGED',
              entityType: 'maker_purchase_order',
              entityId: po.id,
              beforeState: { status: poStatus.value },
              afterState: {
                status: 'MAKER_PO_SENT_MANUALLY',
                reason: 'send_manual_verification_confirmed',
                makerPoEventId: target.id,
                // The send event keeps its PENDING_MANUAL_VERIFICATION status:
                // maker_po_events are append-only, and the content verification
                // of its evidence never becomes the delivery assertion.
                eventVerificationStatusUnchanged: true
              },
              occurredAt: now,
              requestMetadata: { operation: 'maker_po:verify_send', makerPurchaseOrderId: po.id }
            });

            await mirrorMakerPoFilmOrderTransition(tx, {
              projectId: order.projectId,
              actorUserId: user.id,
              filmSupplyOrderId: po.filmSupplyOrderId,
              expectedStatus: order.status,
              nextStatus: 'MAKER_PO_SENT_MANUALLY',
              operation: 'maker_po:verify_send',
              reason: 'send_manual_verification_confirmed',
              occurredAt: now
            });
          }
        }
      }

      const [currentPo] = await tx.select().from(makerPurchaseOrders)
        .where(eq(makerPurchaseOrders.id, po.id)).limit(1);
      return { statusChanged, purchaseOrder: currentPo ?? po };
    });

    if (outcome.kind === 'cancelled') {
      return context.json({ error: outcome.message, code: outcome.code }, 409);
    }
    if (outcome.kind === 'duplicateConfirmed') {
      return context.json({
        error: 'この送信イベントはすでに確認済みです。納品の断定を取り消す場合は、新しい記録として残してください',
        code: 'MAKER_PO_SEND_ALREADY_CONFIRMED'
      }, 422);
    }

    return context.json({
      verification,
      makerPoEventId: target.id,
      deliveryAsserted: resultCheck.value === 'confirmed',
      // FIX 3: the chain proceeds exactly like a VERIFIED send — the paper is at
      // MAKER_PO_SENT_MANUALLY and the acceptance gate is open. Null when the
      // paper had already moved (or the verification rejected the send).
      purchaseOrderStatusChanged: outcome.statusChanged,
      purchaseOrder: buildMakerPoViewForRole(user.role, outcome.purchaseOrder as MakerPoRecord),
      verifiedBy: { id: user.id, displayName: verifier.name },
      verifiedAt: now,
      ...selfCheck
    }, 201);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {
        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // M8-HARDEN FIX B2 (c): the explicit replacement step (정정·재발주). The old
  // paper is cancelled — an append-only MAKER_PO_CANCELLED event, an audit row,
  // status CANCELLED, no row deleted — and only then can a new maker PO freeze
  // for the same order. Admin only: freeing live paper is the representative's
  // decision, exactly like freezing it was.
  app.post('/api/maker-purchase-orders/:poId/cancel', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:cancel', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '代表者のみ取り消せます', code: 'CEO_ONLY' }, 403);

    const body = await context.req.json().catch(() => null) as any;
    const noteCheck = normalizeRequiredReason(body?.note);
    if (!noteCheck.ok) {
      return context.json({
        error: noteCheck.tooLong
          ? `取消理由（note）は${REASON_MAX_LENGTH}文字以下の可視文字で入力してください`
          : '取消理由（note）は必須です。訂正・再発注の理由を記録してください',
        code: noteCheck.tooLong ? 'MAKER_PO_CANCEL_REASON_TOO_LONG' : 'MAKER_PO_CANCEL_REASON_REQUIRED'
      }, 422);
    }
    const cancelNote = noteCheck.text;

    const poStatus = validateMakerPoStatus(existing.status);
    if (!poStatus.ok) return context.json({ error: poStatus.message, code: poStatus.code }, 422);
    const cancellation = evaluateMakerPoCancellation(poStatus.value);
    if (!cancellation.ok) {
      return context.json({ error: cancellation.message, code: cancellation.code, from: cancellation.from }, 422);
    }

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        // Lock the order before deciding the mirror. A concurrent move into an
        // exception/closed state must never be overwritten by this cleanup.
        const [lockedOrder] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1).for('update');
        if (!lockedOrder || lockedOrder.deletedAt) throw new MakerPoStateConflict();

        // M8-HARDEN2 FIX 2: the cancellation is classified by what the paper
        // already did. A proven send means the production-order mail left the
        // company, so the replacement needs the representative's acknowledgement
        // before a new maker PO may freeze for the order.
        const [verifiedSend] = await tx.select({ id: makerPoEvents.id })
          .from(makerPoEvents)
          .where(and(
            eq(makerPoEvents.makerPurchaseOrderId, poId),
            eq(makerPoEvents.eventType, 'SEND_EVIDENCE_REGISTERED'),
            eq(makerPoEvents.verificationStatus, 'VERIFIED')
          ))
          .limit(1);
        const [confirmedManualSend] = await tx.select({ id: makerPoSendManualVerifications.id })
          .from(makerPoSendManualVerifications)
          .where(and(
            eq(makerPoSendManualVerifications.makerPurchaseOrderId, poId),
            eq(makerPoSendManualVerifications.result, 'confirmed')
          ))
          .limit(1);
        const provenSend = verifiedSend !== undefined || confirmedManualSend !== undefined;
        const cancellation = classifyMakerPoCancellation({ verifiedSend: provenSend });

        const updated = await tx.update(makerPurchaseOrders)
          .set({ status: 'CANCELLED' as const, updatedAt: now })
          .where(and(eq(makerPurchaseOrders.id, poId), eq(makerPurchaseOrders.status, poStatus.value)))
          .returning({ id: makerPurchaseOrders.id });
        if (updated.length === 0) throw new MakerPoStateConflict();

        const cancelEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'MAKER_PO_CANCELLED' as const,
          verificationStatus: 'UNVERIFIED' as const,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(cancelEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_CANCELLED',
          entityType: 'maker_po_event',
          entityId: cancelEvent.id,
          beforeState: { status: poStatus.value },
          afterState: {
            status: 'CANCELLED',
            note: cancelNote,
            // FIX 2: which cancellation this was, and what it takes to replace
            // the paper. An internal cancel frees the order immediately; a
            // cancelled paper whose send was proven stays closed until the
            // acknowledgement is recorded.
            cancellationKind: cancellation.kind,
            verifiedSend: cancellation.verifiedSend,
            newMakerPoRequiresCancellationAcknowledgement: cancellation.acknowledgementRequired,
            // History is preserved: the rows stay, a new maker PO replaces them.
            rowsDeleted: false,
            replacementStep: 'cancel_then_create_new_maker_po'
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:cancel', makerPurchaseOrderId: poId }
        });
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_STATUS_CHANGED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: poStatus.value },
          afterState: { status: 'CANCELLED' },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:cancel' }
        });

        // FIX B2 (c): a live order is explicitly allowed to reverse from the
        // maker-chain step back to the ordering step after its paper is retired.
        // This intended backward recovery applies only when no other live paper
        // remains. A proven/confirmed send stays gated until acknowledgement,
        // while frozen and closed orders remain under their own recovery flows.
        const makerChainReopenStates = [
          'APPROVED_FOR_MANUAL_SEND',
          'MAKER_PO_SENT_MANUALLY',
          'MAKER_PO_ACCEPTED'
        ] as const;
        const [remainingLivePaper] = await tx.select({ id: makerPurchaseOrders.id })
          .from(makerPurchaseOrders)
          .where(and(
            eq(makerPurchaseOrders.filmSupplyOrderId, lockedOrder.id),
            ne(makerPurchaseOrders.id, poId),
            ne(makerPurchaseOrders.status, 'CANCELLED'),
            isNull(makerPurchaseOrders.deletedAt)
          ))
          .limit(1)
          .for('update');
        if (!cancellation.acknowledgementRequired
          && !isFrozenFilmOrderStatus(lockedOrder.status)
          && !remainingLivePaper
          && (makerChainReopenStates as readonly string[]).includes(String(lockedOrder.status))) {
          const reopened = await tx.update(filmSupplyOrders)
            .set({ status: 'MAKER_PO_READY', updatedAt: now })
            .where(and(
              eq(filmSupplyOrders.id, lockedOrder.id),
              eq(filmSupplyOrders.status, lockedOrder.status)
            ))
            .returning({ id: filmSupplyOrders.id });
          if (reopened.length > 0) {
            await recordAuditEvent(tx, {
              projectId: order.projectId,
              id: uuidv7(now),
              actorUserId: user.id,
              action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
              entityType: 'film_supply_order',
              entityId: lockedOrder.id,
              beforeState: { status: lockedOrder.status },
              afterState: { status: 'MAKER_PO_READY' },
              occurredAt: now,
              requestMetadata: {
                operation: 'maker_po:cancel',
                reason: 'maker_po_cancelled_reopens_the_ordering_step',
                intendedReverseRecovery: true
              }
            });
          }
        }

        return {
          event: cancelEvent,
          cancellation,
          purchaseOrder: buildMakerPoViewForRole(user.role, {
            id: poId,
            filmSupplyOrderId: existing.filmSupplyOrderId,
            snapshot: existing.snapshot as MakerPoSnapshot,
            snapshotSha256: existing.snapshotSha256,
            status: 'CANCELLED',
            ceoApprovedByUserId: existing.ceoApprovedByUserId,
            ceoApprovedAt: existing.ceoApprovedAt,
            createdByUserId: existing.createdByUserId,
            createdAt: existing.createdAt,
            updatedAt: now
          })
        };
      });
      return context.json({
        status: 'CANCELLED',
        // M8-HARDEN2 FIX 2: which cancellation this was, and whether the
        // representative has to acknowledge it before replacement paper freezes.
        cancellationKind: outcome.cancellation.kind,
        newMakerPoRequiresCancellationAcknowledgement: outcome.cancellation.acknowledgementRequired,
        event: outcome.event,
        purchaseOrder: outcome.purchaseOrder
      }, 200);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // M8-HARDEN2 FIX 2: the representative's acknowledgement of a cancelled paper
  // whose send was proven — the maker-side acceptance of the cancellation
  // (取消承認). It is the only record that re-opens the ordering step after sent
  // paper was cancelled: until it exists, the maker-PO create endpoint refuses,
  // so the sent paper and its replacement can never both be in production at
  // the same time. Append-only like every maker PO event, bound to the exact
  // paper it acknowledges, admin-only like the cancellation itself.
  app.post('/api/maker-purchase-orders/:poId/cancellation-acknowledgement', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const [cancellationEvent] = await db.select({ recordedAt: makerPoEvents.recordedAt })
      .from(makerPoEvents)
      .where(and(
        eq(makerPoEvents.makerPurchaseOrderId, existing.id),
        eq(makerPoEvents.eventType, 'MAKER_PO_CANCELLED')
      ))
      .orderBy(desc(makerPoEvents.recordedAt), desc(makerPoEvents.id))
      .limit(1);
    // The same act as cancelling: freeing (or keeping closed) the order's
    // production step is the representative's decision, never staff work.
    const decision = canPerform(toActor(user), 'maker_po:cancel', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '代表者のみ承認を記録できます', code: 'CEO_ONLY' }, 403);
    const ackProjectId = order.projectId;
    const ackActorUserId = user.id;
    const now = new Date();

    const body = await context.req.json().catch(() => null) as any;
    const noteCheck = normalizeRequiredReason(body?.note);
    if (!noteCheck.ok) {
      return context.json({
        error: noteCheck.tooLong
          ? `承認理由（note）は${REASON_MAX_LENGTH}文字以下の可視文字で入力してください`
          : '承認理由（note）は必須です。取り消しを確認した根拠を記録してください',
        code: noteCheck.tooLong
          ? 'MAKER_CANCELLATION_ACK_REASON_TOO_LONG'
          : 'MAKER_CANCELLATION_ACK_REASON_REQUIRED'
      }, 422);
    }
    const acknowledgementNote = noteCheck.text;
    const acknowledgedAt = body?.acknowledgedAt === undefined || body?.acknowledgedAt === null
      ? { ok: true as const, date: null as Date | null }
      : parseStrictRequiredDate(body?.acknowledgedAt);
    if (!acknowledgedAt.ok) {
      return context.json({
        error: '承認日時（acknowledgedAt）はオフセット付きISO-8601で指定してください',
        code: 'MAKER_CANCELLATION_ACK_TIME_FORMAT_INVALID'
      }, 422);
    }
    if (acknowledgedAt.date !== null && !isIsoDateWithOffset(body?.acknowledgedAt)) {
      return context.json({
        error: '承認日時（acknowledgedAt）はオフセット付きISO-8601で指定してください',
        code: 'MAKER_CANCELLATION_ACK_TIME_FORMAT_INVALID'
      }, 422);
    }
    if (acknowledgedAt.date !== null) {
      if (acknowledgedAt.date.getTime() > now.getTime() + 5 * 60 * 1000) {
        return context.json({
          error: '承認日時（acknowledgedAt）に未来時刻は記録できません',
          code: 'MAKER_CANCELLATION_ACK_TIME_IN_FUTURE'
        }, 422);
      }
      if (acknowledgedAt.date.getTime() < Date.UTC(2000, 0, 1)) {
        return context.json({
          error: '承認日時（acknowledgedAt）が許容範囲外です',
          code: 'MAKER_CANCELLATION_ACK_TIME_OUT_OF_RANGE'
        }, 422);
      }
      if (cancellationEvent && acknowledgedAt.date.getTime() < cancellationEvent.recordedAt.getTime()) {
        return context.json({
          error: '承認日時（acknowledgedAt）は取消記録以降である必要があります',
          code: 'MAKER_CANCELLATION_ACK_TIME_BEFORE_CANCELLATION'
        }, 422);
      }
    }
    const rawEvidenceId = body?.evidenceDocumentVersionId;
    const requestedEvidenceId = rawEvidenceId === undefined || rawEvidenceId === null ? null : rawEvidenceId;
    if (requestedEvidenceId !== null && (typeof requestedEvidenceId !== 'string'
      || requestedEvidenceId.length === 0 || !isUuid(requestedEvidenceId))) {
      return context.json({
        error: '引用された承認証跡のドキュメントバージョンIDが不正です',
        code: 'MAKER_CANCELLATION_ACK_EVIDENCE_INVALID'
      }, 422);
    }
    // An accept-evidence style record: the acknowledgement may cite the
    // document that proves the maker accepted the cancellation, and the cited
    // version must exist when it is named.
    let evidenceDocument: MakerPoEvidenceDocument | null = null;
    if (requestedEvidenceId !== null) {
      evidenceDocument = await loadMakerPoEvidenceDocument(db, requestedEvidenceId);
      if (evidenceDocument === null) {
        return context.json({
          error: '引用された承認証跡のドキュメントバージョンが見つかりません',
          code: 'MAKER_CANCELLATION_ACK_EVIDENCE_NOT_FOUND'
        }, 422);
      }
      if (evidenceDocument.projectId !== order.projectId
        || evidenceDocument.filmSupplyOrderId !== order.id
        || evidenceDocument.makerPurchaseOrderId !== poId) {
        return context.json({
          error: '承認証跡は同じプロジェクト・発注・メーカー発注書に紐づく必要があります',
          code: 'MAKER_CANCELLATION_ACK_EVIDENCE_MISMATCH'
        }, 422);
      }
      if (evidenceDocument.documentType !== 'acceptance_evidence') {
        return context.json({
          error: '承認証跡は acceptance_evidence 文書である必要があります',
          code: 'MAKER_CANCELLATION_ACK_EVIDENCE_TYPE_INVALID'
        }, 422);
      }
      if (evidenceDocument.verificationStatus !== 'verified') {
        return context.json({
          error: '承認証跡は人間による検証済みである必要があります',
          code: 'MAKER_CANCELLATION_ACK_EVIDENCE_NOT_VERIFIED'
        }, 422);
      }
    }

    try {
      const outcome = await db.transaction(async (tx) => {
        const [lockedOrder] = await tx.select().from(filmSupplyOrders)
          .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1).for('update');
        if (!lockedOrder || lockedOrder.deletedAt) throw new MakerPoStateConflict();
        if (String(lockedOrder.status) === 'CANCELLED' && order.status !== lockedOrder.status) {
          throw new MakerPoStateConflict();
        }

        const [po] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!po) throw new MakerPoStateConflict();
        if (po.status !== 'CANCELLED') {
          return {
            kind: 'not_cancelled' as const,
            status: po.status,
            message: '取り消し承認は取り消し済みのメーカー発注書にのみ記録できます',
            code: 'MAKER_PO_NOT_CANCELLED' as const
          };
        }
        if (requestedEvidenceId !== null) {
          const [currentEvidence] = await tx.select({
            projectId: documents.projectId,
            documentType: documents.documentType,
            filmSupplyOrderId: documents.filmSupplyOrderId,
            makerPurchaseOrderId: documents.makerPurchaseOrderId,
            versionId: documentVersions.id,
            verificationStatus: documents.verificationStatus
          }).from(documentVersions)
            .innerJoin(documents, eq(documents.id, documentVersions.documentId))
            .where(eq(documentVersions.id, requestedEvidenceId))
            .limit(1)
            .for('share');
          if (!currentEvidence) {
            return {
              kind: 'evidenceChanged' as const,
              message: '引用された承認証跡のドキュメントバージョンが見つかりません',
              code: 'MAKER_CANCELLATION_ACK_EVIDENCE_NOT_FOUND' as const
            };
          }
          if (currentEvidence.projectId !== order.projectId
            || currentEvidence.filmSupplyOrderId !== order.id
            || currentEvidence.makerPurchaseOrderId !== poId
            || currentEvidence.documentType !== 'acceptance_evidence'
            || currentEvidence.verificationStatus !== 'verified') {
            return {
              kind: 'evidenceChanged' as const,
              message: '承認証跡は検証済み acceptance_evidence であり、同一プロジェクト・発注・paper に紐づく必要があります',
              code: 'MAKER_CANCELLATION_ACK_EVIDENCE_MISMATCH' as const
            };
          }
        }
        const events = await tx.select({
          id: makerPoEvents.id,
          eventType: makerPoEvents.eventType,
          verificationStatus: makerPoEvents.verificationStatus
        }).from(makerPoEvents).where(eq(makerPoEvents.makerPurchaseOrderId, poId));
        const hasVerifiedSend = events.some((event) =>
          event.eventType === 'SEND_EVIDENCE_REGISTERED' && event.verificationStatus === 'VERIFIED');
        const [confirmedManualSend] = await tx.select({ id: makerPoSendManualVerifications.id })
          .from(makerPoSendManualVerifications)
          .where(and(
            eq(makerPoSendManualVerifications.makerPurchaseOrderId, poId),
            eq(makerPoSendManualVerifications.result, 'confirmed')
          ))
          .limit(1);
        const provenSend = hasVerifiedSend || confirmedManualSend !== undefined;
        let internalReplacementPaperLive = false;
        if (!provenSend) {
          // Representative decision for seventh-recheck Medium-2: an internal
          // cancellation can still receive a record-only post-delivery fact.
          // It must never reopen the order or lift a replacement gate.
          const [liveReplacement] = await tx.select({ id: makerPurchaseOrders.id })
            .from(makerPurchaseOrders)
            .where(and(
              eq(makerPurchaseOrders.filmSupplyOrderId, lockedOrder!.id),
              ne(makerPurchaseOrders.id, poId),
              ne(makerPurchaseOrders.status, 'CANCELLED'),
              isNull(makerPurchaseOrders.deletedAt)
            ))
            .limit(1)
            .for('update');
          internalReplacementPaperLive = liveReplacement !== undefined;
        }
        if (events.some((event) => event.eventType === 'MAKER_CANCELLATION_ACKNOWLEDGED')) {
          return {
            kind: 'already' as const,
            status: po.status,
            message: 'この発注書の取り消し承認はすでに記録済みです。訂正する場合は新しい記録として残してください',
            code: 'MAKER_CANCELLATION_ACK_ALREADY_RECORDED' as const
          };
        }

        const ackEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'MAKER_CANCELLATION_ACKNOWLEDGED' as const,
          evidenceDocumentVersionId: evidenceDocument?.versionId ?? null,
          verificationStatus: 'UNVERIFIED' as const,
          verificationNote: acknowledgementNote,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(ackEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_CANCELLATION_ACKNOWLEDGED',
          entityType: 'maker_po_event',
          entityId: ackEvent.id,
          beforeState: { status: 'CANCELLED' },
          afterState: {
            status: 'CANCELLED',
            note: acknowledgementNote,
            acknowledgedAt: acknowledgedAt.date,
            acknowledgementKind: provenSend ? 'CANCELLATION_ACKNOWLEDGEMENT' : 'POST_DELIVERY_CONFIRMATION',
            replacementAllowed: provenSend,
            verifiedSend: provenSend,
            replacementPaperLive: internalReplacementPaperLive,
            rowsDeleted: false
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:cancellation_acknowledgement', makerPurchaseOrderId: poId }
        });

        // Reopening is part of the same acknowledged transaction. A rejected
        // acknowledgement therefore leaves neither order status nor recovery
        // audit behind. The representative-owned frozen/closed states are never
        // mirrored, and another live paper blocks reopening the ordering step.
        const recoveryOrder = lockedOrder!;
        if (provenSend && !isFrozenFilmOrderStatus(recoveryOrder.status)) {
          const canReopenMakerStep = (
            recoveryOrder.status === 'APPROVED_FOR_MANUAL_SEND' ||
            recoveryOrder.status === 'MAKER_PO_SENT_MANUALLY' ||
            recoveryOrder.status === 'MAKER_PO_ACCEPTED'
          );
          if (canReopenMakerStep && recoveryOrder.status !== 'MAKER_PO_READY') {
            const [remainingLivePaper] = await tx.select({ id: makerPurchaseOrders.id })
              .from(makerPurchaseOrders)
              .where(and(
                eq(makerPurchaseOrders.filmSupplyOrderId, recoveryOrder.id),
                ne(makerPurchaseOrders.id, poId),
                ne(makerPurchaseOrders.status, 'CANCELLED'),
                isNull(makerPurchaseOrders.deletedAt)
              ))
              .limit(1)
              .for('update');
            if (!remainingLivePaper) {
              const reopened = await tx.update(filmSupplyOrders)
                .set({ status: 'MAKER_PO_READY', updatedAt: now })
                .where(and(
                  eq(filmSupplyOrders.id, recoveryOrder.id),
                  eq(filmSupplyOrders.status, recoveryOrder.status)
                ))
                .returning({ id: filmSupplyOrders.id });
              if (reopened.length > 0) {
                await recordAuditEvent(tx, {
                  projectId: ackProjectId,
                  id: uuidv7(now),
                  actorUserId: ackActorUserId,
                  action: 'FILM_SUPPLY_ORDER_TRANSITIONED',
                  entityType: 'film_supply_order',
                  entityId: recoveryOrder.id,
                  beforeState: { status: recoveryOrder.status },
                  afterState: { status: 'MAKER_PO_READY' },
                  occurredAt: now,
                  requestMetadata: {
                    operation: 'maker_po:cancellation_acknowledgement',
                    reason: 'maker_cancellation_acknowledged_reopens_the_ordering_step',
                    intendedReverseRecovery: true
                  }
                });
              }
            }
          }
        }
        return {
          kind: 'recorded' as const,
          event: ackEvent,
          acknowledgementKind: provenSend ? 'CANCELLATION_ACKNOWLEDGEMENT' as const : 'POST_DELIVERY_CONFIRMATION' as const,
          replacementPaperLive: internalReplacementPaperLive,
          purchaseOrder: buildMakerPoViewForRole(user.role, {
            id: poId,
            filmSupplyOrderId: po.filmSupplyOrderId,
            snapshot: po.snapshot as MakerPoSnapshot,
            snapshotSha256: po.snapshotSha256,
            status: po.status,
            ceoApprovedByUserId: po.ceoApprovedByUserId,
            ceoApprovedAt: po.ceoApprovedAt,
            createdByUserId: po.createdByUserId,
            createdAt: po.createdAt,
            updatedAt: now
          })
        };

      });

      if (outcome.kind === 'not_cancelled' || outcome.kind === 'already') {
        return context.json({ error: outcome.message, code: outcome.code, status: outcome.status }, 422);
      }
      if (outcome.kind === 'evidenceChanged') {
        return context.json({ error: outcome.message, code: outcome.code }, 422);
      }
      return context.json({
        status: 'CANCELLED',
        event: outcome.event,
        purchaseOrder: outcome.purchaseOrder,
        acknowledgementKind: outcome.acknowledgementKind,
        replacementPaperLive: outcome.replacementPaperLive === true
      }, 201);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  app.post('/api/maker-purchase-orders/:poId/accept-evidence', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:accept_evidence', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    // A hold freezes the whole maker-PO workflow. Letting the paper advance
    // while the order stays behind makes release unable to catch up (M2).
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は操作できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const acceptedAt = parseOptionalDate(body?.acceptedAt);
    if (!acceptedAt.ok) return context.json({ error: '受領日時が不正です', code: 'INVALID_DATE' }, 422);
    const acceptEvidenceId = optionalUuidInput(body?.evidenceDocumentVersionId);
    if (!acceptEvidenceId.ok) {
      return context.json({
        error: '引用された受領証跡のドキュメントバージョンIDが不正です',
        code: 'ACCEPT_EVIDENCE_DOCUMENT_VERSION_INVALID'
      }, 422);
    }

    // M8-OPER3: acceptance follows a proven send only, so the gate re-check
    // records its decision here — a withdrawal after the paper shipped is
    // recorded, never a retroactive refusal of work that already happened.
    const acceptRecheck = await dualApprovalRecheck({
      order: { id: order.id, projectId: order.projectId },
      orderStatus: order.status,
      poId,
      stage: 'maker_po:accept_evidence',
      actorUserId: user.id,
      now: new Date()
    });
    if (acceptRecheck) return context.json(acceptRecheck, 422);

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: existing.filmSupplyOrderId,
          expectedStatus: order.status
        });
        const [po] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!po) throw new MakerPoStateConflict();
        const poStatus = validateMakerPoStatus(po.status);
        if (!poStatus.ok) return { kind: 'error' as const, code: poStatus.code, message: poStatus.message };

        // MAKER_PO_ACCEPTED is only reachable from MAKER_PO_SENT_MANUALLY, and
        // only through a verified acceptance evidence document (T-22).
        const acceptTransition = transitionMakerPurchaseOrder(poStatus.value, 'MAKER_PO_ACCEPTED');
        if (!acceptTransition.ok) {
          return {
            kind: 'blocked' as const,
            code: 'MAKER_PO_TRANSITION_BLOCKED' as const,
            from: poStatus.value,
            message: `a maker purchase order in ${poStatus.value} cannot be accepted; acceptance follows a proven send only`
          };
        }

        const requestedEvidenceId = typeof body?.evidenceDocumentVersionId === 'string'
          && body.evidenceDocumentVersionId.length > 0
          ? body.evidenceDocumentVersionId as string
          : null;
        const evaluation = evaluateMakerPoAcceptEvidence({
          evidenceDocumentVersionId: requestedEvidenceId,
          attachmentHashes: body?.attachmentHashes,
          acceptedAt: acceptedAt.date
        }, {
          order: { id: order.id, projectId: order.projectId },
          // M8-HARDEN FIX B2 (d): the acceptance evidence must be bound to THIS
          // maker PO — one order can hold a cancelled and a live paper, and the
          // two must never be closed by the same document.
          makerPurchaseOrderId: poId,
          snapshotOrder: { id: (po.snapshot as MakerPoSnapshot).order.id },
          evidenceDocument: requestedEvidenceId
            ? await loadMakerPoEvidenceDocument(tx, requestedEvidenceId)
            : null
        });

        if (!evaluation.ok) {
          // A refused acceptance persists nothing: MAKER_PO_ACCEPTED is only
          // ever reached behind a verified acceptance document (T-22).
          if (evaluation.outcome === 'invalid_request') {
            return { kind: 'invalid' as const, code: evaluation.code, message: evaluation.message };
          }
          return { kind: 'refused' as const, evaluation };
        }

        // M8-OPERATOR FIX 2: the confirmation names the provisional records it
        // closes, so the paper trail shows the acceptance was first written down
        // by staff and only later confirmed by the representative.
        const provisionalEvents = await tx.select({ id: makerPoEvents.id })
          .from(makerPoEvents)
          .where(and(
            eq(makerPoEvents.makerPurchaseOrderId, poId),
            eq(makerPoEvents.provisional, true)
          ))
          .orderBy(makerPoEvents.recordedAt, makerPoEvents.id);
        const precededByProvisional = provisionalEvents.length > 0;
        const provisionalEventId = precededByProvisional ? provisionalEvents.at(-1)!.id : null;

        const updated = await tx.update(makerPurchaseOrders).set({ status: 'MAKER_PO_ACCEPTED', updatedAt: now })
          .where(and(eq(makerPurchaseOrders.id, poId), eq(makerPurchaseOrders.status, poStatus.value)))
          .returning({ id: makerPurchaseOrders.id });
        if (updated.length === 0) throw new MakerPoStateConflict();

        const acceptEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'ACCEPT_EVIDENCE_REGISTERED' as const,
          evidenceDocumentVersionId: evaluation.evidenceDocumentVersionId,
          attachmentHashes: evaluation.attachmentHashes,
          sentAt: evaluation.acceptedAt instanceof Date
            ? evaluation.acceptedAt
            : evaluation.acceptedAt === null
              ? null
              : new Date(evaluation.acceptedAt),
          verificationStatus: evaluation.verificationStatus,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(acceptEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_ACCEPT_EVIDENCE_REGISTERED',
          entityType: 'maker_po_event',
          entityId: acceptEvent.id,
          beforeState: { status: poStatus.value },
          afterState: {
            status: 'MAKER_PO_ACCEPTED',
            event: acceptEvent,
            precededByProvisional,
            provisionalEventId
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:accept_evidence', makerPurchaseOrderId: poId }
        });
        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_STATUS_CHANGED',
          entityType: 'maker_purchase_order',
          entityId: poId,
          beforeState: { status: poStatus.value },
          afterState: { status: 'MAKER_PO_ACCEPTED' },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:accept_evidence' }
        });

        await mirrorMakerPoFilmOrderTransition(tx, {
          projectId: order.projectId,
          actorUserId: user.id,
          filmSupplyOrderId: po.filmSupplyOrderId,
          expectedStatus: order.status,
          nextStatus: 'MAKER_PO_ACCEPTED',
          operation: 'maker_po:accept_evidence',
          reason: 'maker_po_accepted',
          occurredAt: now
        });

        return {
          kind: 'applied' as const,
          status: 'MAKER_PO_ACCEPTED' as const,
          event: acceptEvent,
          precededByProvisional,
          provisionalEventId,
          purchaseOrder: buildMakerPoViewForRole(user.role, {
            id: poId,
            filmSupplyOrderId: po.filmSupplyOrderId,
            snapshot: po.snapshot as MakerPoSnapshot,
            snapshotSha256: po.snapshotSha256,
            status: 'MAKER_PO_ACCEPTED',
            ceoApprovedByUserId: po.ceoApprovedByUserId,
            ceoApprovedAt: po.ceoApprovedAt,
            createdByUserId: po.createdByUserId,
            createdAt: po.createdAt,
            updatedAt: now
          })
        };
      });

      if (outcome.kind === 'error') return context.json({ error: outcome.message, code: outcome.code }, 422);
      if (outcome.kind === 'blocked') {
        return context.json({ error: outcome.message, code: outcome.code, from: outcome.from }, 422);
      }
      if (outcome.kind === 'invalid') return context.json({ error: outcome.message, code: outcome.code }, 422);
      if (outcome.kind === 'refused') {
        return context.json({ error: outcome.evaluation.message, code: outcome.evaluation.code }, 422);
      }
      return context.json({
        status: outcome.status,
        event: outcome.event,
        precededByProvisional: outcome.precededByProvisional,
        provisionalEventId: outcome.provisionalEventId,
        purchaseOrder: outcome.purchaseOrder
      }, 200);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // M8-OPERATOR FIX 1: both maker PO reads answer by role (see maker-po-view.ts).
  // The rows are selected once and never rewritten; only the answer is narrowed,
  // so an admin still reads the frozen paper while staff and viewer cannot.
  app.get('/api/maker-purchase-orders/:poId', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [po] = await db.select().from(makerPurchaseOrders).where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!po) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select({ projectId: filmSupplyOrders.projectId })
      .from(filmSupplyOrders).where(eq(filmSupplyOrders.id, po.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:read', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const events = await db.select().from(makerPoEvents)
      .where(eq(makerPoEvents.makerPurchaseOrderId, poId))
      .orderBy(makerPoEvents.recordedAt, makerPoEvents.id);
    const numbers = await loadMakerPoDisplayNumbers(db, [po.id]);
    return context.json({
      purchaseOrder: buildMakerPoViewForRole(user.role, po as MakerPoRecord),
      events: events.map((event) => buildMakerPoEventViewForRole(user.role, event as MakerPoEventRecord)),
      displayNumber: numbers.get(po.id) ?? null
    });
  });

  app.get('/api/film-supply-orders/:orderId/maker-purchase-orders', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select({ projectId: filmSupplyOrders.projectId })
      .from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:read', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const rows = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.filmSupplyOrderId, orderId))
      .orderBy(desc(makerPurchaseOrders.createdAt));
    const numbers = await loadMakerPoDisplayNumbers(db, rows.map((row) => row.id));
    return context.json({
      makerPurchaseOrders: rows.map((row) => buildMakerPoViewForRole(user.role, row as MakerPoRecord)),
      displayNumbers: Object.fromEntries(numbers)
    });
  });

  // M8-OPERATOR FIX 2: the provisional acceptance. A staff member writes down
  // that the maker reported receipt; the event is flagged provisional, the PO
  // status never moves, and the representative's final acceptance later names
  // the provisional record it confirms. Nothing here can close the paper.
  app.post('/api/maker-purchase-orders/:poId/provisional-acceptance', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const poId = context.req.param('poId');
    if (!isUuid(poId)) {
      return context.json({
        error: '経路パラメータ（poId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [existing] = await db.select().from(makerPurchaseOrders)
      .where(eq(makerPurchaseOrders.id, poId)).limit(1);
    if (!existing) return context.json({ error: 'メーカー発注書が見つかりません', code: 'MAKER_PO_NOT_FOUND' }, 404);
    const [order] = await db.select().from(filmSupplyOrders)
      .where(eq(filmSupplyOrders.id, existing.filmSupplyOrderId)).limit(1);
    if (!order) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:accept_provisional', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    // A hold freezes the whole maker-PO workflow. Letting the paper advance
    // while the order stays behind makes release unable to catch up (M2).
    if (String(order.status) === 'CANCELLED') {
      return context.json({
        error: '取消終了した発注のメーカー発注書は操作できません',
        code: 'FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }
    if (isFrozenFilmOrderStatus(order.status)) {
      return context.json({
        error: '保留・見直し中の発注のメーカー発注書は進められません。状態を解決後に記録してください',
        code: 'ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED',
        orderStatus: order.status
      }, 409);
    }

    const body = await context.req.json().catch(() => null) as any;
    const acceptedAt = parseOptionalDate(body?.acceptedAt);
    if (!acceptedAt.ok) return context.json({ error: '受領日時が不正です', code: 'INVALID_DATE' }, 422);

    const now = new Date();
    try {
      const outcome = await db.transaction(async (tx) => {
        await lockMakerPoOrderForProgressive(tx, {
          filmSupplyOrderId: existing.filmSupplyOrderId,
          expectedStatus: order.status
        });
        const [po] = await tx.select().from(makerPurchaseOrders)
          .where(eq(makerPurchaseOrders.id, poId)).limit(1).for('update');
        if (!po) throw new MakerPoStateConflict();
        const poStatus = validateMakerPoStatus(po.status);
        if (!poStatus.ok) return { kind: 'error' as const, code: poStatus.code, message: poStatus.message };

        // A provisional acceptance only makes sense once the send is proven:
        // the same reachability the final acceptance requires, without the
        // status change.
        const reachable = transitionMakerPurchaseOrder(poStatus.value, 'MAKER_PO_ACCEPTED');
        if (!reachable.ok) {
          return {
            kind: 'blocked' as const,
            code: 'MAKER_PO_TRANSITION_BLOCKED' as const,
            from: poStatus.value,
            message: `a maker purchase order in ${poStatus.value} cannot record a provisional acceptance; a proven send comes first`
          };
        }

        const provisionalEvent = {
          id: uuidv7(now),
          makerPurchaseOrderId: poId,
          eventType: 'MAKER_PO_ACCEPT_RECORDED_PROVISIONAL' as const,
          sentAt: acceptedAt.date,
          verificationStatus: 'UNVERIFIED' as const,
          provisional: true,
          recordedByUserId: user.id,
          recordedAt: now
        };
        await tx.insert(makerPoEvents).values(provisionalEvent);

        await recordAuditEvent(tx, {
          projectId: order.projectId,
          id: uuidv7(now),
          actorUserId: user.id,
          action: 'MAKER_PO_ACCEPT_RECORDED_PROVISIONAL',
          entityType: 'maker_po_event',
          entityId: provisionalEvent.id,
          beforeState: { status: poStatus.value },
          afterState: {
            status: poStatus.value,
            eventType: provisionalEvent.eventType,
            provisional: true,
            recordedByUserId: user.id
          },
          occurredAt: now,
          requestMetadata: { operation: 'maker_po:accept_provisional', makerPurchaseOrderId: poId }
        });

        return {
          kind: 'applied' as const,
          event: provisionalEvent,
          purchaseOrder: buildMakerPoViewForRole(user.role, po as MakerPoRecord)
        };
      });

      if (outcome.kind === 'error') return context.json({ error: outcome.message, code: outcome.code }, 422);
      if (outcome.kind === 'blocked') {
        return context.json({ error: outcome.message, code: outcome.code, from: outcome.from }, 422);
      }
      return context.json({
        status: outcome.purchaseOrder.status,
        provisional: true,
        event: outcome.event,
        purchaseOrder: outcome.purchaseOrder
      }, 201);
    } catch (error) {
      if (isPostgresDeadlockError(error)) {
        return context.json({ error: '発注状態の処理でロック競合が発生しました', code: 'MAKER_PO_LOCK_CONFLICT' }, 409);
      }
      if (error instanceof MakerPoStateConflict) {

        return context.json({ error: 'メーカー発注書の状態が既に変わっています', code: 'MAKER_PO_STATE_CHANGED' }, 422);
      }
      throw error;
    }
  });

  // P7 pay: 入金確認 is a manual, recording-only fact. It does not move the
  // order and does not participate in any approval gate. The order row lock is
  // the same lock used by payment terms and transitions, so a confirmation,
  // a revocation and an order-state change serialize; the losing repeat sees
  // the winner's value and answers idempotently without a second audit row.
  app.post('/api/film-supply-orders/:orderId/payment-confirmation', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:confirm_payment', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
      if (!locked || locked.deletedAt) return { kind: 'gone' as const };
      if (String(locked.status) === 'CANCELLED') return { kind: 'cancelled' as const };
      const before = locked.paymentConfirmedAt ?? null;
      if (before) return { kind: 'unchanged' as const, paymentConfirmedAt: before, orderStatus: locked.status };
      await tx.update(filmSupplyOrders).set({
        // This fact must not advance the order's queue/bookkeeping timestamp;
        // representative ordering and the approval-card delivery stamp read it.
        paymentConfirmedAt: now
      }).where(eq(filmSupplyOrders.id, orderId));
      await recordAuditEvent(tx, {
        projectId: locked.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED',
        entityType: 'film_supply_order',
        entityId: orderId,
        beforeState: { paymentConfirmedAt: null },
        afterState: { paymentConfirmedAt: now.toISOString() },
        occurredAt: now,
        requestMetadata: {
          operation: 'film_order:confirm_payment',
          actorRole: user.role,
          orderStatus: locked.status
        }
      });
      return { kind: 'recorded' as const, paymentConfirmedAt: now, orderStatus: locked.status };
    });

    if (outcome.kind === 'gone') return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    if (outcome.kind === 'cancelled') {
      return context.json({
        error: ERROR_MESSAGES_JA.PAYMENT_CONFIRMATION_ORDER_CANCELLED,
        code: 'PAYMENT_CONFIRMATION_ORDER_CANCELLED'
      }, 422);
    }
    return context.json({
      orderId,
      orderStatus: outcome.orderStatus,
      paymentConfirmedAt: outcome.paymentConfirmedAt.toISOString(),
      changed: outcome.kind === 'recorded'
    }, outcome.kind === 'recorded' ? 201 : 200);
  });

  app.delete('/api/film-supply-orders/:orderId/payment-confirmation', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'film_order:confirm_payment', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select().from(filmSupplyOrders)
        .where(eq(filmSupplyOrders.id, orderId)).limit(1).for('update');
      if (!locked || locked.deletedAt) return { kind: 'gone' as const };
      const before = locked.paymentConfirmedAt ?? null;
      if (!before) return { kind: 'missing' as const };
      await tx.update(filmSupplyOrders).set({
        paymentConfirmedAt: null,
        // Revocation is audit-visible but is not an order fact change.
      }).where(eq(filmSupplyOrders.id, orderId));
      await recordAuditEvent(tx, {
        projectId: locked.projectId,
        id: uuidv7(now),
        actorUserId: user.id,
        action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMATION_REVOKED',
        entityType: 'film_supply_order',
        entityId: orderId,
        beforeState: { paymentConfirmedAt: before.toISOString() },
        afterState: { paymentConfirmedAt: null },
        occurredAt: now,
        requestMetadata: {
          operation: 'film_order:confirm_payment:revoke',
          actorRole: user.role,
          orderStatus: locked.status
        }
      });
      return { kind: 'revoked' as const, paymentConfirmedAt: before, orderStatus: locked.status };
    });

    if (outcome.kind === 'gone') return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    if (outcome.kind === 'missing') {
      return context.json({
        error: ERROR_MESSAGES_JA.PAYMENT_CONFIRMATION_NOT_RECORDED,
        code: 'PAYMENT_CONFIRMATION_NOT_RECORDED'
      }, 422);
    }
    return context.json({
      orderId,
      orderStatus: outcome.orderStatus,
      revokedPaymentConfirmedAt: outcome.paymentConfirmedAt.toISOString(),
      paymentConfirmedAt: null,
      changed: true
    }, 200);
  });

  // M8-OPERATOR FIX 3: the G6 payment gate as a read, so the 大代表承認 screen
  // can show 決済条件の状態 and the block reason before anyone tries to approve.
  // The gate answers only whether the recorded terms open the approval; it is
  // never a statement that money arrived.
  app.get('/api/film-supply-orders/:orderId/payment-gate', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401);
    const orderId = context.req.param('orderId');
    if (!isUuid(orderId)) {
      return context.json({
        error: '経路パラメータ（orderId）はUUIDである必要があります',
        code: 'INVALID_PATH_PARAMETER'
      }, 400);
    }

    const [order] = await db.select().from(filmSupplyOrders).where(eq(filmSupplyOrders.id, orderId)).limit(1);
    if (!order || order.deletedAt) return context.json({ error: 'フィルム発注が見つかりません', code: 'FILM_SUPPLY_ORDER_NOT_FOUND' }, 404);
    const decision = canPerform(toActor(user), 'maker_po:read', 'F1', order.projectId);
    if (!decision.allowed) return context.json({ error: '権限がありません', code: 'FORBIDDEN' }, 403);

    const paymentGate = evaluatePaymentGate({ paymentTerms: order.paymentTerms });
    return context.json({
      orderId,
      orderStatus: order.status,
      paymentTerms: paymentGate.paymentTerms,
      gate: paymentGate.ok
        ? { satisfied: true, gatedOn: paymentGate.gatedOn, code: null, reason: null }
        : {
            satisfied: false,
            gatedOn: null,
            code: paymentGate.code,
            reason: paymentGate.message
          },
      /**
       * 入金確認（檢証）is the separate manual step recorded by the
       * payment-confirmation routes above. Recording paymentTerms='prepaid'
       * is a *term*, never a confirmation.
       */
      paymentConfirmedAt: order.paymentConfirmedAt ?? null
    });
  });

  // P2 (representative approval 2026-11-21): delivery dates, seven PO facts,
  // maker master, display language, evidence metadata. See p2-routes.ts.
  registerP2Routes(app, { db, recordAuditEvent });
  // P4 N1: project assignments (admin only, audited). See p4-routes.ts.
  registerP4Routes(app, { db, recordAuditEvent });
  registerP5Routes(app, { db, recordAuditEvent });
  registerUserRoutes(app, { db, recordAuditEvent });
  registerExportRoutes(app, { db, recordAuditEvent, snapshotIdleTimeoutMs: exportSnapshotIdleTimeoutMs, snapshotMaxLifetimeMs: exportSnapshotMaxLifetimeMs });
  registerSearchRoutes(app, { db });
  registerRecordsRoutes(app, { db });

  return app;
}

/**
 * Reuses the physical file that already holds these bytes when it is present
 * (T-26); otherwise writes them once under a fresh random path.
 */
async function resolveStoragePath(
  storageRoot: string,
  sha256: string,
  bytes: Buffer,
  knownPath?: string
): Promise<string> {
  if (knownPath) {
    try {
      await stat(knownPath);
      return knownPath;
    } catch {
      // The physical file is gone (e.g. storage wiped while the DB survived):
      // fall through and store the bytes again under a new random path.
    }
  }
  const stored = await writeStoredFile(storageRoot, sha256, bytes);
  return stored.storagePath;
}

function randomHex(length: number): string {
  return Array.from(randomBytes(Math.ceil(length / 2)), (byte) => byte.toString(16).padStart(2, '0'))
    .join('')
    .slice(0, length)
    .toUpperCase();
}
