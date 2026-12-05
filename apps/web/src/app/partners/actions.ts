'use server';

import { revalidatePath } from 'next/cache';
import { callApi } from '../../lib/api';
import { recordIdOf, refreshesListOn, refusalState } from '../../lib/action-result';
import { isContactEmail, isPartnerAccountId, isPhoneNumber, normalizePostalCode } from '../../lib/partner-contacts';
import { idempotencyKeyOf } from '../../lib/project-context';
import type { ActionState } from '../../lib/types';

/**
 * P5 R5: the representative's 取引先の連絡先 — set or clear the registered
 * contact address of one customer / セブン化学 account (PATCH
 * /api/partner-accounts/:id/contact-email). Like /makers this write belongs to
 * no project (no rendered project, no X-Kanei-Expected-Project); the API is the
 * gate — admin only (403 CEO_ONLY otherwise) — and writes the audit row. The
 * form's Idempotency-Key is forwarded.
 */

function field(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

const missing = (message: string): ActionState => ({ ok: false, message });

export async function updatePartnerContactEmailAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const clear = field(formData, 'clear') === 'yes';
  const email = field(formData, 'contactEmail');
  if (!isPartnerAccountId(accountId)) return missing('取引先を読み取れませんでした。画面を再読み込みしてください。');
  if (!clear && email.length === 0) return missing('メールアドレスを入力してください。消すときは「連絡先を消す」を使います。');
  if (!clear && !isContactEmail(email)) return missing('連絡先はメールアドレスの形式で入力してください（例: approvals@customer.example.jp）。');
  const result = await callApi(`/api/partner-accounts/${encodeURIComponent(accountId)}/contact-email`, {
    method: 'PATCH',
    body: { contactEmail: clear ? null : email },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return {
      ok: true,
      message: clear
        ? '連絡先を消しました。この取引先のメールの差出人は照合されなくなります。'
        : changed ? `連絡先を ${email.toLowerCase()} にしました。これからの承認メールの差出人はこのドメインと照合します。` : '同じ連絡先がすでに登録されています（変更なし）。',
      changedId: recordIdOf(result.data)
    };
  }
  if (refreshesListOn(result.code)) revalidatePath('/partners');
  return refusalState(result);
}

/**
 * P7: create a customer (POST /api/partner-accounts) and edit its postal code / address / telephone
 * (PATCH /api/partner-accounts/:id/profile). Admin only — the API is the gate (403 CEO_ONLY) and writes the
 * audit row; the checks here only save a round trip. The form's Idempotency-Key is forwarded.
 */
function profileProblem(postalCode: string, address: string, phone: string): string | null {
  if (postalCode.length > 0 && normalizePostalCode(postalCode) === null) return '郵便番号は 7 桁の数字（例: 100-0005）で入力してください。';
  if ([...address].length > 300) return '住所は 300 文字までで入力してください。';
  if (phone.length > 0 && !isPhoneNumber(phone)) return '電話番号は数字とハイフンで入力してください（例: 03-1234-5678）。';
  return null;
}

/** Count the same characters as the API (code points, not UTF-16 units). */
function codePoints(value: string): number {
  return [...value].length;
}

export async function createPartnerAccountAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const name = field(formData, 'name');
  const externalCode = field(formData, 'externalCode');
  const postalCode = field(formData, 'postalCode');
  const address = field(formData, 'address');
  const phone = field(formData, 'phone');
  const contactEmail = field(formData, 'contactEmail');
  if (name.length === 0) return missing('顧客の名前を入力してください。');
  if (codePoints(name) > 200) return missing('顧客の名前は 200 文字までで入力してください。');
  if (externalCode.length > 64) return missing('取引先コードは 64 文字までで入力してください。');
  if (contactEmail.length > 0 && !isContactEmail(contactEmail)) return missing('連絡先はメールアドレスの形式で入力してください（例: approvals@customer.example.jp）。顧客も登録していません。');
  const problem = profileProblem(postalCode, address, phone);
  if (problem) return missing(problem);
  const result = await callApi('/api/partner-accounts', {
    method: 'POST',
    // p8 G7: one request — the API creates the customer and its contact e-mail in one transaction (both or neither).
    body: {
      name, externalCode: externalCode || null, postalCode: postalCode || null, address: address || null, phone: phone || null,
      ...(contactEmail ? { contactEmail } : {})
    },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    return {
      ok: true,
      message: contactEmail
        ? `顧客「${name}」と連絡先 ${contactEmail.toLowerCase()} を登録しました。これからの承認メールの差出人はこのドメインと照合します。`
        : `顧客「${name}」を登録しました。連絡先メールは下の一覧で登録できます。`,
      changedId: recordIdOf(result.data)
    };
  }
  if (refreshesListOn(result.code)) revalidatePath('/partners');
  return refusalState(result);
}

/**
 * p7/seven: register THE セブン化学 account once (POST /api/partner-accounts/seven). Same fields and checks as
 * a customer; the API refuses a second one (409 SEVEN_ACCOUNT_EXISTS) and writes the audit row.
 */
export async function createSevenAccountAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const name = field(formData, 'name');
  const externalCode = field(formData, 'externalCode');
  const postalCode = field(formData, 'postalCode');
  const address = field(formData, 'address');
  const phone = field(formData, 'phone');
  if (name.length === 0) return missing('セブン化学の名前を入力してください。');
  if (codePoints(name) > 200) return missing('セブン化学の名前は 200 文字までで入力してください。');
  if (externalCode.length > 64) return missing('取引先コードは 64 文字までで入力してください。');
  const problem = profileProblem(postalCode, address, phone);
  if (problem) return missing(problem);
  const result = await callApi('/api/partner-accounts/seven', {
    method: 'POST',
    body: { name, externalCode: externalCode || null, postalCode: postalCode || null, address: address || null, phone: phone || null },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    revalidatePath('/projects/new');
    return { ok: true, message: `セブン化学「${name}」を登録しました。案件の登録で選べます。連絡先メールは下の一覧で登録できます。`, changedId: recordIdOf(result.data) };
  }
  if (result.code === 'SEVEN_ACCOUNT_EXISTS' || refreshesListOn(result.code)) revalidatePath('/partners');
  if (isDeletedSevenName(result)) return { ...refusalState(result), ...SEVEN_NAME_DELETED_TEXT };
  return refusalState(result);
}

/**
 * fix2 (N-1): on POST /api/partner-accounts/seven, 409 PARTNER_ACCOUNT_DUPLICATE with `field: "name"` is only
 * answered for a soft-deleted セブン化学 of the same name (a live one is 409 SEVEN_ACCOUNT_EXISTS, checked first
 * under the lock). The dictionary text of the code (「同じ名前の顧客…一覧で確認」) is not true there, so this form
 * says what happened, in both languages. `field: "externalCode"` keeps the dictionary text.
 */
const SEVEN_NAME_DELETED_TEXT = {
  message: '同じ名前のセブン化学が過去に登録され、削除されています。削除した名前は使えないので、別の名前で登録してください。',
  messageKo: '같은 이름의 세븐화학이 이전에 등록되었다가 삭제되었습니다. 삭제된 이름은 쓸 수 없으니 다른 이름으로 등록하세요.'
} as const;

function isDeletedSevenName(result: { code?: string | null | undefined; status: number; data?: unknown }): boolean {
  if (result.status !== 409 || result.code !== 'PARTNER_ACCOUNT_DUPLICATE') return false;
  const data = result.data;
  return typeof data === 'object' && data !== null && (data as { field?: unknown }).field === 'name';
}

export async function updatePartnerProfileAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const postalCode = field(formData, 'postalCode');
  const address = field(formData, 'address');
  const phone = field(formData, 'phone');
  if (!isPartnerAccountId(accountId)) return missing('取引先を読み取れませんでした。画面を再読み込みしてください。');
  const problem = profileProblem(postalCode, address, phone);
  if (problem) return missing(problem);
  const result = await callApi(`/api/partner-accounts/${encodeURIComponent(accountId)}/profile`, {
    method: 'PATCH',
    body: { postalCode: postalCode || null, address: address || null, phone: phone || null },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return { ok: true, message: changed ? '住所・郵便番号・電話番号を保存しました。変更は履歴に残ります。' : '変更はありません（同じ内容がすでに登録されています）。', changedId: recordIdOf(result.data) };
  }
  if (refreshesListOn(result.code)) revalidatePath('/partners');
  return refusalState(result);
}

export async function updatePartnerIdentityAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const name = field(formData, 'name');
  const externalCode = field(formData, 'externalCode');
  if (!isPartnerAccountId(accountId)) return missing('取引先を読み取れませんでした。画面を再読み込みしてください。');
  if (name.length === 0) return missing('顧客の名前を入力してください。');
  if (codePoints(name) > 200) return missing('顧客の名前は 200 文字までで入力してください。');
  if (externalCode.length > 64) return missing('取引先コードは 64 文字までで入力してください。');
  const result = await callApi(`/api/partner-accounts/${encodeURIComponent(accountId)}/identity`, {
    method: 'PATCH',
    body: { name, externalCode: externalCode || null },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return { ok: true, message: changed ? '名前と取引先コードを保存しました。前の値は履歴に残ります。' : '変更はありません（同じ名前とコードがすでに登録されています）。', changedId: recordIdOf(result.data) };
  }
  if (refreshesListOn(result.code)) revalidatePath('/partners');
  return refusalState(result);
}

export async function updatePartnerActivationAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const activation = field(formData, 'activation');
  if (!isPartnerAccountId(accountId)) return missing('取引先を読み取れませんでした。画面を再読み込みしてください。');
  if (activation !== 'stop' && activation !== 'restart') return missing('使用停止か再開かを読み取れませんでした。画面を再読み込みしてください。');
  const result = await callApi(`/api/partner-accounts/${encodeURIComponent(accountId)}/activation`, {
    method: 'PATCH',
    body: { isActive: activation === 'restart' },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/partners');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return { ok: true, message: changed ? (activation === 'stop' ? 'この顧客を使用停止にしました。新しい案件には選べません。' : 'この顧客の使用を再開しました。') : '変更はありません（すでにその状態です）。', changedId: recordIdOf(result.data) };
  }
  if (refreshesListOn(result.code)) revalidatePath('/partners');
  return refusalState(result);
}
