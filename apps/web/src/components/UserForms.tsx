'use client';

import { startTransition, useActionState, useEffect, useId, useRef, useState } from 'react';
import { ConfirmDialog } from './ConfirmDialog';
import { KoGloss } from './RenderedContext';
import { ActionForm, type FormAction } from './ActionForm';
import type { ConfirmOptions } from './form-feedback';
import type { ActionState } from '../lib/types';
import { DISPLAY_NAME_MAX } from '@kanei/core/user-input';
import { shouldResetAfterResult } from '../lib/form-validation';
import { createSubmitInFlight } from '../lib/saved-record';

const ROLES = [
  { value: 'staff', label: '担当者', ko: '담당자' },
  { value: 'viewer', label: '閲覧者', ko: '열람자' },
  { value: 'auditor', label: '監査', ko: '감사' }
] as const;

/** P-7: the Korean gloss follows the display language (KoGloss), never a fixed span. */
function Ko({ children }: { children: string }) {
  return <KoGloss ko={children} className="p7-users-ko" />;
}

/**
 * The role choices. An <option> holds text only (no <span lang>), so it carries the Japanese name alone; the Korean
 * names stand beside the select as a KoGloss (a Korean-marked run, drawn only when the Korean line is on — P-7).
 */
function RoleOptions() {
  return ROLES.map((role) => <option key={role.value} value={role.value}>{role.label}</option>);
}

