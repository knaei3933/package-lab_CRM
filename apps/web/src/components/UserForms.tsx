'use client';

import { useActionState, useId } from 'react';
import { ActionForm, type FormAction } from './ActionForm';
import type { ConfirmOptions } from './form-feedback';
import type { ActionState } from '../lib/types';

const ROLES = [
  { value: 'staff', label: '担当者', ko: '담당자' },
  { value: 'viewer', label: '閲覧者', ko: '열람자' },
  { value: 'auditor', label: '監査', ko: '감사' }
] as const;

function Ko({ children }: { children: string }) {
  return <span className="p7-users-ko" lang="ko">{children}</span>;
}

export function PasswordOnce({ password }: { password: string }) {
  const passwordId = useId();
  const noteId = useId();
  return (
    <div className="p7-users-password" aria-live="polite">
      <label htmlFor={passwordId}>
        はじめのパスワード <Ko>초기 비밀번호</Ko>
      </label>
      <input
        id={passwordId}
        className="p7-users-password-value"
        value={password}
        readOnly
        onFocus={(event) => event.currentTarget.select()}
        aria-describedby={noteId}
      />
      <p id={noteId} className="p7-users-note">
        今だけ表示します。安全な方法で伝え、確認後にこの画面を離れてください。サーバーには戻りません。
        <Ko>지금만 표시합니다. 서버에는 다시 보내지 않습니다.</Ko>
      </p>
    </div>
  );
}

/** Initial password is part of this form's one server-action answer, not page data. */
export function UserCreateForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, null);
  const password = state?.ok && typeof state.oneTimePassword === 'string' ? state.oneTimePassword : null;
  return (
    <form action={formAction} className="p7-users-form" aria-busy={pending}>
      <label className="p7-users-field">
        ログイン名 <Ko>로그인 이름</Ko>
        <input name="username" type="text" required minLength={3} maxLength={64} autoComplete="off" inputMode="email" />
      </label>
      <label className="p7-users-field">
        表示名 <Ko>표시 이름</Ko>
        <input name="displayName" type="text" required maxLength={64} autoComplete="off" />
      </label>
      <label className="p7-users-field">
        役割 <Ko>역할</Ko>
        <select name="role" required defaultValue="staff">
          {ROLES.map((role) => <option key={role.value} value={role.value}>{role.label}（{role.ko}）</option>)}
        </select>
      </label>
      <button type="submit" className="p7-users-button" disabled={pending}>追加する <Ko>추가</Ko></button>
      {state && !state.ok ? <p className="p7-users-error" role="alert">{state.message}</p> : null}
      {state?.ok ? <p className="p7-users-ok">{state.message}</p> : null}
      {password ? <PasswordOnce password={password} /> : null}
    </form>
  );
}

export function UserResetForm({ userId, displayName, action }: {
  userId: string;
  displayName: string;
  action: FormAction;
}) {
  const [state, formAction, pending] = useActionState(action, null);
  const password = state?.ok && typeof state.oneTimePassword === 'string' ? state.oneTimePassword : null;
  return (
    <form
      action={formAction}
      className="p7-users-inline-form"
      aria-busy={pending}
      onSubmit={(event) => {
        if (!window.confirm(`${displayName} のパスワードを出しなおしますか？\n今のログインはすべて切れます。`)) event.preventDefault();
      }}
    >
      <input type="hidden" name="userId" value={userId} />
      <button
        type="submit"
        className="p7-users-button p7-users-button-subtle"
        disabled={pending}
        aria-label={`${displayName} のパスワードを出しなおす`}
      >
        パスワード出しなおし <Ko>비밀번호 재발급</Ko>
      </button>
      {state && !state.ok ? <p className="p7-users-error" role="alert">{state.message}</p> : null}
      {state?.ok ? <p className="p7-users-ok">{state.message}</p> : null}
      {password ? <PasswordOnce password={password} /> : null}
    </form>
  );
}

export function UserStateForm({ userId, displayName, action, suspend }: {
  userId: string;
  displayName: string;
  action: FormAction;
  suspend: boolean;
}) {
  const confirm: ConfirmOptions = suspend
    ? {
        title: `${displayName} を停止しますか？`,
        body: 'その人の今のログインはすべて使えなくなります。過去の記録と割り当ては残ります。',
        confirmLabel: '停止する',
        tone: 'danger'
      }
    : {
        title: `${displayName} を再開しますか？`,
        body: '新しいログインはできるようになります。止める前に使っていたセッションは戻りません。',
        confirmLabel: '再開する'
      };
  return (
    <ActionForm
      action={action}
      submitLabel={suspend ? '停止する' : '再開する'}
      submitLabelKo={suspend ? '정지' : '재개'}
      submitContext={displayName}
      tone={suspend ? 'danger' : undefined}
      quiet={!suspend}
      confirm={confirm}
      draft={false}
    >
      <input type="hidden" name="userId" value={userId} />
    </ActionForm>
  );
}

export function UserRoleForm({ userId, displayName, currentRole, action }: {
  userId: string;
  displayName: string;
  currentRole: string;
  action: FormAction;
}) {
  const confirm: ConfirmOptions = {
    title: `${displayName} の役割を変えますか？`,
    body: '次のリクエストから、すぐ新しい役割で判断されます。',
    confirmLabel: '役割を変える'
  };
  return (
    <ActionForm
      action={action}
      submitLabel="役割を変える"
      submitLabelKo="역할 변경"
      submitContext={displayName}
      quiet
      confirm={confirm}
      draft={false}
    >
      <label className="p7-users-inline-field">
        <span className="visually-hidden">{`${displayName} の役割`}</span>
        <select name="role" defaultValue={currentRole} required>
          {ROLES.map((role) => <option key={role.value} value={role.value}>{role.label}（{role.ko}）</option>)}
        </select>
      </label>
      <input type="hidden" name="userId" value={userId} />
    </ActionForm>
  );
}
