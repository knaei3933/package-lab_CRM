import { callApi } from './api';
import { isMissingRoute } from './approval-card';
import { formatAmount } from './number-format';
import { senderStatusOf, senderWarningsOf } from './sender-check';
import type { SenderCheckStatus, SenderWarning } from './sender-check';
import type { ProjectSummary } from './project-data';

/**
 * UI batch E (F-23): the representative's decisions waiting across projects —
 * read right after login, so a 代表者の対応待ち no longer depends on opening
 * the right project first. The server's own queue is the source; the fallback
 * (an API without that route) reads each project's order table once — never the
 * audit log, whose 500-row window drops every order and change past it (p7/queue) — up to
 * REPRESENTATIVE_QUEUE_PROJECT_LIMIT projects; the API decides what the admin
 * may read, and every record is still made on the project's screens.
 */
export const REPRESENTATIVE_QUEUE_PROJECT_LIMIT = 30;

/** Order states whose next step is the representative's, and that step in words. */
export const REPRESENTATIVE_WORK: Readonly<Record<string, string>> = {
  // P4 N14 (P-6): drafting the maker paper is staff work; the representative's part is the 代表承認 of the drafted paper.
  DUAL_APPROVED: 'メーカー発注書の代表承認（作成は担当者・校了済み）',
  MAKER_PO_READY: 'メーカー発注書の代表承認（作成は担当者）',
  // Review L4: shared step — the representative's part comes after the staff record and the evidence.
  MAKER_PO_SENT_MANUALLY: '受入の最終確認（担当者の仮記録・受領証跡のあと）',
  ON_HOLD: '保留の解除（理由の確認）',
  CANCELLATION_REVIEW: '取消確認の処理'
};

export interface RepresentativeTask {
  projectId: string;
  /** P1 R25: the project code — the row links to /p/{code}/o/{orderCode}. */
  projectCode: string;
  orderId: string;
  projectLabel: string;
  orderCode: string;
  status: string;
  work: string;
  /** P1 R25 (server queue): the kind of work, the step it opens, the facts of the row. */
  kind?: string | undefined;
  step?: number | null | undefined;
  amount?: string | null | undefined;
  waitingSince?: string | null | undefined;
  requestedBy?: string | null | undefined;
  /** P2 R32: the maker paper's number (MPO-2026-0001) when the queue item carries it. */
  displayNumber?: string | null | undefined;
  /** Set on a blocked row: why it cannot move, in one sentence. */
  blockedReason?: string | null | undefined;
  /**
   * P4 M13 / N11 (web2a): what of the order the row is about — 「顧客／デザイン 表面A」 (the server item's
   * organization and designKey), 「明細1／500 m」 for a delivery; null when the item has none.
   */
  target?: string | null | undefined;
  /** p4/web4 (web3 review L-4): the Korean twin of `target` (「명세1／500 m」), for a row that names no organization / design. */
  targetKo?: string | null | undefined;
  /** P4 M18: the order's 希望納期 / 納品予定日 (`YYYY-MM-DD`), when the queue item carries them. */
  requestedDeliveryDate?: string | null | undefined;
  plannedDeliveryDate?: string | null | undefined;
  /** P4 N11/M13: which organization and design the row is about (null: the row is about the whole order). */
  organization?: 'customer' | 'seven' | null | undefined;
  designKey?: string | null | undefined;
  /** P4 N4: the approval-evidence file of an 承認証跡の確認 row: name, From, uploader, the sender check. */
  evidence?: QueueEvidence | null | undefined;
  /** P4 N4: the sender warnings of that evidence (EVIDENCE_SENDER_DOMAIN_MISMATCH / …_UNVERIFIABLE). */
  warnings?: SenderWarning[] | undefined;
  /** N4(b) (2026-11-23): why the row is in the manual-check queue (「差出人のドメインが登録先と違います」), when the server says. */
  manualCheckReason?: string | null | undefined;
  /** Round 2 (M-1): the same paper was rejected before (an 承認証跡の確認 row). */
  previouslyRejected?: { verifierName: string | null; rejectedAt: string | null; reasonNote: string | null } | null | undefined;
  /** Round 2 (L-4): who rejected a stuck 却下 row's evidence, when and why (the representative's own queue). */
  rejection?: { verifierName: string | null; rejectedAt: string | null; reasonNote: string | null } | null | undefined;
  /** p4/web3 (c): the server's deepLink.step when it is a place, not a step number (`payment_terms`). */
  deepLinkStep?: string | null | undefined;
  /**
   * p4/web3 (c, server2 §1(2)): whether the 未定 can be fixed now (the PATCH in deepLink.action would pass);
   * false comes with the lock's message (保留・見直し中, or a CEO-approved paper). Undefined: not answered.
   */
  paymentTermsEditable?: boolean | undefined;
  paymentTermsLock?: { code: string; reason: string | null; message: string } | null | undefined;
}

