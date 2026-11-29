'use server';

import { revalidatePath } from 'next/cache';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { FILM_UNITS, FILLING_UNITS, OFFICIAL_ARTIFACT_DOCUMENT_TYPES, isAcceptedQuantity } from '@kanei/core';
import { readQuantityText } from '../lib/form-validation';
import { callApi, PROJECT_COOKIE } from '../lib/api';
import { isSettledRefusal, recordIdOf, refreshesListOn, refusalState } from '../lib/action-result';
import { refuseIfProjectSwitched, writeProjectOf } from '../lib/project-guard';
import { LAST_PROJECT_COOKIE, LAST_PROJECT_COOKIE_OPTIONS, projectPath } from '../lib/project-route';
import { idempotencyKeyOf } from '../lib/project-context';
import { pickedProjectId, PICKER_CURRENT_PROJECT_FIELD } from '../lib/project-picker-intent';
import { duplicateRefusal } from '../lib/duplicate-check';
import { webErrorText } from '../lib/error-dictionary';
import type { DuplicateKind } from '../lib/duplicate-check';
import { offsetDateTimeField } from '../lib/datetime';
import { ARTWORK_REVISION_LIVE_PAPER_REFUSAL } from '../lib/maker-po-data';
import type { ActionState } from '../lib/types';
import { unitLabel } from '../lib/vocabulary';
import { deliveryDatesFromForm } from '../lib/delivery-dates';
import { EVIDENCE_NOTE_FIELD } from '../lib/transition-evidence';
import { DELIVERY_EVIDENCE_BOUND_CODE, deliveryEvidenceBoundState } from '../lib/step-messages';
import { PAYMENT_TERMS_DISPLAY, PAYMENT_TERMS_LOCKED_MESSAGES, PAYMENT_TERMS_REQUIRED_MESSAGE, SHARED_EVIDENCE_REASON_MESSAGE } from '../lib/form-messages';

/**
 * M6 operator UI server actions: thin forms-over-API adapters. Each action
 * reads the form, posts to the existing apps/api endpoint with the operator's
 * session cookie, and reports the API's own Japanese message back to the
 * screen. Nothing here re-implements a rule the API already enforces; the UI
 * only passes data through and refreshes the list after a write.
 */

