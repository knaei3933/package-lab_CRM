'use client';

import { useActionState, useId } from 'react';
import type { ActionState } from '../lib/types';
import type { FormAction } from './ActionForm';
import { FormResult } from './form-feedback';
import { KoGloss } from './RenderedContext';

/**
 * p7/seven: /settings/password — the signed-in person's own password, in two steps (fix1).
 * 1. The current password is asked; the server makes the new one (the same 24-character rule as every
 *    first password) and shows it once — not in effect yet.
 * 2. The person types the shown password back; only then does it switch. Until step 2 answers, the
 *    current password stays, so a lost answer never leaves a password nobody knows.
 */
export function OwnPasswordForm({ prepare, confirm }: { prepare: FormAction; confirm: FormAction }) {
  const [prepared, prepareAction, preparing] = useActionState(prepare, null);
  const [confirmed, confirmAction, confirming] = useActionState(confirm, null);
  return (
    <OwnPasswordSteps prepared={prepared} confirmed={confirmed} prepareAction={prepareAction} confirmAction={confirmAction}
      preparing={preparing} confirming={confirming} />
  );
}

/**
 * fix2 (N-4): the two steps drawn from their results. A refusal is the shared FormResult line (the Korean
 * sentence for a Korean-display user, the 「ログインする」 way out for a lost session), like the other forms;
 * the two success lines carry their Korean gloss the same way.
 */
export function OwnPasswordSteps({ prepared, confirmed, prepareAction, confirmAction, preparing, confirming }: {
  prepared: ActionState | null;
  confirmed: ActionState | null;
  prepareAction: (formData: FormData) => void;
  confirmAction: (formData: FormData) => void;
  preparing: boolean;
  confirming: boolean;
}) {
  const pending = prepared?.ok && typeof prepared.oneTimePassword === 'string' && typeof prepared.confirmToken === 'string'
    ? { password: prepared.oneTimePassword, token: prepared.confirmToken }
    : null;
  const switched = confirmed?.ok === true;
  const currentId = useId();
  const shownId = useId();
  const typedId = useId();
  const noteId = useId();
  return (
    <div className="p7-users-form" data-own-password="">
      <form action={prepareAction} aria-busy={preparing} data-own-password-step="1">
        <label className="p7-users-field" htmlFor={currentId}>
          1. いまのパスワード <span className="p7-users-ko" lang="ko">현재 비밀번호</span>
        </label>
        <input id={currentId} name="currentPassword" type="password" required maxLength={1024} autoComplete="current-password" disabled={switched} />
        <button type="submit" className="p7-users-button" disabled={preparing || switched}>
          {preparing ? '作っています…' : '新しいパスワードを作る'} <span className="p7-users-ko" lang="ko">새 비밀번호 만들기</span>
        </button>
        <FormResult state={prepared && !prepared.ok ? prepared : null} />
      </form>
      {pending && !switched ? (
        <div className="p7-users-password" aria-live="polite" data-own-password-new="">
          <p className="p7-users-ok" role="status">{prepared?.message} <KoGloss ko={prepared?.messageKo} /></p>
          <label htmlFor={shownId}>新しいパスワード（まだ切りかわっていません） <span className="p7-users-ko" lang="ko">새 비밀번호(아직 바뀌지 않음)</span></label>
          <input id={shownId} className="p7-users-password-value" value={pending.password} readOnly autoComplete="off"
            onFocus={(event) => event.currentTarget.select()} aria-describedby={noteId} />
          <p id={noteId} className="p7-users-note">
            今だけ表示します。安全な所に控えてから、下に打ちこんで切りかえてください。10 分を過ぎると、はじめからやりなおしです。
            {' '}<KoGloss ko="지금만 표시합니다. 안전한 곳에 적어 둔 뒤 아래에 입력해서 전환하세요. 10분이 지나면 처음부터 다시 해야 합니다." />
          </p>
          <form action={confirmAction} aria-busy={confirming} data-own-password-step="2">
            <input type="hidden" name="confirmToken" value={pending.token} readOnly />
            <label className="p7-users-field" htmlFor={typedId}>
              2. 控えた新しいパスワードを打ちこむ <span className="p7-users-ko" lang="ko">새 비밀번호 입력</span>
            </label>
            <input id={typedId} name="newPassword" type="password" required maxLength={1024} autoComplete="new-password" />
            <button type="submit" className="p7-users-button" disabled={confirming}>
              {confirming ? '切りかえています…' : '新しいパスワードに切りかえる'} <span className="p7-users-ko" lang="ko">새 비밀번호로 전환</span>
            </button>
            <FormResult state={confirmed && !confirmed.ok ? confirmed : null} />
          </form>
        </div>
      ) : null}
      {switched ? (
        <p className="p7-users-ok" role="status" data-own-password-switched="">{confirmed?.message} <KoGloss ko={confirmed?.messageKo} /></p>
      ) : null}
    </div>
  );
}
