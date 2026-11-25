'use server';

import { revalidatePath } from 'next/cache';
import { redirect } from 'next/navigation';
import { PROJECT_NAME_MAX } from '@kanei/core/project-input';
import { callApi, loadSessionUser } from '../lib/api';
import { refusalState } from '../lib/action-result';
import { idempotencyKeyOf } from '../lib/project-context';
import { projectPath } from '../lib/project-route';
import type { ActionState } from '../lib/types';

/**
 * p7/projedit: the representative's project master actions. The API is the
 * authority for admin-only access and project state; these checks only avoid a
 * round trip and keep the form in the screen's words.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function refreshProject(code: string) {
  revalidatePath('/', 'layout');
  revalidatePath(projectPath(code));
  revalidatePath('/dashboard');
}

function field(formData: FormData, key: string): string {
  const value = formData.get(key);
  return typeof value === 'string' ? value.trim() : '';
}

export async function renameProjectAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await loadSessionUser();
  if (!user) return { ok: false, message: 'ログインが切れました。ログインしてからもう一度操作してください。', code: 'SESSION_EXPIRED' };
  if (user.role !== 'admin') return { ok: false, message: 'この操作は代表者だけが行えます。', code: user.role === 'viewer' || user.role === 'auditor' ? 'READ_ONLY_ROLE' : 'CEO_ONLY', settled: true };
  const projectId = field(formData, 'projectId');
  const code = field(formData, 'code');
  const name = field(formData, 'name');
  if (!UUID.test(projectId) || !code) return { ok: false, message: '案件を読み取れませんでした。画面を再読み込みしてください。', settled: true };
  if (name.length === 0) return { ok: false, message: '案件名を入力してください。', settled: true };
  if ([...name].length > PROJECT_NAME_MAX) return { ok: false, message: `案件名は前後の空白を除いて${PROJECT_NAME_MAX}文字以内で入力してください。`, settled: true };

  const result = await callApi<{ id?: unknown; code?: unknown; name?: unknown; status?: unknown; changed?: unknown }>(
    `/api/projects/${encodeURIComponent(projectId)}`,
    { method: 'PATCH', body: { name }, idempotencyKey: idempotencyKeyOf(formData), expectedProjectId: projectId }
  );
  if (!result.ok) {
    const state = refusalState(result);
    return { ...state, message: result.error ?? state.message, messageKo: result.errorKo ?? state.messageKo };
  }
  const projectName = typeof result.data?.name === 'string' ? result.data.name : name;
  refreshProject(code);
  return {
    ok: true,
    message: `案件名を「${projectName}」に保存しました。前の名前は履歴に残ります。`,
    messageKo: `안건 이름을 “${projectName}”(으)로 저장했습니다. 이전 이름은 이력에 남습니다.`,
    changedId: projectId
  };
}

export async function updateProjectActivationAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await loadSessionUser();
  if (!user) return { ok: false, message: 'ログインが切れました。ログインしてからもう一度操作してください。', code: 'SESSION_EXPIRED' };
  if (user.role !== 'admin') return { ok: false, message: 'この操作は代表者だけが行えます。', code: user.role === 'viewer' || user.role === 'auditor' ? 'READ_ONLY_ROLE' : 'CEO_ONLY', settled: true };
  const projectId = field(formData, 'projectId');
  const code = field(formData, 'code');
  const activation = field(formData, 'activation');
  if (!UUID.test(projectId) || !code) return { ok: false, message: '案件を読み取れませんでした。画面を再読み込みしてください。', settled: true };
  if (activation !== 'stop' && activation !== 'restart') return { ok: false, message: '使用停止か再開かを読み取れませんでした。画面を再読み込みしてください。', settled: true };
  const isActive = activation === 'restart';

  const result = await callApi<{ id?: unknown; code?: unknown; status?: unknown; changed?: unknown }>(
    `/api/projects/${encodeURIComponent(projectId)}/activation`,
    { method: 'PATCH', body: { isActive }, idempotencyKey: idempotencyKeyOf(formData), expectedProjectId: projectId }
  );
  if (!result.ok) {
    const state = refusalState(result);
    return { ...state, message: result.error ?? state.message, messageKo: result.errorKo ?? state.messageKo };
  }
  refreshProject(code);
  if (!isActive) redirect('/dashboard?archived=1');
  return {
    ok: true,
    message: 'この案件の使用を再開しました。一覧と選択画面に戻ります。',
    messageKo: '이 안건의 사용을 다시 시작했습니다. 목록과 선택 화면에 돌아옵니다.',
    changedId: projectId
  };
}