function field(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

function flag(formData: FormData, key: string): boolean {
  const value = formData.get(key);
  return value === 'on' || value === 'true';
}

function optionalField(formData: FormData, key: string): string | undefined {
  const value = field(formData, key);
  return value.length > 0 ? value : undefined;
}

const dateTimeField = offsetDateTimeField;

/**
 * P1 R20: the project a write goes to is the one its screen was drawn for
 * (/p/{案件コード}, carried by the form) — never a cookie. refuseIfProjectSwitched
 * has already refused a form without it.
 */
async function requireProjectId(formData: FormData): Promise<string | ActionState> {
  const projectId = writeProjectOf(formData);
  if (!projectId) {
    return { ok: false, message: '案件が選択されていません。上部の「案件の選択」で案件IDを入力してください。' };
  }
  return projectId;
}

function isProjectId(value: string | ActionState): value is string {
  return typeof value === 'string';
}

const PAYMENT_TERMS_VALUES: readonly string[] = ['prepaid', 'on_delivery', 'undetermined'];

const PAYMENT_TERMS_REQUIRED: ActionState = { ok: false, message: PAYMENT_TERMS_REQUIRED_MESSAGE };

function refresh(): void {
  revalidatePath('/', 'layout');
}

/**
 * Recheck 7 Low-7 (c): API refusals whose message is not Japanese (the hold
 * reason checks answer in Korean) are shown in operator Japanese, by code.
 * Recheck 8 Low-5: the live-paper artwork block answers 「受入まで完了して
 * ください」, but accepted paper is live too and keeps the block — the
 * operator is told the one way out the API takes.
 */
function localizedRefusal(code: string | null): ActionState | null {
  switch (code) {
    case 'HOLD_REASON_REQUIRED':
      return { ok: false, message: '保留にする理由は必須です。' };
    case 'HOLD_REASON_TOO_LONG':
      return { ok: false, message: '保留にする理由は1000字以内で入力してください。' };
    case 'MAKER_PO_ACTIVE_ARTWORK_REVISION_BLOCKED':
      return { ok: false, message: ARTWORK_REVISION_LIVE_PAPER_REFUSAL };
    default:
      return null;
  }
}

function apiCode(data: unknown): string | null {
  return typeof data === 'object' && data !== null && typeof (data as { code?: unknown }).code === 'string'
    ? (data as { code: string }).code
    : null;
}

/**
 * UI batch E2: DELIVERY_UNIT_MISMATCH (server db4bd88, 422) answers
 * 「納品単位は明細単位（sheets）と一致させてください」 with the line's unit code in
 * the brackets. The operator reads both units in Japanese and the one fix; when
 * the bracket cannot be read, the same fix without the unit names.
 */
function deliveryUnitMismatchRefusal(data: unknown, submittedUnit: string): ActionState {
  const raw = typeof data === 'object' && data !== null && typeof (data as { error?: unknown }).error === 'string'
    ? (data as { error: string }).error
    : '';
  const lineUnit = /（([^（）]+)）/.exec(raw)?.[1]?.trim();
  const units = lineUnit
    ? `納品単位（${unitLabel(submittedUnit)}）が明細の単位（${unitLabel(lineUnit)}）と異なります。`
    : '納品単位が明細の単位と異なります。';
  // The fixed tail is what lib/form-messages maps to the 単位 field.
  return { ok: false, message: `${units}単位を明細と同じ単位に直して、もう一度記録してください。` };
}

async function post(
  formData: FormData,
  path: string,
  body: unknown,
  refusal?: (code: string | null, data: unknown) => ActionState | null,
  success?: (data: unknown) => ActionState | null
): Promise<ActionState> {
  const result = await callApi(path, { method: 'POST', body, idempotencyKey: idempotencyKeyOf(formData), expectedProjectId: writeProjectOf(formData) });
  if (result.ok) {
    // P0 R06 (H1): every successful write re-renders the screen, so the list the
    // operator is looking at shows the new record — post() never did this before.
    refresh();
    const state = success?.(result.data) ?? { ok: true, message: '記録しました。' };
    return { ...state, changedId: state.changedId ?? recordIdOf(result.data) };
  }
  // Review NM1: the earlier submit with this key may be stored — show the list as it
  // is now, and answer with the dictionary notice (code kept: the form locks on it).
  // P2 R05: the same for IDEMPOTENCY_OUTCOME_UNKNOWN (the key stays fixed).
  if (refreshesListOn(result.code)) {
    refresh();
    return refusalState(result);
  }
  // P0 review H1: a refusal the API answered (4xx) ends the submit — mapped or not.
  const settled = isSettledRefusal(result);
  const specific = refusal?.(apiCode(result.data), result.data);
  if (specific) return { ...specific, settled };
  const localized = localizedRefusal(apiCode(result.data));
  if (localized) return { ...localized, settled };
  return refusalState(result);
}

/**
 * P0 R05: a create whose number may collide. A refused create is checked for
 * a duplicate (lib/duplicate-check) so the operator reads 「この番号はすでに
 * 登録されています」 with a link to the registered record, not 「サーバーエラー」.
 */
async function postCreate(
  formData: FormData,
  path: string,
  body: unknown,
  duplicate: { projectId: string; kind: DuplicateKind; value: string }
): Promise<ActionState> {
  const result = await callApi(path, { method: 'POST', body, idempotencyKey: idempotencyKeyOf(formData), expectedProjectId: writeProjectOf(formData) });
  if (result.ok) {
    refresh();
    return { ok: true, message: '記録しました。', changedId: recordIdOf(result.data) };
  }
  if (refreshesListOn(result.code)) {
    refresh();
    return refusalState(result);
  }
  const code = apiCode(result.data);
  const dup = await duplicateRefusal({ ...duplicate, status: result.status, code, data: result.data, projectCode: field(formData, 'projectCode') });
  if (dup) {
    // The registered record may be one this screen does not show yet.
    refresh();
    return dup;
  }
  const localized = localizedRefusal(code);
  return localized ? { ...localized, settled: isSettledRefusal(result) } : refusalState(result);
}

/** A line quantity as typed (text) or sent (number) under the shared rule; null when refused. */
function lineQuantity(raw: unknown): number | null {
  if (typeof raw === 'number') return isAcceptedQuantity(raw) ? raw : null;
  if (typeof raw !== 'string') return null;
  const read = readQuantityText(raw);
  return read.ok ? read.value : null;
}

function parseLines(raw: string, units: readonly string[], label: string):
  { ok: true; lines: Array<{ lineNumber: number; description: string; orderedQuantity: number; unit: string }> }
  | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, message: `${label}の明細データを読み取れませんでした。もう一度入力してください。` };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { ok: false, message: `${label}の明細を1行以上入力してください。` };
  }
  const lines: Array<{ lineNumber: number; description: string; orderedQuantity: number; unit: string }> = [];
  for (const entry of parsed) {
    if (typeof entry !== 'object' || entry === null) {
      return { ok: false, message: `${label}の明細の形式が不正です。` };
    }
    const row = entry as Record<string, unknown>;
    const description = typeof row.description === 'string' ? row.description.trim() : '';
    const quantity = lineQuantity(row.orderedQuantity);
    const unit = typeof row.unit === 'string' ? row.unit : '';
    if (description.length === 0) {
      return { ok: false, message: `${label}の明細の説明が入力されていません。` };
    }
    if (quantity === null) {
      // p7/decide: the same sentence the line's quantity field shows before the send
      // (lib/quantity-messages lineQuantityMessage; kept verbatim here for the message table).
      return { ok: false, message: `明細${lines.length + 1}の数量は0より大きい数で、小数は3桁まで入力してください。` };
    }
    if (!units.includes(unit)) {
      return { ok: false, message: `${label}の明細の単位が正しくありません。` };
    }
    lines.push({ lineNumber: lines.length + 1, description, orderedQuantity: quantity, unit });
  }
  return { ok: true, lines };
}

// ---------------------------------------------------------------------------
// Project selection (web-local convenience; the API stays project-scoped).
// ---------------------------------------------------------------------------

export async function selectProjectAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  // M8-UI3: the selector is a dropdown of the projects the operator may open.
  // The direct-input field stays for a project that is not in the list; the
  // dropdown wins when both are filled, so the recorded choice is never
  // ambiguous. P1 R20: choosing opens the project's own address (/p/{code});
  // the cookie only remembers it as the last project opened.
  // p7/polish fix 5 (M-1, decision (a-1)): when the list still names the project the
  // picker was drawn for and the 案件ID is filled, the 案件ID is used (lib/project-picker-intent).
  const projectId = pickedProjectId(
    field(formData, 'projectId'),
    field(formData, 'directProjectId'),
    field(formData, PICKER_CURRENT_PROJECT_FIELD)
  );
  if (projectId.length === 0) {
    return { ok: false, message: '案件を選択するか、案件IDを入力してください。' };
  }
  const result = await callApi<{ code: string; name: string }>(`/api/projects/${encodeURIComponent(projectId)}`);
  if (!result.ok || !result.data) return refusalState(result);
  const store = await cookies();
  store.set(PROJECT_COOKIE, projectId, { path: '/', httpOnly: true, sameSite: 'lax' });
  store.set(LAST_PROJECT_COOKIE, result.data.code, LAST_PROJECT_COOKIE_OPTIONS);
  redirect(projectPath(result.data.code));
}

/**
 * ui/fix-project-select: a project card on the dashboard (P1 R20: the cards are
 * links now; this stays for a form posted by an old page).
 */
export async function openProjectFromCardAction(formData: FormData): Promise<void> {
  await selectProjectAction(null, formData);
  redirect('/dashboard');
}

