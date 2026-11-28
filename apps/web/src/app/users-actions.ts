'use server';

import { notFound } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { callApi, loadSessionUser } from '../lib/api';
import { refusalState } from '../lib/action-result';
import { DISPLAY_NAME_MAX, displayNameLength } from '@kanei/core/user-input';
import type { ActionState } from '../lib/types';

const MANAGEABLE_ROLES = new Set(['staff', 'viewer', 'auditor']);

/** Server-action authorization is not display logic: every action re-reads /api/me. */
async function requireAdminAction(): Promise<void> {
  const user = await loadSessionUser();
  if (!user) notFound();
  if (user.role !== 'admin') notFound();
}

function text(formData: FormData, name: string): string {
  const value = formData.get(name);
  return typeof value === 'string' ? value : '';
}

async function lifecycleAction(path: string, method: 'POST' | 'PATCH', body?: unknown): Promise<ActionState> {
  await requireAdminAction();
  const answer = await callApi<{ user?: { id?: unknown } }>(path, { method, body });
  if (!answer.ok) return refusalState(answer);
  revalidatePath('/users');
  return {
    ok: true,
    message: method === 'POST' ? '利用者の状態を更新しました。' : '役割を変更しました。',
    changedId: typeof answer.data?.user?.id === 'string' ? answer.data.user.id : null,
    settled: true
  };
}

/**
 * p7/polish fix 1 (review L-3): the API answers a long display name with a bare
 * 422, which the screen can only call 「入力内容に誤りがあります」. Counted here with
 * the API's own function, the refusal names the field, the limit and the count.
 * The API still decides; this only says it first.
 */
function displayNameTooLong(displayName: string): ActionState | null {
  const count = displayNameLength(displayName);
  if (count <= DISPLAY_NAME_MAX) return null;
  return {
    ok: false,
    message: `表示名は${DISPLAY_NAME_MAX}文字までです（いま${count}文字）。短くしてから追加してください。`,
    messageKo: `표시 이름은 ${DISPLAY_NAME_MAX}자까지입니다(지금 ${count}자). 줄인 뒤 추가하세요.`,
    code: 'VALIDATION_FAILED',
    settled: true
  };
}

export async function createUserAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  await requireAdminAction();
  const displayName = text(formData, 'displayName').trim();
  const tooLong = displayNameTooLong(displayName);
  if (tooLong) return tooLong;
  const answer = await callApi<{ user?: { id?: unknown }; initialPassword?: unknown }>('/api/users', {
    method: 'POST',
    body: {
      username: text(formData, 'username').trim(),
      displayName,
      role: text(formData, 'role')
    }
  });
  if (!answer.ok) return refusalState(answer);
  const password = answer.data?.initialPassword;
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, message: 'パスワードを作れませんでした。画面を再読み込みしてください。', settled: true };
  }
  revalidatePath('/users');
  return {
    ok: true,
    message: '利用者を追加しました。はじめのパスワードを今だけ伝えてください。',
    changedId: typeof answer.data?.user?.id === 'string' ? answer.data.user.id : null,
    oneTimePassword: password,
    settled: true
  };
}

export async function resetPasswordAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const userId = text(formData, 'userId');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(userId)) {
    return { ok: false, message: '利用者を選び直してください。', code: 'USER_NOT_FOUND', settled: true };
  }
  await requireAdminAction();
  const answer = await callApi<{ user?: { id?: unknown }; oneTimePassword?: unknown }>(
    `/api/users/${encodeURIComponent(userId)}/password-reset`,
    { method: 'POST' }
  );
  if (!answer.ok) return refusalState(answer);
  const password = answer.data?.oneTimePassword;
  if (typeof password !== 'string' || password.length === 0) {
    return { ok: false, message: 'パスワードを作れませんでした。画面を再読み込みしてください。', settled: true };
  }
  revalidatePath('/users');
  return {
    ok: true,
    message: 'パスワードを出しなおしました。今だけ伝えてください。その人のログインはすべて切れます。',
    changedId: typeof answer.data?.user?.id === 'string' ? answer.data.user.id : null,
    oneTimePassword: password,
    settled: true
  };
}

export async function deactivateUserAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  return lifecycleAction(`/api/users/${encodeURIComponent(text(formData, 'userId'))}/deactivate`, 'POST');
}

export async function resumeUserAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  return lifecycleAction(`/api/users/${encodeURIComponent(text(formData, 'userId'))}/resume`, 'POST');
}

export async function changeRoleAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const role = text(formData, 'role');
  if (!MANAGEABLE_ROLES.has(role)) {
    return { ok: false, message: '役割を選んでください。', code: 'VALIDATION_FAILED', settled: true };
  }
  return lifecycleAction(`/api/users/${encodeURIComponent(text(formData, 'userId'))}/role`, 'PATCH', { role });
}
