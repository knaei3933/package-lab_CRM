import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 1, review N-3: a red (tone="danger") ActionForm opened a confirm
 * dialog whose own confirm button was blue — the form's tone never reached
 * ConfirmDialog unless the confirm options repeated it. The dialog now takes
 * the form's tone by default; a tone written in the confirm options still wins.
 */
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/partners',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  callApi: async () => ({ ok: false, status: 500 }),
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  loadSession: async () => ({ kind: 'anonymous' })
}));

const { ActionForm } = await import('../apps/web/src/components/ActionForm.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { PartnerContactsScreen } = await import('../apps/web/src/components/PartnerContacts.js');
const { ProjectAssignmentsPanel } = await import('../apps/web/src/components/ProjectAssignmentsPanel.js');

const render = (node: ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: 'project-a', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const action = async () => ({ ok: true, message: '' });

/** The dialog's class and the class of its confirm (non-キャンセル) button, per dialog in the markup. */
function dialogs(html: string) {
  return [...html.matchAll(/<dialog class="([^"]+)"[\s\S]*?<\/dialog>/g)].map((match) => {
    const buttons = [...match[0].matchAll(/<button type="button" class="([^"]+)"[^>]*>([\s\S]*?)<\/button>/g)];
    const confirm = buttons.find((button) => !button[2]!.startsWith('キャンセル'));
    return { dialogClass: match[1], confirmClass: confirm?.[1], confirmText: confirm?.[2]?.replace(/<[^>]+>/g, '') };
  });
}

describe('N-3: the confirm button takes the colour of the button that opened it', () => {
  it('a red form whose confirm options give no tone: red dialog, red confirm button', () => {
    const html = render(
      <ActionForm action={action} submitLabel="使用停止にする" tone="danger" confirm={{ title: '止めますか？', body: '止めます。' }}>
        <input type="hidden" readOnly name="x" value="1" />
      </ActionForm>
    );
    expect(dialogs(html)).toEqual([{ dialogClass: 'confirm-dialog confirm-dialog--danger', confirmClass: 'ui-button--danger', confirmText: '使用停止にする' }]);
  });

  it('a primary form and a quiet form stay blue', () => {
    for (const extra of [{}, { quiet: true }]) {
      const html = render(<ActionForm action={action} submitLabel="記録する" {...extra} confirm={{ title: '記録しますか？', body: '記録します。' }} />);
      expect(dialogs(html)).toEqual([{ dialogClass: 'confirm-dialog', confirmClass: 'ui-button', confirmText: '記録する' }]);
    }
  });

  it('a tone written in the confirm options still wins (both directions)', () => {
    const redOnBlue = render(<ActionForm action={action} submitLabel="進める" confirm={{ title: 't', body: 'b', tone: 'danger' }} />);
    expect(dialogs(redOnBlue)[0]).toMatchObject({ dialogClass: 'confirm-dialog confirm-dialog--danger', confirmClass: 'ui-button--danger' });
    const blueOnRed = render(<ActionForm action={action} submitLabel="進める" tone="danger" confirm={{ title: 't', body: 'b', tone: 'primary' }} />);
    expect(dialogs(blueOnRed)[0]).toMatchObject({ dialogClass: 'confirm-dialog', confirmClass: 'ui-button' });
  });

  it('the customer stop on /partners (review N-3) and 連絡先を消す: red confirm buttons, in ja and in Korean mode', () => {
    const account = {
      id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c55', name: '合成顧客', role: 'end_customer', externalCode: 'C-1', contactEmail: 'a@example.com',
      postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678', isActive: true, projectCodes: [], openProjectCount: 0,
      updatedAt: '2026-11-25T00:00:00Z'
    };
    for (const showKorean of [false, true]) {
      const found = dialogs(render(<PartnerContactsScreen read={{ kind: 'ok', accounts: [account] } as never} showKorean={showKorean} />, showKorean));
      const stop = found.find((dialog) => dialog.confirmText?.startsWith('使用停止にする'));
      const clear = found.find((dialog) => dialog.confirmText?.startsWith('連絡先を消す'));
      expect(stop, `stop showKorean=${showKorean}`).toMatchObject({ dialogClass: 'confirm-dialog confirm-dialog--danger', confirmClass: 'ui-button--danger' });
      expect(clear, `clear showKorean=${showKorean}`).toMatchObject({ dialogClass: 'confirm-dialog confirm-dialog--danger', confirmClass: 'ui-button--danger' });
      if (showKorean) expect(stop!.confirmText).toBe('使用停止にする사용을 정지합니다');
    }
  });

  it('外す on the project assignments panel: a red confirm button', () => {
    const html = render(
      <ProjectAssignmentsPanel
        view={{ assignments: [{ userId: 'u-1', displayName: '合成担当', role: 'staff', isActive: true, assignedAt: null }], assignableRoles: ['staff'], error: null } as never}
        directory={{ candidates: [], truncated: false, error: null }}
      />
    );
    const remove = dialogs(html).find((dialog) => dialog.confirmText === '外す');
    expect(remove).toMatchObject({ dialogClass: 'confirm-dialog confirm-dialog--danger', confirmClass: 'ui-button--danger' });
  });
});
