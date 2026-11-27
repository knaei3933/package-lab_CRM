'use client';

import { useActionState, useId } from 'react';
import type { FormAction } from './ActionForm';

/**
 * p7/seven: /settings/password — the signed-in person's own password. The current password is
 * asked every time; the new one is made by the server (the same 24-character rule as every first
 * password) and shown once, in this form's answer only.
 */
export function OwnPasswordForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, null);
  const password = state?.ok && typeof state.oneTimePassword === 'string' ? state.oneTimePassword : null;
  const fieldId = useId();
  const newId = useId();
  const noteId = useId();
  return (
    <form action={formAction} className="p7-users-form" aria-busy={pending} data-own-password="">
      <label className="p7-users-field" htmlFor={fieldId}>
        いまのパスワード <span className="p7-users-ko" lang="ko">현재 비밀번호</span>
      </label>
      <input id={fieldId} name="currentPassword" type="password" required maxLength={1024} autoComplete="current-password" />
      <button type="submit" className="p7-users-button" disabled={pending}>
        {pending ? '変えています…' : 'パスワードを変える'} <span className="p7-users-ko" lang="ko">비밀번호 변경</span>
      </button>
      {state && !state.ok ? <p className="p7-users-error" role="alert">{state.message}</p> : null}
      {state?.ok ? <p className="p7-users-ok" role="status">{state.message}</p> : null}
      {password ? (
        <div className="p7-users-password" aria-live="polite" data-own-password-new="">
          <label htmlFor={newId}>新しいパスワード <span className="p7-users-ko" lang="ko">새 비밀번호</span></label>
          <input id={newId} className="p7-users-password-value" value={password} readOnly autoComplete="off"
            onFocus={(event) => event.currentTarget.select()} aria-describedby={noteId} />
          <p id={noteId} className="p7-users-note">
            今だけ表示します。安全な所に控えてから、この画面を離れてください。もう一度は表示できません。
          </p>
        </div>
      ) : null}
    </form>
  );
}