/** Keep the decision sentence and its Korean gloss in one testable helper. */
export function roleChangeConfirmText(displayName: string, nextRole: string) {
  const auditor = nextRole === 'auditor';
  return {
    title: `${displayName} の役割を変えますか？`,
    body: auditor
      ? '次のリクエストから、すぐ新しい役割で判断されます。監査（auditor）に変えると、その人はログインしなおしになります。'
      : '次のリクエストから、すぐ新しい役割で判断されます。',
    bodyKo: auditor
      ? '다음 요청부터 바로 새 역할로 판단합니다. 감사(auditor)로 바꾸면 그 사용자는 다시 로그인해야 합니다.'
      : '다음 요청부터 바로 새 역할로 판단합니다.'
  };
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

/**
 * Initial password is part of this form's one server-action answer, not page data.
 * p7/polish fix 2: React's form-action path resets the form after every result, so a
 * refusal (「表示名は64文字までです」, a taken login name) emptied what was typed. Like
 * the shared form shell (review H1), the form dispatches the action itself and resets
 * only after a success. Before hydration it still posts to the server action.
 */
export function UserCreateForm({ action }: { action: FormAction }) {
  const [state, formAction, pending] = useActionState(action, null);
  const password = state?.ok && typeof state.oneTimePassword === 'string' ? state.oneTimePassword : null;
  const displayNameHintId = useId();
  const loginNameHintId = useId();
  const formRef = useRef<HTMLFormElement>(null);
  const resetFor = useRef<typeof state>(null);
  // p7/polish fix 3 (review Low-1): a ref-held lock like the shell's (P0 R05 H7) — React's
  // pending arrives a render later, so a second press in the same tick sent the action
  // again and its refusal (the login name now taken) replaced the success and its password.
  const [inFlight] = useState(createSubmitInFlight);
  inFlight.observe(state, pending === true);
  useEffect(() => {
    if (!formRef.current || !shouldResetAfterResult(state, resetFor.current)) return;
    resetFor.current = state;
    formRef.current.reset();
  }, [state]);
  return (
    <form
      ref={formRef}
      action={formAction}
      className="p7-users-form"
      aria-busy={pending}
      onSubmit={(event) => {
        event.preventDefault();
        if (pending || !inFlight.acquire(state)) return;
        const formData = new FormData(event.currentTarget);
        startTransition(() => formAction(formData));
      }}
    >
      <label className="p7-users-field">
        ログイン名 <Ko>로그인 이름</Ko>
        <input name="username" type="text" required minLength={3} maxLength={64} autoComplete="off" inputMode="email" aria-describedby={loginNameHintId} />
        {/* p8/login-ci Q4: login names are one name whatever their letter case (0036). */}
        <span id={loginNameHintId} className="p7-users-hint">
          大文字・小文字は区別しません（Tanaka と tanaka は同じです）。 <Ko>대문자·소문자는 구별하지 않습니다(Tanaka와 tanaka는 같습니다).</Ko>
        </span>
      </label>
      <label className="p7-users-field">
        表示名 <Ko>표시 이름</Ko>
        {/* The API allows 64 code points; HTML maxLength counts UTF-16 units, so leave room for 64 of any width. */}
        <input name="displayName" type="text" required maxLength={128} autoComplete="off" aria-describedby={displayNameHintId} />
        <span id={displayNameHintId} className="p7-users-hint">
          {DISPLAY_NAME_MAX}文字まで。 <Ko>{`${DISPLAY_NAME_MAX}자까지`}</Ko>
        </span>
      </label>
      <label className="p7-users-field">
        役割 <Ko>역할</Ko>
        <select name="role" required defaultValue="staff">
          <RoleOptions />
        </select>
        <Ko>{ROLES.map((role) => role.ko).join(' · ')}</Ko>
      </label>
      <button type="submit" className="p7-users-button" disabled={pending}>追加する <Ko>추가</Ko></button>
      {state && !state.ok ? <p className="p7-users-error" role="alert">{state.message}{state.messageKo ? <> <Ko>{state.messageKo}</Ko></> : null}</p> : null}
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
  const formRef = useRef<HTMLFormElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  return (
    <form
      ref={formRef}
      action={formAction}
      className="p7-users-inline-form"
      aria-busy={pending}
      onSubmit={(event) => {
        if (!confirmOpen) {
          event.preventDefault();
          setConfirmOpen(true);
        }
      }}
    >
      <input type="hidden" name="userId" value={userId} />
      <button
        ref={buttonRef}
        type="submit"
        className="p7-users-button p7-users-button-subtle"
        disabled={pending}
        aria-label={`${displayName} のパスワードを出しなおす`}
      >
        {/* fix 1 (review L-1): the label is one word; the Korean gloss may take the next line. */}
        <span className="p7-users-nowrap">パスワード出しなおし</span> <Ko>비밀번호 재발급</Ko>
      </button>
      {state && !state.ok ? <p className="p7-users-error" role="alert">{state.message}</p> : null}
      {state?.ok ? <p className="p7-users-ok">{state.message}</p> : null}
      {password ? <PasswordOnce password={password} /> : null}
      <ConfirmDialog
        open={confirmOpen}
        title={`${displayName} のパスワードを出しなおしますか？`}
        body="今のログインはすべて切れます。新しいパスワードは、確認後に一度だけ表示します。"
        bodyKo="현재 로그인은 모두 종료됩니다. 새 비밀번호는 확인 후 한 번만 표시됩니다."
        summary={[]}
        confirmLabel="出しなおす"
        confirmLabelKo="재발급"
        cancelLabelKo="취소"
        tone="danger"
        onConfirm={() => {
          setConfirmOpen(false);
          formRef.current?.requestSubmit();
        }}
        onCancel={() => {
          setConfirmOpen(false);
          buttonRef.current?.focus();
        }}
      />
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
  const [selectedRole, setSelectedRole] = useState(currentRole);
  const confirmText = roleChangeConfirmText(displayName, selectedRole);
  const confirm: ConfirmOptions = {
    title: confirmText.title,
    body: confirmText.body,
    bodyKo: confirmText.bodyKo,
    confirmLabel: '役割を変える',
    confirmLabelKo: '역할 변경',
    cancelLabelKo: '취소'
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
        <select name="role" value={selectedRole} onChange={(event) => setSelectedRole(event.currentTarget.value)} required>
          <RoleOptions />
        </select>
        <Ko>{ROLES.find((role) => role.value === selectedRole)?.ko ?? ''}</Ko>
      </label>
      <input type="hidden" name="userId" value={userId} />
    </ActionForm>
  );
}
