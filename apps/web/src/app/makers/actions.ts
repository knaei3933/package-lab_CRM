'use server';

import { revalidatePath } from 'next/cache';
import { callApi } from '../../lib/api';
import { recordIdOf, refreshesListOn, refusalState } from '../../lib/action-result';
import { RECIPIENT_EMAIL_INVALID_MESSAGE } from '../../lib/form-messages';
import { profileProblem } from '../../lib/partner-contacts';
import { isUuidLike, MAKER_NAME_DUPLICATE_MESSAGE, RECIPIENT_DUPLICATE_MESSAGE } from '../../lib/maker-master';
import { idempotencyKeyOf } from '../../lib/project-context';
import type { ActionState } from '../../lib/types';

/**
 * P2 R33 (contract v1.2 §4): the representative's メーカーの宛先 page — add a
 * maker, add an address, make one the default, stop or resume one. No delete.
 *
 * These writes belong to no project (the master is company-wide, the page lives
 * outside /p/{案件}/), so they carry no rendered project and no
 * X-Kanei-Expected-Project: refuseIfProjectSwitched is for project writes and
 * would refuse every form here (the root layout renders project ''). The API is
 * the gate — admin only (403 CEO_ONLY otherwise); the web checks only the shape
 * of what it sends. Every write forwards the form's Idempotency-Key.
 */

function field(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

const missing = (message: string): ActionState => ({ ok: false, message });

/** P0 R10: the same e-mail shape the maker PO's typed recipient is checked with. */
function isEmailAddress(value: string): boolean {
  return value.length <= 254 && /^[^\s@<>(),;:"]+@[^\s@<>(),;:"]+\.[^\s@<>(),;:"]+$/.test(value);
}

async function send(formData: FormData, method: 'POST' | 'PATCH', path: string, body: unknown, success: string, duplicate?: string): Promise<ActionState> {
  const result = await callApi(path, { method, body, idempotencyKey: idempotencyKeyOf(formData) });
  if (result.ok) {
    revalidatePath('/makers');
    return { ok: true, message: success, changedId: recordIdOf(result.data) };
  }
  // P2 R05: the earlier submit with this key may be stored — the list is read again.
  if (refreshesListOn(result.code)) revalidatePath('/makers');
  // The dictionary's words (MAKER_*_INVALID, *_NOT_FOUND, CEO_ONLY …); DUPLICATE in this screen's words.
  const refused = refusalState(result);
  return duplicate && result.code === 'DUPLICATE' ? { ...refused, message: duplicate, messageKo: null } : refused;
}

export async function createMakerAccountAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const name = field(formData, 'name');
  const externalCode = field(formData, 'externalCode');
  if (name.length === 0) return missing('メーカーの名前を入力してください。');
  if (name.length > 200) return missing('メーカーの名前は200文字までです。');
  if (externalCode.length > 64) return missing('取引先コードは64文字までです。');
  // p8/small Q6: the optional postal code / address / telephone, checked as on /partners (the API is the gate).
  const postalCode = field(formData, 'postalCode');
  const address = field(formData, 'address');
  const phone = field(formData, 'phone');
  const problem = profileProblem(postalCode, address, phone);
  if (problem) return missing(problem);
  const body: Record<string, string> = { name };
  if (externalCode.length > 0) body.externalCode = externalCode;
  if (postalCode.length > 0) body.postalCode = postalCode;
  if (address.length > 0) body.address = address;
  if (phone.length > 0) body.phone = phone;
  return send(
    formData,
    'POST',
    '/api/maker-accounts',
    body,
    `メーカー「${name}」を追加しました。`,
    MAKER_NAME_DUPLICATE_MESSAGE
  );
}

export async function addRecipientAddressAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const email = field(formData, 'email');
  const label = field(formData, 'label');
  if (!isUuidLike(accountId)) return missing('メーカーを読み取れませんでした。画面を再読み込みしてください。');
  if (email.length === 0) return missing('メールアドレスを入力してください。');
  if (!isEmailAddress(email)) return missing(RECIPIENT_EMAIL_INVALID_MESSAGE);
  if (label.length > 100) return missing('表示名は100文字までです。');
  const body: Record<string, unknown> = { email, isDefault: formData.get('isDefault') === 'on' };
  if (label.length > 0) body.label = label;
  return send(
    formData,
    'POST',
    `/api/maker-accounts/${encodeURIComponent(accountId)}/recipient-addresses`,
    body,
    body.isDefault ? '宛先を追加し、既定にしました。これまでの既定は外れます。' : '宛先を追加しました。',
    RECIPIENT_DUPLICATE_MESSAGE
  );
}

