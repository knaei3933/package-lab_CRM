'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { callApi, loadSessionUser } from '../../../lib/api';
import { refusalState } from '../../../lib/action-result';
import { PROJECT_CODE_DUPLICATE_MESSAGE, PROJECT_CREATE_ONLY_NOTICE, checkProjectInput, createdProjectCodeOf, createdProjectIdOf } from '../../../lib/project-create';
import { idempotencyKeyOf } from '../../../lib/project-context';
import { projectPath } from '../../../lib/project-route';
import type { ActionState } from '../../../lib/types';

/**
 * p7/proj: the representative registers a project (POST /api/projects). The write belongs to
 * no project yet (no rendered project, no X-Kanei-Expected-Project — like /makers and /partners).
 * The API is the gate (viewer / auditor 403 READ_ONLY_ROLE, staff 403 CEO_ONLY, accounts checked,
 * a taken code 409 DUPLICATE); the web adds only two refusals of its own: a role other than the
 * representative, and a code that cannot stand in the project's address.
 * On success the operator is taken to the new project (/p/{code}?created=1), where the
 * assignment panel (担当の割り当て) is.
 */
export async function createProjectAction(_prev: ActionState | null, formData: FormData): Promise<ActionState> {
  const user = await loadSessionUser();
  if (!user) return { ok: false, message: 'ログインが切れました。ログインしてからもう一度操作してください。', code: 'SESSION_EXPIRED' };
  if (user.role !== 'admin') return { ok: false, message: PROJECT_CREATE_ONLY_NOTICE, code: 'CEO_ONLY' };

  const checked = checkProjectInput(formData);
  if (!checked.ok) return { ok: false, message: checked.message, code: checked.code };

  const result = await callApi('/api/projects', {
    method: 'POST',
    body: { ...checked.input, route: 'F1' },
    idempotencyKey: idempotencyKeyOf(formData)
  });
  if (!result.ok) {
    const refused = refusalState(result);
    // A taken code in this screen's words (the dictionary's DUPLICATE speaks of 「番号」).
    if (result.code === 'DUPLICATE') {
      const existing = (result.data as { existing?: { projectCode?: unknown } } | null)?.existing;
      const existingCode = typeof existing?.projectCode === 'string' ? createdProjectCodeOf({ code: existing.projectCode }) : null;
      return {
        ...refused,
        message: PROJECT_CODE_DUPLICATE_MESSAGE,
        messageKo: null,
        link: existingCode ? { href: projectPath(existingCode), label: '登録済みの案件を開く' } : null
      };
    }
    return refused;
  }
  const projectId = createdProjectIdOf(result.data);
  const code = createdProjectCodeOf(result.data);
  revalidatePath('/', 'layout');
  if (!projectId || !code) return { ok: true, message: '案件を登録しました。ダッシュボードから開いてください。' };
  const audit = await callApi<{ events?: unknown }>(`/api/projects/${encodeURIComponent(projectId)}/audit-history?action=PROJECT_CREATED&entityId=${encodeURIComponent(projectId)}&order=desc&limit=1`);
  const event = Array.isArray(audit.data?.events)
    ? audit.data.events.find((item) => (item as { action?: unknown }).action === 'PROJECT_CREATED')
    : null;
  const createdEvent = typeof (event as { id?: unknown } | null)?.id === 'string' ? (event as { id: string }).id : null;
  redirect(`${projectPath(code)}?created=1${createdEvent ? `&createdEvent=${encodeURIComponent(createdEvent)}` : ''}`);
}