// ---------------------------------------------------------------------------
// Seven purchase orders (M2): intake, official registration, checklist.
// ---------------------------------------------------------------------------

export async function createSevenPurchaseOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const projectId = await requireProjectId(formData);
  if (!isProjectId(projectId)) return projectId;
  const poNumber = field(formData, 'poNumber');
  if (poNumber.length === 0) return { ok: false, message: '発注番号を入力してください。' };
  const body: Record<string, unknown> = { poNumber };
  const registeredAt = field(formData, 'officialRegisteredAt');
  // Date and time inputs are passed through as entered: the API parses them on
  // the same host, so the operator's wall-clock value is what gets recorded.
  if (registeredAt.length > 0) body.officialRegisteredAt = registeredAt;
  return postCreate(formData, `/api/projects/${encodeURIComponent(projectId)}/seven-purchase-orders`, body, {
    projectId,
    kind: 'seven_po',
    value: poNumber
  });
}

export async function registerSevenPurchaseOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const poId = field(formData, 'poId');
  const registeredAt = field(formData, 'officialRegisteredAt');
  if (poId.length === 0) return { ok: false, message: 'セブン化学発注書が選択されていません。' };
  if (registeredAt.length === 0) return { ok: false, message: '本登録日を入力してください。' };
  return post(formData, `/api/seven-purchase-orders/${encodeURIComponent(poId)}/register-official`, {
    officialRegisteredAt: registeredAt
  });
}

export async function verifySevenPurchaseOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const poId = field(formData, 'poId');
  if (poId.length === 0) return { ok: false, message: 'セブン化学発注書が選択されていません。' };
  const body: Record<string, unknown> = {
    issuerNameRecorded: flag(formData, 'issuerNameRecorded'),
    issuerName: optionalField(formData, 'issuerName'),
    documentNumberRecorded: flag(formData, 'documentNumberRecorded'),
    documentNumber: optionalField(formData, 'documentNumber'),
    issueDateRecorded: flag(formData, 'issueDateRecorded'),
    issueDate: optionalField(formData, 'issueDate'),
    sendingChannelRecorded: flag(formData, 'sendingChannelRecorded'),
    sendingChannel: optionalField(formData, 'sendingChannel'),
    pastTransactionCompared: flag(formData, 'pastTransactionCompared'),
    pastTransactionNote: optionalField(formData, 'pastTransactionNote'),
    quoteCompared: flag(formData, 'quoteCompared'),
    quoteMatchesPo: field(formData, 'quoteMatchesPo') === 'true',
    quoteComparisonNote: optionalField(formData, 'quoteComparisonNote'),
    tamperHints: optionalField(formData, 'tamperHints'),
    uncertain: flag(formData, 'uncertain'),
    confirmationReplyRecorded: flag(formData, 'confirmationReplyRecorded'),
    confirmationReplyNote: optionalField(formData, 'confirmationReplyNote'),
    verificationNote: optionalField(formData, 'verificationNote')
  };
  return post(formData, `/api/seven-purchase-orders/${encodeURIComponent(poId)}/verification-checklist`, body);
}

// ---------------------------------------------------------------------------
// Film / filling supply orders (M1) and their lifecycle transitions.
// ---------------------------------------------------------------------------

export async function createFilmSupplyOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const projectId = await requireProjectId(formData);
  if (!isProjectId(projectId)) return projectId;
  const code = field(formData, 'code');
  if (code.length === 0) return { ok: false, message: '発注コードを入力してください。' };
  const lines = parseLines(field(formData, 'lines'), FILM_UNITS, 'フィルム発注');
  if (!lines.ok) return { ok: false, message: lines.message };
  const body: Record<string, unknown> = { code, lines: lines.lines };
  // UI batch E (F-05): a film order without its PO can never leave DRAFT and the
  // link cannot be added later, so the screen requires it (the API still decides).
  const sevenPurchaseOrderId = optionalField(formData, 'sevenPurchaseOrderId');
  if (!sevenPurchaseOrderId) return { ok: false, message: 'セブン化学発注書を選択してください。' };
  body.sevenPurchaseOrderId = sevenPurchaseOrderId;
  // P0 R01 (B1): the 支払条件 is chosen at creation, always — no silent default.
  // 「未定」 (undetermined) is a deliberate choice; it keeps 代表承認 closed.
  const paymentTerms = field(formData, 'paymentTerms');
  if (!PAYMENT_TERMS_VALUES.includes(paymentTerms)) return PAYMENT_TERMS_REQUIRED;
  body.paymentTerms = paymentTerms;
  // P2 R30: the optional 希望納期・納品予定日 (YYYY-MM-DD; an empty field is not sent).
  const dates = deliveryDatesFromForm(formData);
  if ('error' in dates) return { ok: false, message: dates.error };
  Object.assign(body, dates.body);
  return postCreate(formData, `/api/projects/${encodeURIComponent(projectId)}/film-supply-orders`, body, {
    projectId,
    kind: 'film_order',
    value: code
  });
}

/**
 * M8-OPER2 FIX 1: the G6 transaction terms recorded from the /orders screen.
 * The API allows the write only while the order is a DRAFT and reports its own
 * refusal otherwise. Recording a term is never an 入金確認: the payment
 * confirmation is a separate manual step with no writer today.
 */
export async function updateFilmPaymentTermsAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  const paymentTerms = field(formData, 'paymentTerms');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注が選択されていません。' };
  if (!PAYMENT_TERMS_VALUES.includes(paymentTerms)) return PAYMENT_TERMS_REQUIRED;
  // P0 R01 (policy P-5): an optional change reason, kept in the change history.
  const reason = optionalField(formData, 'reason');
  const result = await callApi(`/api/film-supply-orders/${encodeURIComponent(orderId)}/payment-terms`, {
    method: 'PATCH',
    body: reason ? { paymentTerms, reason } : { paymentTerms },
    idempotencyKey: idempotencyKeyOf(formData), expectedProjectId: writeProjectOf(formData)
  });
  if (result.ok) {
    refresh();
    return {
      ok: true,
      message: `支払条件を記録しました（${PAYMENT_TERMS_DISPLAY[paymentTerms] ?? '—'}）。記録は入金確認ではありません。`,
      changedId: orderId
    };
  }
  // P0 review M2: the lock said by its reason (代表承認済み / 保留・レビュー中).
  const lockReason = apiCode(result.data) === 'PAYMENT_TERMS_LOCKED' && typeof result.data === 'object' && result.data !== null
    ? (result.data as { reason?: unknown }).reason
    : undefined;
  const lockMessage = typeof lockReason === 'string' ? PAYMENT_TERMS_LOCKED_MESSAGES[lockReason] : undefined;
  return lockMessage ? { ...refusalState(result), message: lockMessage } : refusalState(result);
}