export { PAYMENT_TERMS_ANCHOR } from './project-route';

/** p4/web3 (c): a row whose fix is the order's 支払条件 (from creation on — not step 7, which a DRAFT has not reached). */
export function opensPaymentTerms(task: Pick<RepresentativeTask, 'kind' | 'deepLinkStep'>): boolean {
  return task.deepLinkStep === 'payment_terms' || task.kind === 'payment_terms_undetermined';
}

export interface QueueEvidence {
  /** web2b review L-3: the declared issuer (the item's detail.evidenceIssuerEntity), shown with its label. */
  issuerEntity?: string | null | undefined;
  filename: string | null;
  fromAddress: string | null;
  uploadedBy: string | null;
  senderStatus: SenderCheckStatus | null;
}

export interface RepresentativeQueue {
  tasks: RepresentativeTask[];
  /** Projects whose orders could not be read (named, never silently skipped). */
  unreadProjects: string[];
  /** Projects beyond the limit, not read. */
  skippedProjects: number;
  /** Review M1: the project list itself could not be read — nothing can be claimed. */
  listError?: string | null | undefined;
  /** P1 R25: stuck items the representative can fix (server queue only). */
  blocked?: RepresentativeTask[] | undefined;
  /** Where the queue came from: the server's own queue (complete) or the web's per-project read. */
  source?: 'server' | 'web' | undefined;
  /**
   * p7/queue (review M-1 / L-4): the queue was cut at `limit` rows per kind of work — what is listed is the oldest
   * waiting, not everything. `kinds` names (in the row's own words) the kinds that reached the limit; empty when the
   * server only said `truncated` (then the note says it for the queue as a whole). The API gives one `truncated` flag
   * for the whole answer, so `kinds` are the kinds that MAY be cut (listed up to the limit — a kind at exactly the limit
   * may be complete), never a claim that a kind was cut. `cutKinds` are the kinds known to be cut (only the web's own
   * fallback knows).
   */
  cap?: { limit: number | null; kinds: string[]; cutKinds?: string[] | undefined } | null | undefined;
}

/** The server's per-kind row limit when the web's fallback queue cuts the same way (L-4). */
export const REPRESENTATIVE_QUEUE_KIND_LIMIT = 100;

/** p7/queue (M-1 / L-4): the sentence that says the queue is cut, or null when it is not. Shown wherever the queue is. */
export function queueCapNote(queue: Pick<RepresentativeQueue, 'cap'>): string | null {
  const cap = queue.cap;
  if (!cap) return null;
  const limit = cap.limit !== null ? `種類ごとに${cap.limit}件まで・古いものから` : '種類ごとの上限まで・古いものから';
  const cut = cap.cutKinds && cap.cutKinds.length > 0 ? `上限で切れた種類: ${cap.cutKinds.join('、')}。` : '';
  const kinds = cap.kinds.length > 0 ? `上限まで出ていて切れたかもしれない種類: ${cap.kinds.join('、')}。` : '';
  return `一部しか出ていません（${limit}）。${cut}${kinds}残りは各案件の画面で確認してください。`;
}

/** P1 R25: the step each kind of representative work opens (/p/{案件}/o/{発注}?step=N). */
export const QUEUE_KIND_STEP: Readonly<Record<string, number | null>> = {
  approval_evidence_verification: 6,
  maker_po_creation: 7,
  maker_po_ceo_approval: 8,
  send_verification: 9,
  maker_po_final_acceptance: 10,
  hold_release: null,
  cancellation_review: null,
  cancellation_acknowledgement: null,
  // p4/web3 (c): opened at the order's 支払条件 (deepLink.step = payment_terms), whatever the step — see opensPaymentTerms.
  payment_terms_undetermined: null,
  // P4 H14: the representative confirms a delivery its uploader may not confirm (P-4).
  delivery_confirmation: 12,
  // P5 R1: a rejected approval evidence (stuck): the order's step 6, where the slot takes a new approval.
  approval_evidence_rejected: 6
};