const ADDRESS_CHANGES: Readonly<Record<string, { body: Record<string, boolean>; success: string }>> = {
  default: { body: { isDefault: true }, success: '既定を変更しました。これまでの既定は外れます。' },
  deactivate: { body: { isActive: false }, success: '宛先の使用を止めました（既定だった場合は既定もなくなります）。' },
  reactivate: { body: { isActive: true }, success: '宛先の使用を再開しました。' }
};

export async function updateRecipientAddressAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const addressId = field(formData, 'addressId');
  const change = ADDRESS_CHANGES[field(formData, 'change')];
  if (!isUuidLike(addressId)) return missing('宛先を読み取れませんでした。画面を再読み込みしてください。');
  if (!change) return missing('変更の内容を読み取れませんでした。画面を再読み込みしてください。');
  return send(formData, 'PATCH', `/api/maker-recipient-addresses/${encodeURIComponent(addressId)}`, change.body, change.success);
}

/** Characters as code points, the way the API counts the name (an emoji is one). */
function codePoints(value: string): number {
  return [...value].length;
}

/**
 * P7 maker lifecycle: rename a maker account (PATCH /api/maker-accounts/:id/identity). Only the name —
 * the 取引先コード is not changed here, so it is never sent. The earlier name stays in the audit history.
 */
export async function updateMakerIdentityAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const name = field(formData, 'name');
  if (!isUuidLike(accountId)) return missing('メーカーを読み取れませんでした。画面を再読み込みしてください。');
  if (name.length === 0) return missing('メーカーの名前を入力してください。');
  if (codePoints(name) > 200) return missing('メーカーの名前は200文字までです。');
  const result = await callApi(`/api/maker-accounts/${encodeURIComponent(accountId)}/identity`, {
    method: 'PATCH',
    body: { name },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/makers');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return {
      ok: true,
      message: changed ? 'メーカーの名前を保存しました。前の名前は履歴に残ります。' : '変更はありません（同じ名前がすでに登録されています）。',
      changedId: recordIdOf(result.data)
    };
  }
  if (refreshesListOn(result.code)) revalidatePath('/makers');
  return refusalState(result);
}

/** P7 maker lifecycle: stop or resume a maker account (PATCH /api/maker-accounts/:id/activation). */
export async function updateMakerActivationAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const activation = field(formData, 'activation');
  if (!isUuidLike(accountId)) return missing('メーカーを読み取れませんでした。画面を再読み込みしてください。');
  if (activation !== 'stop' && activation !== 'restart') return missing('使用停止か再開かを読み取れませんでした。画面を再読み込みしてください。');
  const result = await callApi(`/api/maker-accounts/${encodeURIComponent(accountId)}/activation`, {
    method: 'PATCH',
    body: { isActive: activation === 'restart' },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/makers');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return {
      ok: true,
      message: changed
        ? (activation === 'stop' ? 'このメーカーを使用停止にしました。新しい案件には選べません。' : 'このメーカーの使用を再開しました。')
        : '変更はありません（すでにその状態です）。',
      changedId: recordIdOf(result.data)
    };
  }
  if (refreshesListOn(result.code)) revalidatePath('/makers');
  return refusalState(result);
}

/**
 * p8/small Q6 (G3): the maker's postal code / address / telephone (PATCH /api/maker-accounts/:id/profile), the
 * customer's form on /partners for a maker. All three are sent; a blank one clears it. The API is the gate
 * (admin only) and writes the audit row with the earlier values.
 */
export async function updateMakerProfileAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const accountId = field(formData, 'accountId');
  const postalCode = field(formData, 'postalCode');
  const address = field(formData, 'address');
  const phone = field(formData, 'phone');
  if (!isUuidLike(accountId)) return missing('メーカーを読み取れませんでした。画面を再読み込みしてください。');
  const problem = profileProblem(postalCode, address, phone);
  if (problem) return missing(problem);
  const result = await callApi(`/api/maker-accounts/${encodeURIComponent(accountId)}/profile`, {
    method: 'PATCH',
    body: { postalCode: postalCode || null, address: address || null, phone: phone || null },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (result.ok) {
    revalidatePath('/makers');
    const changed = (result.data as { changed?: unknown } | null)?.changed !== false;
    return {
      ok: true,
      message: changed ? '住所・郵便番号・電話番号を保存しました。変更は履歴に残ります。' : '変更はありません（同じ内容がすでに登録されています）。',
      changedId: recordIdOf(result.data)
    };
  }
  if (refreshesListOn(result.code)) revalidatePath('/makers');
  return refusalState(result);
}