/**
 * M8-OPER2 FIX 2: the representative's manual verification of a pending
 * evidence identifier (binary PDF/image approval evidence). Posts the NEW
 * append-only verification event; the API refuses every role but admin and
 * refuses any approval that is not actually waiting for this check.
 */
export async function verifyEvidenceManualAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const approvalEventId = field(formData, 'approvalEventId');
  const result = field(formData, 'result');
  // P0 R11 (M3): the verifier and the time are the API's (signed-in user, server clock).
  const reasonNote = field(formData, 'reasonNote');
  if (approvalEventId.length === 0) return { ok: false, message: '確認対象の承認イベントが見つかりません。' };
  if (result !== 'confirmed' && result !== 'rejected') {
    return { ok: false, message: '検証結果（確認／却下）を選択してください。' };
  }
  if (reasonNote.length === 0) {
    return { ok: false, message: '根拠を入力してください（原本証跡のどこで識別子を確認したか）。' };
  }
  return post(formData, `/api/artwork-approval-events/${encodeURIComponent(approvalEventId)}/verification`, {
    result,
    reasonNote
  });
}

export async function createFillingOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const projectId = await requireProjectId(formData);
  if (!isProjectId(projectId)) return projectId;
  const code = field(formData, 'code');
  if (code.length === 0) return { ok: false, message: '発注コードを入力してください。' };
  const lines = parseLines(field(formData, 'lines'), FILLING_UNITS, '充填発注');
  if (!lines.ok) return { ok: false, message: lines.message };
  return postCreate(formData, `/api/projects/${encodeURIComponent(projectId)}/filling-orders`, { code, lines: lines.lines }, {
    projectId,
    kind: 'filling_order',
    value: code
  });
}

export async function transitionFilmSupplyOrderAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  const to = field(formData, 'to');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注が選択されていません。' };
  if (to.length === 0) return { ok: false, message: '遷移先の状態を選択してください。' };
  // The API requires a reason to put an order on hold (HOLD_REASON_REQUIRED);
  // the other targets take none, so the field is sent only for ON_HOLD.
  if (to === 'ON_HOLD') {
    const holdReason = reasonField(formData, 'holdReason', '保留にする理由');
    // The literal (not the reasonField template) so the form can map it to its field.
    if (!holdReason.ok) return { ok: false, message: '保留にする理由は必須です。' };
    return post(formData, `/api/film-supply-orders/${encodeURIComponent(orderId)}/transitions`, { to, holdReason: holdReason.text });
  }
  // P0 R12 (M4): the reason to move on without evidence is kept in the audit history now.
  const evidenceNote = optionalField(formData, EVIDENCE_NOTE_FIELD);
  return post(
    formData,
    `/api/film-supply-orders/${encodeURIComponent(orderId)}/transitions`,
    evidenceNote ? { to, evidenceNote } : { to },
    undefined,
    transitionWarnings
  );
}

/**
 * P0 review H1: an upload the API stores but warns about (e.g. the same content
 * already registered under another issuer, SAME_CONTENT_OTHER_ISSUER). The
 * warning is said in the dictionary's words next to 「記録しました」.
 */
function uploadWarnings(data: unknown): ActionState | null {
  const warnings = typeof data === 'object' && data !== null ? (data as { warnings?: unknown }).warnings : undefined;
  if (!Array.isArray(warnings) || warnings.length === 0) return null;
  const texts = warnings
    .map((warning) => (typeof warning === 'object' && warning !== null ? (warning as { code?: unknown }).code : null))
    .filter((code): code is string => typeof code === 'string')
    .map((code) => webErrorText(code).message);
  return texts.length > 0 ? { ok: true, message: `記録しました。注意: ${texts.join(' ')}` } : null;
}

/**
 * P0 R01: a move the API allows but warns about — moving on with the 支払条件
 * still 「未定」 (warnings[] PAYMENT_TERMS_UNDETERMINED). The success says so.
 */
function transitionWarnings(data: unknown): ActionState | null {
  const warnings = typeof data === 'object' && data !== null ? (data as { warnings?: unknown }).warnings : undefined;
  if (!Array.isArray(warnings)) return null;
  const undecided = warnings.some((warning) =>
    typeof warning === 'object' && warning !== null && (warning as { code?: unknown }).code === 'PAYMENT_TERMS_UNDETERMINED');
  return undecided
    ? { ok: true, message: '記録しました。注意: 支払条件が「未定」です。代表承認の前に「前払い」か「納品後払い」に決めてください。' }
    : null;
}

/**
 * A required reason. Only emptiness is checked here: the API counts its
 * 1000-character limit after its own normalisation (control characters and
 * runs of spaces removed), so a length rule here could refuse a reason the API
 * accepts. An over-long reason gets the API's own message, shown verbatim.
 */
function reasonField(
  formData: FormData,
  key: string,
  label: string
): { ok: true; text: string } | { ok: false; state: ActionState } {
  const text = field(formData, key);
  if (text.length === 0) return { ok: false, state: { ok: false, message: `${label}は必須です。` } };
  return { ok: true, text };
}

/**
 * Hold release (admin only, reason required). The API resumes the order in
 * the state it left — read from its own hold audit row. resumeStatus is sent
 * only when the operator picked one, which the form offers for a legacy hold
 * whose origin is not on record (the API answers HOLD_ORIGIN_UNKNOWN without
 * it, and refuses any value that differs from a recorded origin).
 */
export async function releaseFilmOrderHoldAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注が選択されていません。' };
  const reason = reasonField(formData, 'reason', '保留解除の理由');
  if (!reason.ok) return reason.state;
  const resumeStatus = optionalField(formData, 'resumeStatus');
  return post(formData, `/api/film-supply-orders/${encodeURIComponent(orderId)}/hold-release`, {
    reason: reason.text,
    ...(resumeStatus ? { resumeStatus } : {})
  });
}

/**
 * Cancellation review resolution (admin only, reason required): resume (the
 * API returns the order to the state it left) or cancel (取消終了, terminal).
 */
export async function resolveCancellationReviewAction(
  _prev: ActionState | null,
  formData: FormData
): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  const outcome = field(formData, 'outcome');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注が選択されていません。' };
  if (outcome !== 'resume' && outcome !== 'cancel') {
    return { ok: false, message: '処理（再開する／取消で終了する）を選択してください。' };
  }
  const reason = reasonField(formData, 'reason', '取消確認の処理理由');
  if (!reason.ok) return reason.state;
  // Legacy review without a recorded origin: the resume target the operator picked (resume only).
  const resumeStatus = outcome === 'resume' ? optionalField(formData, 'resumeStatus') : undefined;
  return post(formData, `/api/film-supply-orders/${encodeURIComponent(orderId)}/cancellation-review-resolve`, {
    outcome,
    reason: reason.text,
    ...(resumeStatus ? { resumeStatus } : {})
  });
}

export async function assumeFilmReceiptAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  const note = field(formData, 'note');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注が選択されていません。' };
  if (note.length === 0) return { ok: false, message: '受領確認のメモは必須です。' };
  // p4/web3 (e, server2 §10): every delivery confirmed on its receipt evidence → the completion rests on
  // them and asks no 「証跡なし」 acknowledgment. The server judges the basis again under its lock (a
  // delivery added meanwhile → 422 RECEIPT_ASSUMPTION_ACKNOWLEDGMENT_REQUIRED, the screen is drawn again).
  const onConfirmed = field(formData, 'closureBasis') === 'delivery_confirmations';
  if (!onConfirmed && !flag(formData, 'acknowledgeNoEvidence')) {
    return { ok: false, message: '「証跡なしで問題なしとみなす」の確認にチェックを入れてください。' };
  }
  return post(
    formData,
    `/api/film-supply-orders/${encodeURIComponent(orderId)}/receipt-assumption`,
    onConfirmed ? { note } : { note, acknowledgeNoEvidence: true },
    (code) => {
      if (code !== 'RECEIPT_ASSUMPTION_ACKNOWLEDGMENT_REQUIRED') return null;
      refresh();
      const text = webErrorText(code);
      return { ok: false, message: `確認されていない納品があるため、確認済みの納品では完了できません。${text.message}`, messageKo: text.messageKo, code };
    },
    (data) => {
      const basis = typeof data === 'object' && data !== null ? (data as { closureBasis?: unknown }).closureBasis : undefined;
      if (basis === 'delivery_confirmations') return { ok: true, message: '発注を完了しました（完了の根拠: 確認済みの納品）。' };
      if (basis === 'evidence_free_acknowledgment') return { ok: true, message: '発注を完了しました（完了の根拠: 証跡なしで問題なしとして完了）。' };
      return null;
    }
  );
}

// ---------------------------------------------------------------------------
// Documents (M2/M3/M4): intake and human verification.
// ---------------------------------------------------------------------------

/** UI batch E (F-07): the document types the API registers only with a verified PO link. */
const PO_REQUIRED_DOCUMENT_TYPES: readonly string[] = OFFICIAL_ARTIFACT_DOCUMENT_TYPES;

export async function uploadDocumentAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const projectId = await requireProjectId(formData);
  if (!isProjectId(projectId)) return projectId;
  const filename = field(formData, 'filename');
  const contentBase64 = field(formData, 'contentBase64');
  if (filename.length === 0) return { ok: false, message: 'ファイル名を入力してください。' };
  if (contentBase64.length === 0) return { ok: false, message: 'ファイルを選択してください。' };
  const body: Record<string, unknown> = {
    documentType: field(formData, 'documentType'),
    issuerEntity: field(formData, 'issuerEntity'),
    filename,
    contentBase64,
    // JSON uploads carry the declared MIME type: the API checks it against its
    // allow-list (application/pdf, image/png, image/jpeg, text/plain, text/csv)
    // before anything is persisted.
    contentType: field(formData, 'contentType')
  };
  // P2 R22: a design submission belongs to one film order and the server attaches that order's
  // セブン化学発注書 itself — no order is refused here, and no PO id is ever sent for it.
  const artworkSubmission = body.documentType === 'artwork_submission';
  const filmSupplyOrderId = optionalField(formData, 'filmSupplyOrderId');
  if (artworkSubmission && !filmSupplyOrderId) {
    return { ok: false, message: 'デザイン入稿データは、フィルム発注を選んで登録してください（セブン化学発注書は発注のものが自動で紐付きます）。' };
  }
  const sevenPurchaseOrderId = artworkSubmission ? undefined : optionalField(formData, 'sevenPurchaseOrderId');
  // UI batch E (F-07): the API refuses an official artifact without a verified
  // PO link (SEVEN_PO_REQUIRED); say so on the field before the upload is sent.
  if (!sevenPurchaseOrderId && PO_REQUIRED_DOCUMENT_TYPES.includes(String(body.documentType))) {
    return { ok: false, message: 'セブン化学発注書を選択してください（校正ゲラ・各種証跡では必須です）。' };
  }
  if (sevenPurchaseOrderId) body.sevenPurchaseOrderId = sevenPurchaseOrderId;
  if (filmSupplyOrderId) body.filmSupplyOrderId = filmSupplyOrderId;
  const makerPurchaseOrderId = optionalField(formData, 'makerPurchaseOrderId');
  if (makerPurchaseOrderId) body.makerPurchaseOrderId = makerPurchaseOrderId;
  const designKey = optionalField(formData, 'designKey');
  if (designKey) body.designKey = designKey;
  const note = optionalField(formData, 'note');
  if (note) body.note = note;
  return post(formData, `/api/projects/${encodeURIComponent(projectId)}/documents`, body, undefined, uploadWarnings);
}