/**
 * P4 H11: the Korean line of a queue row, by the kind of work (the server's `label` is Japanese
 * only; the kind is a code, so the dictionary lives here). The representative reads Korean
 * first (P-7). A kind this table does not know gets no Korean line (never a guess).
 */
export const QUEUE_KIND_KO: Readonly<Record<string, string>> = {
  approval_evidence_verification: '승인 증빙 확인',
  maker_po_creation: '제조사 발주서 작성',
  maker_po_ceo_approval: '제조사 발주서 대표 승인',
  send_verification: '송신 확인',
  maker_po_final_acceptance: '최종 수령 확인',
  hold_release: '보류 해제',
  cancellation_review: '취소 확인 처리',
  cancellation_acknowledgement: '취소 승인 기록',
  payment_terms_undetermined: '지불 조건 미정',
  delivery_confirmation: '납품 확인',
  approval_evidence_rejected: '각하한 승인 증빙의 교체'
};

/** The Korean status-based work line (the fallback queue's `work`). */
export const REPRESENTATIVE_WORK_KO: Readonly<Record<string, string>> = {
  DUAL_APPROVED: '제조사 발주서 대표 승인(작성은 담당자·교정 확정 완료)',
  MAKER_PO_READY: '제조사 발주서 대표 승인(작성은 담당자)',
  MAKER_PO_SENT_MANUALLY: '최종 수령 확인(담당자의 임시 기록·수령 증빙 후)',
  ON_HOLD: '보류 해제(사유 확인)',
  CANCELLATION_REVIEW: '취소 확인 처리'
};

export function taskWorkKo(task: Pick<RepresentativeTask, 'kind' | 'status'>): string | null {
  return (task.kind ? QUEUE_KIND_KO[task.kind] : undefined) ?? REPRESENTATIVE_WORK_KO[task.status] ?? null;
}

