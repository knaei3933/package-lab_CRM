'use server';

import { redirect } from 'next/navigation';
import { revalidatePath } from 'next/cache';
import { callApi, loadSessionUser } from '../../../lib/api';
import { refusalState } from '../../../lib/action-result';
import { loadProjectAccountChoices } from '../../../lib/project-create';
import {
  PROJECT_CODE_DUPLICATE_MESSAGE,
  PROJECT_CREATE_ONLY_NOTICE,
  checkProjectInput,
  createdProjectCodeOf,
  staleProjectAccountSlot
} from '../../../lib/project-create';
import { idempotencyKeyOf } from '../../../lib/project-context';
import { projectPath } from '../../../lib/project-route';
import type { ActionState } from '../../../lib/types';

/**
 * p7/proj: the representative registers a project (POST /api/projects). The write belongs to
 * no project yet (no rendered project, no X-Kanei-Expected-Project — like /makers and /partners).
 * The API is the gate (viewer / auditor 403 READ_ONLY_ROLE, accounts checked, a taken code 409
 * DUPLICATE); the web adds only two refusals of its own: a role other than the representative
 * (staff may POST in the API, but cannot read the account lists this form is drawn from — the
 * screen is the representative's), and a code that cannot stand in the project's address.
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
    // p7/b0 integration: account lifecycle can make a rendered choice stale. Re-read the lists and
    // refresh this route before explaining which slot must be chosen again.
    if (result.code === 'PROJECT_ACCOUNT_INVALID') {
      const refreshed = await loadProjectAccountChoices();
      revalidatePath('/projects/new');
      const staleSlot = refreshed.kind === 'ok' ? staleProjectAccountSlot(checked.input, refreshed.choices) : null;
      if (staleSlot) {
        return {
          ...refused,
          message: `選んだ${staleSlot}は、いま使えません。${staleSlot}の一覧を読み直しました。一覧から選び直してください。`,
          messageKo: `고른 ${staleSlot === '顧客' ? '고객' : staleSlot === 'セブン化学' ? '세븐화학' : '메이커'}은(는) 지금 사용할 수 없습니다. 목록을 다시 읽었으니 목록에서 다시 고르세요.`,
          link: { href: '/projects/new', label: '一覧を読み直して選び直す' }
        };
      }
    }
    return refused;
  }
  const code = createdProjectCodeOf(result.data);
  revalidatePath('/', 'layout');
  if (!code) return { ok: true, message: '案件を登録しました。ダッシュボードから開いてください。' };
  redirect(`${projectPath(code)}?created=1`);
}