export async function verifyDocumentAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const documentId = field(formData, 'documentId');
  const verificationStatus = field(formData, 'verificationStatus');
  if (documentId.length === 0) return { ok: false, message: '書類が選択されていません。' };
  if (verificationStatus !== 'verified' && verificationStatus !== 'mismatch') {
    return { ok: false, message: '検証結果（確認済み／相違あり）を選択してください。' };
  }
  const body: Record<string, unknown> = { verificationStatus };
  const verificationNote = optionalField(formData, 'verificationNote');
  if (verificationNote) body.verificationNote = verificationNote;
  return post(formData, `/api/documents/${encodeURIComponent(documentId)}/verify`, body);
}

// ---------------------------------------------------------------------------
// Artwork revisions and the dual approval (M3).
// ---------------------------------------------------------------------------

export async function registerArtworkRevisionAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const orderId = field(formData, 'orderId');
  const designKey = field(formData, 'designKey');
  const fileDocumentVersionId = field(formData, 'fileDocumentVersionId');
  if (orderId.length === 0) return { ok: false, message: 'フィルム発注を選択してください。' };
  if (designKey.length === 0) return { ok: false, message: 'デザイン名を入力してください。' };
  if (fileDocumentVersionId.length === 0) return { ok: false, message: '版ファイル（校正ゲラのバージョン）を選択してください。' };
  const body: Record<string, unknown> = { designKey, fileDocumentVersionId };
  const lotMarking = optionalField(formData, 'lotMarking');
  if (lotMarking) body.lotMarking = lotMarking;
  const note = optionalField(formData, 'note');
  if (note) body.note = note;
  // UI batch F (server R1-9 / F2): a revision of a design with approval history
  // is a controlled change request; the form posts changeRequest=on for it.
  if (flag(formData, 'changeRequest')) {
    const changeRequest = readChangeRequest(formData);
    if (!('request' in changeRequest)) return changeRequest;
    if (!lotMarking) return CHANGE_LOT_REFUSAL;
    body.changeRequest = changeRequest.request;
  }
  return post(formData, 
    `/api/film-supply-orders/${encodeURIComponent(orderId)}/artwork-revisions`,
    body,
    changeRequestRefusal,
    'changeRequest' in body ? changeRequestNotStored : undefined
  );
}

/**
 * Server-batch-f4 M-6: the API decides whether a revision is a controlled
 * change (`invalidatedApprovals`). Without approval history it records the
 * revision and drops the change facts, so the operator must not read
 * 「記録しました」 as "the change request was recorded".
 */
function changeRequestNotStored(data: unknown): ActionState | null {
  const invalidated = typeof data === 'object' && data !== null
    ? (data as { invalidatedApprovals?: unknown }).invalidatedApprovals
    : undefined;
  if (invalidated !== false) return null;
  return { ok: true, message: CHANGE_REQUEST_NOT_STORED_MESSAGE };
}

const CHANGE_REQUEST_NOT_STORED_MESSAGE =
  '版を記録しました。このデザインには承認の記録（承認・取消）がないため、変更依頼の項目（依頼組織・理由・証憑・影響・実費）は記録されていません（通常の版として登録されました）。';

// ---------------------------------------------------------------------------
// UI batch F: the controlled change request (CHANGE_REVIEW facts, Q-A4).
// The checks mirror the API (server-batch-f1 R1-9, f2 numeric limits) so the
// operator reads the field to fix before anything is sent; the API remains the
// rule and its refusals are read back below in the same words.
// ---------------------------------------------------------------------------

interface ChangeNumberRule {
  key: 'impactQuantity' | 'impactAmount' | 'actualCost';
  scale: number;
  maximum: number;
  nonNegative: boolean;
  missing: ActionState;
  invalid: ActionState;
  tooLarge: ActionState;
}

const CHANGE_NUMBER_RULES: readonly ChangeNumberRule[] = [
  {
    key: 'impactQuantity',
    scale: 3,
    maximum: 99_999_999_999.999,
    nonNegative: true,
    missing: { ok: false, message: '影響数量を入力してください（影響がなければ0）。' },
    invalid: { ok: false, message: '影響数量は0以上の数で、小数点以下3桁まで入力してください。' },
    tooLarge: { ok: false, message: '影響数量が上限（99,999,999,999.999）を超えています。' }
  },
  {
    key: 'impactAmount',
    scale: 2,
    maximum: 999_999_999_999.99,
    // p7/decide (owner decision 2026-11-29): 0 or more, like the other two (the API repeats it).
    nonNegative: true,
    missing: { ok: false, message: '影響金額を入力してください（影響がなければ0）。' },
    invalid: { ok: false, message: '影響金額は0以上の数で、小数点以下2桁まで入力してください。' },
    tooLarge: { ok: false, message: '影響金額が上限（999,999,999,999.99）を超えています。' }
  },
  {
    key: 'actualCost',
    scale: 2,
    maximum: 999_999_999_999.99,
    nonNegative: true,
    missing: { ok: false, message: '実費を入力してください（実費がなければ0）。' },
    invalid: { ok: false, message: '実費は0以上の数で、小数点以下2桁まで入力してください。' },
    tooLarge: { ok: false, message: '実費が上限（999,999,999,999.99）を超えています。' }
  }
];