function record(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function str(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

const DUE_DATE_FORMAT = new Intl.DateTimeFormat('ja-JP', { month: 'numeric', day: 'numeric', timeZone: 'UTC' });

function calendarDate(value: unknown): string | null {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? value : null;
}

const ORGANIZATION_JA: Readonly<Record<string, string>> = { customer: '顧客', seven: 'セブン化学' };
const ORGANIZATION_KO: Readonly<Record<string, string>> = { customer: '고객', seven: '세븐화학' };

/**
 * P4 N11/M13: 「承認証跡の確認（顧客／表面A）」 — the row's title names the organization and the design, so two
 * rows of the same order are told apart (they used to read the same). A row about the whole order is unchanged.
 */
export function queueRowTitle(task: Pick<RepresentativeTask, 'work' | 'organization' | 'designKey'> & Partial<Pick<RepresentativeTask, 'target'>>): string {
  const parts = [task.organization ? ORGANIZATION_JA[task.organization] : null, task.designKey ?? null].filter((part): part is string => Boolean(part));
  if (parts.length > 0) return `${task.work}（${parts.join('／')}）`;
  // p4/web3 merge: web2a's delivery target 「明細1／500 m」 (a row with no organization / design) stays in the title.
  return task.target ? `${task.work}（${task.target}）` : task.work;
}

/** P4 N11/M13: a row's React key — two rows of one order (customer / seven, each design) must not share one. */
export function queueRowKey(task: Pick<RepresentativeTask, 'kind' | 'status' | 'projectId' | 'orderId' | 'organization' | 'designKey'> & Partial<Pick<RepresentativeTask, 'target'>>, prefix = ''): string {
  // p4/web3 merge: web2a's key also carried the target (two delivery lines of one order are two rows).
  return `${prefix}${task.kind ?? task.status}-${task.projectId}-${task.orderId}-${task.organization ?? ''}-${task.designKey ?? ''}-${task.target ?? ''}`;
}

/**
 * The Korean twin of the suffix (the organization only; a design name is never translated). A row that names
 * neither (a delivery line) takes its target 「명세1／500 m」 — the Japanese title carries it, so the Korean line must too.
 */
export function queueRowSuffixKo(task: Pick<RepresentativeTask, 'organization' | 'designKey'> & Partial<Pick<RepresentativeTask, 'targetKo'>>): string | null {
  const parts = [task.organization ? ORGANIZATION_KO[task.organization] : null, task.designKey ?? null].filter((part): part is string => Boolean(part));
  if (parts.length > 0) return `(${parts.join('／')})`;
  return task.targetKo ? `(${task.targetKo})` : null;
}

/**
 * P4 M18: 「希望納期 12/15（あと22日）」 — the date the customer wants the goods and how many days are left, in
 * Japan time. Past the date: 「（3日超過）」; the day itself: 「（今日）」. Null when the row has no 希望納期.
 */
export function queueDueText(task: Pick<RepresentativeTask, 'requestedDeliveryDate'>, now: Date): { text: string; late: boolean } | null {
  const date = task.requestedDeliveryDate;
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const today = new Date(now.getTime() + 9 * 3_600_000).toISOString().slice(0, 10);
  const left = Math.round((Date.parse(`${date}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
  if (Number.isNaN(left)) return null;
  const shown = DUE_DATE_FORMAT.format(new Date(`${date}T00:00:00Z`));
  if (left > 0) return { text: `希望納期 ${shown}（あと${left}日）`, late: false };
  if (left === 0) return { text: `希望納期 ${shown}（今日）`, late: false };
  return { text: `希望納期 ${shown}（${-left}日超過）`, late: true };
}

/** Pure: one row of GET /api/representative-queue (p1-server API_CONTRACT §3) in the screen's shape. */
export function taskFromServerItem(item: unknown, blocked = false): RepresentativeTask | null {
  const row = record(item);
  const project = record(row.project);
  const order = record(row.order);
  const paper = record(row.makerPurchaseOrder);
  const amounts = record(paper.amounts);
  const deepLink = record(row.deepLink);
  const reason = record(row.reason);
  const projectCode = str(project.code) ?? str(deepLink.projectCode);
  const orderCode = str(order.code) ?? str(deepLink.orderCode);
  if (!projectCode || !orderCode) return null;
  const kind = str(row.kind) ?? 'unknown';
  const detail = record(row.detail);
  const evidence = record(detail.evidence);
  const organization = str(row.organization);
  return {
    projectId: str(project.id) ?? '',
    projectCode,
    orderId: str(order.id) ?? '',
    projectLabel: str(project.name) ? `${projectCode}（${str(project.name)}）` : projectCode,
    orderCode,
    status: str(order.status) ?? '',
    work: str(row.label) ?? (blocked ? '止まっている' : '代表の作業'),
    kind,
    step: QUEUE_KIND_STEP[kind] ?? null,
    amount: str(amounts.display) ?? (str(amounts.totalAmount) ? formatAmount(str(amounts.currency), str(amounts.totalAmount)) : null),
    waitingSince: str(row.waitingSince),
    requestedBy: str(record(row.requestedBy).displayName),
    displayNumber: str(paper.displayNumber) ?? undefined,
    blockedReason: blocked ? str(reason.message) : null,
    target: queueTarget(row) ?? undefined,
    targetKo: queueTarget(row, 'ko') ?? undefined,
    requestedDeliveryDate: calendarDate(order.requestedDeliveryDate),
    plannedDeliveryDate: calendarDate(order.plannedDeliveryDate),
    organization: organization === 'customer' || organization === 'seven' ? organization : null,
    designKey: str(row.designKey),
    evidence: Object.keys(evidence).length > 0
      ? {
          ...(str(detail.evidenceIssuerEntity) ? { issuerEntity: str(detail.evidenceIssuerEntity) } : {}),
          filename: str(evidence.filename),
          fromAddress: str(evidence.fromAddress),
          uploadedBy: str(record(evidence.uploadedBy).displayName),
          senderStatus: senderStatusOf(evidence.senderDomainCheck)
        }
      : null,
    warnings: senderWarningsOf(detail.warnings),
    ...(kind === 'approval_evidence_verification' && Object.keys(record(detail.previouslyRejected)).length > 0
      ? { previouslyRejected: rejectionFacts(detail.previouslyRejected) }
      : {}),
    ...(kind === 'approval_evidence_rejected' && Object.keys(record(detail.rejection)).length > 0
      ? { rejection: rejectionFacts(detail.rejection) }
      : {}),
    // N4(b): the 承認証跡の確認 row's reason (other kinds keep their own lines).
    ...(!blocked && kind === 'approval_evidence_verification' && str(reason.message) ? { manualCheckReason: str(reason.message)!.slice(0, 200) } : {}),
    // p4/web3 (c): the one place-valued step the web routes by (other steps are the kind's number).
    ...(deepLink.step === 'payment_terms' ? { deepLinkStep: 'payment_terms' } : {}),
    ...(typeof row.paymentTermsEditable === 'boolean' ? { paymentTermsEditable: row.paymentTermsEditable } : {}),
    ...(paymentTermsLockOf(row.paymentTermsLock) ? { paymentTermsLock: paymentTermsLockOf(row.paymentTermsLock) } : {})
  };
}

/** Round 2 (M-1 / L-4): who rejected, when, why — plain text, bounded. */
function rejectionFacts(value: unknown): { verifierName: string | null; rejectedAt: string | null; reasonNote: string | null } {
  const row = record(value);
  return { verifierName: str(row.verifierName)?.slice(0, 100) ?? null, rejectedAt: str(row.rejectedAt), reasonNote: str(row.reasonNote)?.slice(0, 500) ?? null };
}

/**
 * p4/web4 (web3 review L-6): the Korean line of the server's lock message, by the lock's reason (the server answers the
 * Japanese message only). An unknown reason gets no Korean line (never a guess).
 */
export const PAYMENT_TERMS_LOCK_KO: Readonly<Record<string, string>> = {
  order_frozen: '보류·재검토 중이거나 취소 종료된 발주는 결제 조건을 바꿀 수 없습니다. 상태를 해결한 뒤 바꾸세요.',
  ceo_approved: '대표 승인이 끝난 메이커 발주서가 있어 결제 조건을 바꿀 수 없습니다. 바꾸려면 메이커 발주서를 취소하고 다시 만드세요.'
};

/** Pure: the blocked row's `paymentTermsLock` (server2 §1(2)), or null. The message is the server's plain text. */
function paymentTermsLockOf(value: unknown): { code: string; reason: string | null; message: string } | null {
  const lock = record(value);
  const code = str(lock.code);
  const message = str(lock.message);
  return code && message ? { code, reason: str(lock.reason), message: message.slice(0, 200) } : null;
}

/** P4 M13 / N11: 「顧客／表面A」 from organization + designKey; 「明細1・500 m」 for a delivery item (`'ko'`: 「명세1／500 m」). */
export function queueTarget(item: unknown, language: 'ja' | 'ko' = 'ja'): string | null {
  const row = record(item);
  const organization = str(row.organization);
  const designKey = str(row.designKey);
  const delivery = record(record(row.detail).delivery);
  const line = record(delivery.line);
  const ko = language === 'ko';
  const parts = [
    organization ? (ko ? ORGANIZATION_KO : ORGANIZATION_JA)[organization] ?? organization : null,
    designKey ? `${ko ? '디자인' : 'デザイン'} ${designKey}` : null,
    typeof line.lineNumber === 'number' ? `${ko ? '명세' : '明細'}${line.lineNumber}` : null,
    str(delivery.display)
  ].filter((part): part is string => part !== null);
  return parts.length > 0 ? parts.join('／') : null;
}

/** P1 R25: the server's queue (complete: manual checks too, H3), or null when the API has no such route. */
export async function loadServerRepresentativeQueue(): Promise<RepresentativeQueue | null> {
  const result = await callApi<unknown>('/api/representative-queue');
  if (!result.ok) {
    if (isMissingRoute(result) || result.status === 403) return null;
    return { tasks: [], unreadProjects: [], skippedProjects: 0, listError: result.error ?? '代表の作業を読み込めませんでした。', source: 'server' };
  }
  const data = record(result.data);
  const items = Array.isArray(data.items) ? data.items : [];
  const blocked = Array.isArray(data.blocked) ? data.blocked : [];
  const tasks = items.map((item) => taskFromServerItem(item)).filter((task): task is RepresentativeTask => task !== null);
  const blockedTasks = blocked.map((item) => taskFromServerItem(item, true)).filter((task): task is RepresentativeTask => task !== null);
  return {
    tasks,
    blocked: blockedTasks,
    unreadProjects: [],
    skippedProjects: 0,
    source: 'server',
    cap: data.truncated === true ? serverCap(data, tasks, blockedTasks) : null
  };
}

/** The label of the 支払条件 未定 rows the server lists apart (`blocked`), which `counts.byKind` does not count. */
const BLOCKED_KIND_LABEL = '支払条件が未定の発注（止まっている）';

/**
 * M-1 / L-A: the answer's `truncated` flag with the kinds that MAY be cut. The server cuts each query at `limit` rows and
 * sets one flag for all of them, and rows it drops after the cut can hide a cut query, so no kind can be proved cut from the
 * answer. A kind whose rows reach `limit` (counts.byKind, and the `blocked` rows beside it, counted by the same rule) is
 * named as "may be cut"; a kind below the limit was read whole and is never named. With no such kind the note speaks
 * for the queue as a whole.
 */
function serverCap(data: Record<string, unknown>, tasks: readonly RepresentativeTask[], blockedTasks: readonly RepresentativeTask[]): { limit: number | null; kinds: string[] } {
  const limit = typeof data.limit === 'number' && Number.isInteger(data.limit) && data.limit > 0 ? data.limit : null;
  if (limit === null) return { limit, kinds: [] };
  const byKind = record(record(data.counts).byKind);
  const kinds = Object.entries(byKind)
    .filter(([, count]) => typeof count === 'number' && count >= limit)
    .map(([kind]) => tasks.find((task) => task.kind === kind)?.work ?? kind);
  // L3-1: the `blocked` rows hold more than one kind (支払条件が未定, 却下した承認証跡の差し替え); each kind is counted on its own
  // against the limit, never the sum of them.
  const blockedByKind = new Map<string, RepresentativeTask[]>();
  for (const task of blockedTasks) blockedByKind.set(task.kind ?? 'unknown', [...(blockedByKind.get(task.kind ?? 'unknown') ?? []), task]);
  for (const [kind, rows] of blockedByKind) {
    if (rows.length >= limit) kinds.push(kind === 'payment_terms_undetermined' ? BLOCKED_KIND_LABEL : rows[0]!.work);
  }
  return { limit, kinds: [...new Set(kinds)] };
}

/** Review M1: the queue when the project list read failed. */
export function failedRepresentativeQueue(error: string): RepresentativeQueue {
  return { tasks: [], unreadProjects: [], skippedProjects: 0, listError: error };
}

/** The order step a status's representative work opens (fallback queue). */
const STATUS_STEP: Readonly<Record<string, number | null>> = {
  DUAL_APPROVED: 7,
  MAKER_PO_READY: 7,
  MAKER_PO_SENT_MANUALLY: 10,
  ON_HOLD: null,
  CANCELLATION_REVIEW: null
};

/** A moment read from an API timestamp: whole milliseconds, and the fraction digits for ties below a millisecond. */
interface Instant { ms: number; fraction: string }

/**
 * L-D: an API timestamp read as a moment, not as text. Accepts `T` or a space before the time, 0–9 fraction digits and
 * any of Z / +HH / +HHMM / +HH:MM; a value with no zone is read as UTC (the API always writes one). Anything else is null.
 */
export function parseInstant(value: unknown): Instant | null {
  if (typeof value !== 'string') return null;
  const match = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,9}))?(Z|z|[+-]\d{2}(?::?\d{2})?)?$/.exec(value.trim());
  if (!match) return null;
  const zone = match[4];
  const offset = !zone || zone === 'Z' || zone === 'z' ? 'Z' : zone.length === 3 ? `${zone}:00` : zone.length === 5 ? `${zone.slice(0, 3)}:${zone.slice(3)}` : zone;
  const ms = Date.parse(`${match[1]}T${match[2]}${offset}`);
  return Number.isNaN(ms) ? null : { ms, fraction: (match[3] ?? '').padEnd(9, '0') };
}

/**
 * L-D: earlier first; a value that cannot be read as a moment sorts after every readable one (so a bad row never
 * jumps the queue); equal moments (and two unreadable values) fall to the id.
 */
export function compareInstantThenId(a: { at: unknown; id: string }, b: { at: unknown; id: string }): number {
  const x = parseInstant(a.at);
  const y = parseInstant(b.at);
  if (x && y) {
    if (x.ms !== y.ms) return x.ms < y.ms ? -1 : 1;
    if (x.fraction !== y.fraction) return x.fraction < y.fraction ? -1 : 1;
  } else if (x || y) {
    return x ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

interface OrderTableRow { id: string; code: string; status: string; createdAt: string | null; updatedAt: string | null }

/** The rows of a project's order table in creation order; null when a row has no id or status (the read is not trusted). */
function orderRowsOf(rows: readonly unknown[]): OrderTableRow[] | null {
  const orders: OrderTableRow[] = [];
  for (const value of rows) {
    const row = record(value);
    const id = str(row.id);
    const status = str(row.status);
    if (!id || !status) return null;
    orders.push({ id, code: str(row.code) ?? '（コード未記録）', status, createdAt: str(row.createdAt), updatedAt: str(row.updatedAt) });
  }
  // L-3 / L-D: the table answers by code; the queue lists a project's orders in the order they were created.
  return orders.sort((a, b) => compareInstantThenId({ at: a.createdAt, id: a.id }, { at: b.createdAt, id: b.id }));
}

/** The tasks of one project's orders, in the order given (the fallback gives them in creation order). */
export function representativeTasks(
  project: Pick<ProjectSummary, 'id' | 'code' | 'name'>,
  orders: ReadonlyArray<{ id: string; code: string; status: string }>
): RepresentativeTask[] {
  return orders.flatMap((order) => {
    const work = REPRESENTATIVE_WORK[order.status];
    return work
      ? [{ projectId: project.id, projectCode: project.code, orderId: order.id, projectLabel: `${project.code}（${project.name}）`, orderCode: order.code, status: order.status, work, step: STATUS_STEP[order.status] ?? null }]
      : [];
  });
}

export async function loadRepresentativeQueue(
  projects: readonly ProjectSummary[],
  options: { server?: boolean } = {}
): Promise<RepresentativeQueue> {
  if (options.server) {
    const server = await loadServerRepresentativeQueue();
    if (server) {
      const allowed = new Set(projects.map((project) => project.id));
      // The server lists every project; the caller may have left one out (the open one).
      return {
        ...server,
        tasks: server.tasks.filter((task) => !task.projectId || allowed.has(task.projectId)),
        blocked: (server.blocked ?? []).filter((task) => !task.projectId || allowed.has(task.projectId))
      };
    }
  }
  const read = projects.slice(0, REPRESENTATIVE_QUEUE_PROJECT_LIMIT);
  // p7/queue: the order table itself (default answer: every live order of the project, no page limit),
  // so the answer does not depend on how many audit rows the project has grown.
  const answers = await Promise.all(read.map((project) => callApi<{ orders: unknown }>(
    `/api/projects/${encodeURIComponent(project.id)}/film-supply-orders`
  )));
  const entries: Array<{ task: RepresentativeTask; updatedAt: string | null }> = [];
  const unreadProjects: string[] = [];
  read.forEach((project, index) => {
    const answer = answers[index];
    const orders = answer?.ok && answer.data && Array.isArray(answer.data.orders) ? orderRowsOf(answer.data.orders) : null;
    if (!orders) {
      unreadProjects.push(project.code);
      return;
    }
    const updatedAtOf = new Map(orders.map((order) => [order.id, order.updatedAt]));
    for (const task of representativeTasks(project, orders)) entries.push({ task, updatedAt: updatedAtOf.get(task.orderId) ?? null });
  });
  // L-4 / L-C: the same cut as the server's queue — REPRESENTATIVE_QUEUE_KIND_LIMIT rows per kind of work (here, per
  // status) chosen the way the server chooses them: across all projects, by updatedAt then id, earliest first. The kept rows
  // are listed in the project / creation order they were read in. (Only ON_HOLD and CANCELLATION_REVIEW are the server's own
  // kinds; the other statuses are this fallback's own reading of the table, so for them there is no server row to match.)
  const keep = new Set<RepresentativeTask>();
  const cutWork = new Set<string>();
  const byStatus = new Map<string, typeof entries>();
  for (const entry of entries) byStatus.set(entry.task.status, [...(byStatus.get(entry.task.status) ?? []), entry]);
  for (const group of byStatus.values()) {
    const ranked = [...group].sort((a, b) => compareInstantThenId({ at: a.updatedAt, id: a.task.orderId }, { at: b.updatedAt, id: b.task.orderId }));
    ranked.forEach((entry, rank) => {
      if (rank < REPRESENTATIVE_QUEUE_KIND_LIMIT) keep.add(entry.task);
      else cutWork.add(entry.task.work);
    });
  }
  const capped = entries.map((entry) => entry.task).filter((task) => keep.has(task));
  return {
    tasks: capped,
    unreadProjects,
    skippedProjects: Math.max(0, projects.length - read.length),
    source: 'web',
    cap: cutWork.size > 0 ? { limit: REPRESENTATIVE_QUEUE_KIND_LIMIT, kinds: [], cutKinds: [...cutWork] } : null
  };
}
