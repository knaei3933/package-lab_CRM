'use server';

import { cookies, headers } from 'next/headers';
import { apiBaseUrl, apiTimeoutMs, readSessionToken, SESSION_COOKIE } from '../lib/api';
import { refusalState } from '../lib/action-result';
import { describeApiFailure } from '../lib/error-dictionary';
import { trustedClientAddress } from '../lib/login-relay';
import { ownPasswordSessionCookie } from '../lib/own-password';
import type { ActionState } from '../lib/types';

/**
 * p7/seven: the signed-in person changes their own password (POST /api/me/password). The API checks
 * the current password (counted by the login lock), makes the new one, revokes every session of this
 * person — the one that asked too — and issues a fresh session like a login. This action therefore
 * talks to the API itself (not callApi): it must carry the API's new session cookie to the browser,
 * or the next screen would be the login. No Idempotency-Key: the answer holds a password shown once.
 */
export async function changeOwnPasswordAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const value = formData.get('currentPassword');
  const currentPassword = typeof value === 'string' ? value : '';
  if (currentPassword.length === 0) return { ok: false, message: 'いまのパスワードを入力してください。' };
  const token = await readSessionToken();
  if (!token) return { ok: false, message: 'ログインの有効期限が切れました。もう一度ログインしてください。', code: 'SESSION_EXPIRED' };
  const forwarded = trustedClientAddress(await headers());
  let response: Response;
  let raw: string;
  try {
    response = await fetch(`${apiBaseUrl}/api/me/password`, {
      method: 'POST',
      headers: {
        cookie: `${SESSION_COOKIE}=${token}`,
        'content-type': 'application/json',
        ...(forwarded ? { 'x-forwarded-for': forwarded } : {})
      },
      body: JSON.stringify({ currentPassword }),
      cache: 'no-store',
      signal: AbortSignal.timeout(apiTimeoutMs())
    });
    raw = await response.text();
  } catch {
    // Not settled: the change may or may not have happened; the screen says to check by logging in.
    return { ok: false, message: 'サーバーから答えがありませんでした。パスワードが変わったかは、ログインしなおして確かめてください。' };
  }
  let data: Record<string, unknown> | null = null;
  try { data = JSON.parse(raw) as Record<string, unknown>; } catch { data = null; }
  if (!response.ok) {
    const code = typeof data?.code === 'string' ? data.code : null;
    const text = describeApiFailure({ status: response.status, code, apiMessage: typeof data?.error === 'string' ? data.error : null });
    return refusalState({ error: text.message, errorKo: text.messageKo, code: response.status === 401 ? 'SESSION_EXPIRED' : code ?? text.code, status: response.status, failure: null, data });
  }
  const password = data?.oneTimePassword;
  const session = ownPasswordSessionCookie(response.headers.getSetCookie());
  if (typeof password !== 'string' || password.length === 0 || !session) {
    return { ok: false, message: 'パスワードの変更の答えを読み取れませんでした。ログインしなおして確かめてください。', settled: true };
  }
  (await cookies()).set(SESSION_COOKIE, session.value, {
    path: '/', httpOnly: true, sameSite: 'lax', secure: session.secure, ...(session.expires ? { expires: session.expires } : {})
  });
  const others = typeof data?.revokedSessionCount === 'number' ? Math.max(0, data.revokedSessionCount - 1) : null;
  return {
    ok: true,
    message: `パスワードを変えました。${others === null ? 'ほかの端末のログインは切れました。' : others > 0 ? `ほかの端末のログイン ${others} 件を切りました。` : ''}この画面はそのまま使えます。次のログインから新しいパスワードを使ってください。`,
    oneTimePassword: password,
    settled: true
  };
}