const CHANGE_ORGANIZATION_REFUSAL: ActionState = { ok: false, message: '変更を依頼した組織（顧客／セブン化学）を選んでください。' };
const CHANGE_REASON_REFUSAL: ActionState = { ok: false, message: '変更理由を入力してください。' };
const CHANGE_EVIDENCE_REFUSAL: ActionState = { ok: false, message: '変更依頼の証憑（承認証跡の書類バージョン）を選択してください。' };
const CHANGE_EVIDENCE_BINDING_REFUSAL: ActionState = {
  ok: false,
  message: '変更依頼の証憑は、この発注（デザインを指定した証跡はそのデザイン）に紐付けた承認証跡から選んでください。'
};
const CHANGE_SCHEDULE_REFUSAL: ActionState = { ok: false, message: '納期への影響を入力してください（影響がなければ「なし」）。' };
const CHANGE_LOT_REFUSAL: ActionState = { ok: false, message: 'ロット表記を入力してください（変更依頼では新しいロット表示が必須です）。' };
const CHANGE_FACTS_REQUIRED: ActionState = {
  ok: false,
  message: 'このデザインには承認の記録があるため、変更依頼として登録する必要があります。「変更依頼として登録する」にチェックを入れ、各項目を入力してください。'
};
const PRINTED_CHANGE_REFUSAL: ActionState = {
  ok: false,
  message: '印刷開始後の変更は代表者だけが登録できます。代表者に登録を依頼してください（版も状態も記録されていません）。'
};

/** Half-width digits, no separators: 「１，２００」 → 「1200」. */
function normalizedNumberText(raw: string): string {
  return raw
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/[．]/g, '.')
    .replace(/[－−]/g, '-')
    .replace(/[,，\s]/g, '');
}

function readChangeNumber(formData: FormData, rule: ChangeNumberRule): number | ActionState {
  const raw = normalizedNumberText(field(formData, rule.key));
  if (raw.length === 0) return rule.missing;
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return rule.invalid;
  const value = Number(raw);
  if (!Number.isFinite(value) || (rule.nonNegative && value < 0)) return rule.invalid;
  if (Math.abs(value) > rule.maximum) return rule.tooLarge;
  // The digits as typed (review L4: String(1e-7) has no point to count), and as
  // the API counts them on the number actually sent.
  const typedDecimals = raw.split('.')[1]?.replace(/0+$/, '').length ?? 0;
  const sentText = String(value);
  const sentDecimals = Number.isInteger(value) ? 0 : (sentText.split('.')[1]?.length ?? 0);
  if (typedDecimals > rule.scale || sentDecimals > rule.scale || /e/i.test(sentText)) return rule.invalid;
  return value;
}

function readChangeRequest(formData: FormData): { request: Record<string, unknown> } | ActionState {
  const requestedOrganization = field(formData, 'changeRequestedOrganization');
  if (requestedOrganization !== 'customer' && requestedOrganization !== 'seven') return CHANGE_ORGANIZATION_REFUSAL;
  const reason = field(formData, 'changeReason');
  if (reason.length === 0) return CHANGE_REASON_REFUSAL;
  const evidenceDocumentVersionId = field(formData, 'changeEvidenceDocumentVersionId');
  if (evidenceDocumentVersionId.length === 0) return CHANGE_EVIDENCE_REFUSAL;
  const impactSchedule = field(formData, 'impactSchedule');
  if (impactSchedule.length === 0) return CHANGE_SCHEDULE_REFUSAL;
  const request: Record<string, unknown> = { requestedOrganization, reason, evidenceDocumentVersionId, impactSchedule };
  for (const rule of CHANGE_NUMBER_RULES) {
    const value = readChangeNumber(formData, rule);
    if (typeof value !== 'number') return value;
    request[rule.key] = value;
  }
  return { request };
}

/** The API's change-request refusals (all 422 but the 403 print gate), in the form's words. */
function changeRequestRefusal(code: string | null, data: unknown): ActionState | null {
  const error = typeof data === 'object' && data !== null && typeof (data as { error?: unknown }).error === 'string'
    ? (data as { error: string }).error
    : '';
  const numberRule = CHANGE_NUMBER_RULES.find((rule) => error.startsWith(rule.key));
  switch (code) {
    case 'CHANGE_REQUEST_ORGANIZATION_REQUIRED':
      // The API only asks this when the design has approval history; the form may not have known.
      return CHANGE_FACTS_REQUIRED;
    case 'CHANGE_REQUEST_REASON_REQUIRED':
      return CHANGE_REASON_REFUSAL;
    case 'CHANGE_REQUEST_EVIDENCE_REQUIRED':
      return CHANGE_EVIDENCE_REFUSAL;
    case 'CHANGE_REQUEST_EVIDENCE_PROJECT_MISMATCH':
    case 'CHANGE_REQUEST_EVIDENCE_BINDING_INVALID':
      return CHANGE_EVIDENCE_BINDING_REFUSAL;
    case 'CHANGE_REQUEST_IMPACT_SCHEDULE_REQUIRED':
      return CHANGE_SCHEDULE_REFUSAL;
    case 'CHANGE_REQUEST_NUMERIC_FIELD_REQUIRED':
      return numberRule?.missing ?? null;
    case 'CHANGE_REQUEST_NUMERIC_FIELD_INVALID':
    case 'CHANGE_REQUEST_DECIMAL_SCALE_INVALID':
      return numberRule?.invalid ?? null;
    case 'CHANGE_REQUEST_NUMERIC_FIELD_TOO_LARGE':
      return numberRule?.tooLarge ?? null;
    case 'CHANGE_REQUEST_LOT_MARKING_REQUIRED':
      return CHANGE_LOT_REFUSAL;
    case 'PRINTED_CHANGE_ADMIN_APPROVAL_REQUIRED':
      return PRINTED_CHANGE_REFUSAL;
    default:
      return null;
  }
}

