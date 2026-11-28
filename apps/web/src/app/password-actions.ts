'use server';

import { cookies, headers } from 'next/headers';
import { apiBaseUrl, apiTimeoutMs, callApi, readSessionToken, SESSION_COOKIE } from '../lib/api';
import { refusalState } from '../lib/action-result';
import { describeApiFailure } from '../lib/error-dictionary';
import { trustedClientAddress } from '../lib/login-relay';
import { ownPasswordSessionCookie } from '../lib/own-password';
import type { ActionState } from '../lib/types';

/**
 * p7/seven: the signed-in person changes their own password, in two steps (fix1, p7-seven-accept1 M-1).
 *
 * Step 1 (POST /api/me/password) checks the current password and shows a new password made by the
 * server, NOT in effect yet. Step 2 (POST /api/me/password/confirm) switches when the person types it
 * back; the API then revokes every session of this person — the one that asked too — and issues a
 * fresh one like a login, so step 2 talks to the API itself (not callApi) to carry that cookie to the
 * browser. A lost answer never leaves a password nobody knows: after step 1 nothing has changed, and
 * whoever sent step 2 has just typed the new password. No Idempotency-Key on either step.
 */
export async function prepareOwnPasswordAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const value = formData.get('currentPassword');
  const currentPassword = typeof value === 'string' ? value : '';
  if (currentPassword.length === 0) return { ok: false, message: 'いまのパスワードを入力してください。', messageKo: '현재 비밀번호를 입력하세요.' };
  const result = await callApi<{ pendingPassword?: unknown; confirmToken?: unknown }>('/api/me/password', {
    method: 'POST',
    body: { currentPassword }
  });
  if (!result.ok) {
    // Step 1 writes nothing on the server, so a lost answer is safe to say plainly.
    if (result.failure) {
      return {
        ok: false,
        message: 'サーバーから答えがありませんでした。パスワードは変わっていません（いまのパスワードのままです）。少し待ってから、もう一度やりなおしてください。',
        messageKo: '서버에서 응답이 없었습니다. 비밀번호는 바뀌지 않았습니다(현재 비밀번호 그대로입니다). 잠시 기다린 뒤 다시 하세요.'
      };
    }
    return refusalState(result);
  }
  const pending = result.data?.pendingPassword;
  const token = result.data?.confirmToken;
  if (typeof pending !== 'string' || pending.length === 0 || typeof token !== 'string' || token.length === 0) {
    return {
      ok: false,
      message: '新しいパスワードを受けとれませんでした。パスワードは変わっていません。もう一度やりなおしてください。',
      messageKo: '새 비밀번호를 받지 못했습니다. 비밀번호는 바뀌지 않았습니다. 다시 하세요.',
      settled: true
    };
  }
  return {
    ok: true,
    message: '新しいパスワードを作りました。まだ切りかわっていません（いまのパスワードのままです）。下の新しいパスワードを控えてから、打ちこんで切りかえてください。',
    messageKo: '새 비밀번호를 만들었습니다. 아직 바뀌지 않았습니다(현재 비밀번호 그대로입니다). 아래 새 비밀번호를 적어 둔 뒤 입력해서 전환하세요.',
    oneTimePassword: pending,
    confirmToken: token,
    settled: true
  };
}

export async function confirmOwnPasswordAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const typedValue = formData.get('newPassword');
  const tokenValue = formData.get('confirmToken');
  const newPassword = typeof typedValue === 'string' ? typedValue.trim() : '';
  const confirmToken = typeof tokenValue === 'string' ? tokenValue : '';
  if (newPassword.length === 0) return { ok: false, message: '表示された新しいパスワードを打ちこんでください。', messageKo: '표시된 새 비밀번호를 입력하세요.' };
  if (confirmToken.length === 0) {
    return {
      ok: false,
      message: '切りかえの情報を読みとれませんでした。パスワードは変わっていません。はじめからやりなおしてください。',
      messageKo: '전환 정보를 읽지 못했습니다. 비밀번호는 바뀌지 않았습니다. 처음부터 다시 하세요.',
      settled: true
    };
  }
  const token = await readSessionToken();
  if (!token) {
    return {
      ok: false,
      message: 'ログインの有効期限が切れました。もう一度ログインしてください。',
      messageKo: '로그인 유효 기간이 지났습니다. 다시 로그인하세요.',
      code: 'SESSION_EXPIRED'
    };
  }
  const forwarded = trustedClientAddress(await headers());
  let response: Response;
  let raw: string;
  try {
    response = await fetch(`${apiBaseUrl}/api/me/password/confirm`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE}=${token}`,
        'content-type': 'application/json',
        ...(forwarded ? { 'x-forwarded-for': forwarded } : {})
      },
      body: JSON.stringify({ confirmToken, newPassword }),
      cache: 'no-store',
      signal: AbortSignal.timeout(apiTimeoutMs())
    });
    raw = await response.text();
  } catch {
    // Not settled: the switch may or may not have happened — and either way the person knows both passwords.
    return {
      ok: false,
      message: 'サーバーから答えがありませんでした。切りかわったかどうかは、いま打ちこんだ新しいパスワードでログインして確かめてください（切りかわっていなければ、いまのパスワードのままです）。',
      messageKo: '서버에서 응답이 없었습니다. 바뀌었는지는 방금 입력한 새 비밀번호로 로그인해서 확인하세요(바뀌지 않았다면 현재 비밀번호 그대로입니다).',
      code: 'OWN_PASSWORD_CONFIRM_UNANSWERED'
    };
  }
  let data: Record<string, unknown> | null = null;
  try { data = JSON.parse(raw) as Record<string, unknown>; } catch { data = null; }
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : null;
    const text = describeApiFailure({ status: response.status, code, apiMessage: typeof data?.error === 'string' ? data.error : null });
    return refusalState({ error: text.message, errorKo: text.messageKo, code: response.status === 401 ? 'SESSION_EXPIRED' : code ?? text.code, status: response.status, failure: null, data });
  }
  const session = ownPasswordSessionCookie(response.headers.getSetCookie());
  if (data?.changed !== true || !session) {
    return {
      ok: false,
      message: '切りかえの答えを読みとれませんでした。新しいパスワードでログインして確かめてください。',
      messageKo: '전환 응답을 읽지 못했습니다. 새 비밀번호로 로그인해서 확인하세요.',
      settled: true
    };
  }
  (await cookies()).set(SESSION_COOKIE, session.value, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: session.secure, ...(session.expires ? { expires: session.expires } : {})
  });
  const others = typeof data?.revokedSessionCount === 'number' ? Math.max(0, data.revokedSessionCount - 1) : null;
  return {
    ok: true,
    message: `新しいパスワードに切りかえました。${others === null ? 'ほかの端末のログインは切れました。' : others > 0 ? `ほかの端末のログイン ${others} 件を切りました。` : ''}この画面はそのまま使えます。次のログインから新しいパスワードを使ってください。`,
    messageKo: `새 비밀번호로 전환했습니다. ${others === null ? '다른 기기의 로그인은 끊겼습니다. ' : others > 0 ? `다른 기기의 로그인 ${others}건을 끊었습니다. ` : ''}이 화면은 그대로 쓸 수 있습니다. 다음 로그인부터 새 비밀번호를 쓰세요.`,
    settled: true
  };
}