export async function recordArtworkApprovalAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const revisionId = field(formData, 'revisionId');
  const organization = field(formData, 'organization');
  const evidenceDocumentVersionId = field(formData, 'evidenceDocumentVersionId');
  const evidenceIdentifier = field(formData, 'evidenceIdentifier');
  const evidenceSource = field(formData, 'evidenceSource');
  const eventTime = dateTimeField(formData, 'eventTime');
  if (revisionId.length === 0) return { ok: false, message: '校了対象の版が見つかりません。' };
  if (organization !== 'customer' && organization !== 'seven') {
    return { ok: false, message: '承認組織（顧客／セブン化学）を選んでください。' };
  }
  if (evidenceDocumentVersionId.length === 0) {
    return { ok: false, message: '承認証跡の書類バージョンを選択してください。' };
  }
  // M7 security fix S2: the identifier says which approval message or signature
  // block this decision rests on, per organization.
  if (evidenceIdentifier.trim().length < 8) {
    return { ok: false, message: '承認証跡識別子を8文字以上で入力してください（例：メールのMessage-ID）。' };
  }
  if (evidenceSource.length === 0) return { ok: false, message: '証跡の入手経路を選択してください。' };
  if (eventTime.length === 0) return { ok: false, message: '承認日時を入力してください。' };
  const body: Record<string, unknown> = {
    organization,
    decision: 'APPROVE',
    evidenceDocumentVersionId,
    evidenceIdentifier: evidenceIdentifier.trim(),
    evidenceSource,
    eventTime
  };
  const externalApproverName = optionalField(formData, 'approverName') ?? optionalField(formData, 'externalApproverName');
  if (externalApproverName) body.externalApproverName = externalApproverName;
  const externalApproverOrg = optionalField(formData, 'externalApproverOrg');
  if (externalApproverOrg) body.externalApproverOrg = externalApproverOrg;
  const supersedesEventId = optionalField(formData, 'supersedesEventId');
  if (supersedesEventId) body.supersedesEventId = supersedesEventId;
  // P0 R02 (policy P-1): the declared exception — one paper carries both approvals.
  if (flag(formData, 'sharedEvidence')) {
    const sharedReason = field(formData, 'sharedEvidenceReason');
    if (sharedReason.length === 0) return { ok: false, message: SHARED_EVIDENCE_REASON_MESSAGE };
    body.sharedEvidence = true;
    body.sharedEvidenceReason = sharedReason;
  }
  return post(formData, `/api/artwork-revisions/${encodeURIComponent(revisionId)}/approvals`, body);
}

// ---------------------------------------------------------------------------
// Deliveries, delivery confirmation and commission readiness (M5).
// ---------------------------------------------------------------------------

export async function recordDeliveryAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const kind = field(formData, 'kind');
  const orderId = field(formData, 'orderId');
  const lineId = field(formData, 'lineId');
  const unit = field(formData, 'unit');
  const quantityRead = readQuantityText(field(formData, 'deliveredQuantity'));
  if (kind !== 'film' && kind !== 'filling') return { ok: false, message: '納品種別が不正です。' };
  if (orderId.length === 0) return { ok: false, message: '発注を選択してください。' };
  if (lineId.length === 0) return { ok: false, message: '納品する明細を選択してください。' };
  // p7/decide: refused, never rounded — the same sentence the field shows before the send.
  // (lib/quantity-messages DELIVERED_QUANTITY_MESSAGE; kept verbatim here for the message table).
  if (!quantityRead.ok) return { ok: false, message: '納品数量は0より大きい数で、小数は3桁まで入力してください。' };
  const quantity = quantityRead.value;
  const body: Record<string, unknown> = {
    [kind === 'film' ? 'filmSupplyOrderLineId' : 'fillingOrderLineId']: lineId,
    unit,
    deliveredQuantity: quantity
  };
  const deliveredAt = dateTimeField(formData, 'deliveredAt');
  if (deliveredAt.length > 0) body.deliveredAt = deliveredAt;
  const carrierReference = optionalField(formData, 'carrierReference');
  if (carrierReference) body.carrierReference = carrierReference;
  const note = optionalField(formData, 'note');
  if (note) body.note = note;
  const path = kind === 'film'
    ? `/api/film-supply-orders/${encodeURIComponent(orderId)}/deliveries`
    : `/api/filling-orders/${encodeURIComponent(orderId)}/deliveries`;
  return post(formData, path, body, (code, data) =>
    code === 'DELIVERY_UNIT_MISMATCH' ? deliveryUnitMismatchRefusal(data, unit) : null);
}

export async function confirmDeliveryAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const kind = field(formData, 'kind');
  const deliveryId = field(formData, 'deliveryId');
  const evidenceDocumentVersionId = field(formData, 'evidenceDocumentVersionId');
  if (kind !== 'film' && kind !== 'filling') return { ok: false, message: '納品種別が不正です。' };
  if (deliveryId.length === 0) return { ok: false, message: '納品行が見つかりません。' };
  if (evidenceDocumentVersionId.length === 0) {
    return { ok: false, message: '確認に使う受領証跡（確認済みの書類バージョン）を選択してください。' };
  }
  const body: Record<string, unknown> = { evidenceDocumentVersionId };
  const note = optionalField(formData, 'note');
  if (note) body.note = note;
  const path = kind === 'film'
    ? `/api/film-deliveries/${encodeURIComponent(deliveryId)}/confirmation`
    : `/api/filling-deliveries/${encodeURIComponent(deliveryId)}/confirmation`;
  return post(formData, path, body, (code) => code === DELIVERY_EVIDENCE_BOUND_CODE ? deliveryEvidenceBoundState({ alternativeBelow: false }) : null);
}

export async function evaluateCommissionReadinessAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const switched = await refuseIfProjectSwitched(formData);
  if (switched) return switched;
  const projectId = await requireProjectId(formData);
  if (!isProjectId(projectId)) return projectId;
  const result = await callApi<{
    readinessState: string;
    isReady: boolean;
    blocking: string[];
    commissionCalculationAllowed: boolean;
  }>(`/api/projects/${encodeURIComponent(projectId)}/commission-readiness`, { method: 'POST', body: {}, expectedProjectId: projectId });
  if (!result.ok || !result.data) return refusalState(result);
  refresh();
  return {
    ok: true,
    message: result.data.isReady
      ? '準備状態：手数料計算可能です。'
      : `準備状態：${result.data.readinessState}（未達の要件があります）。`
  };
}
