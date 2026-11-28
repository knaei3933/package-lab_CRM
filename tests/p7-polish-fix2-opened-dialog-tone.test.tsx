import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 2, review L-B: fix 1 (N-3) gave a red ActionForm's confirm dialog the
 * form's tone, but its test read only the closed dialog (server markup, which draws
 * `dialogDefaults`). Once a submit opens the dialog, the shell draws what the confirm
 * resolver returned (`held`, form-feedback.tsx), so a resolver built from the original
 * options brought the blue confirm button back with every test green (review mutant B1).
 *
 * Why this form: the suite has no DOM (no jsdom, and no new tool may be added), so a
 * real submit cannot open the dialog here. The shell's own component is kept and only
 * wrapped, so each form's props are recorded; the test then calls the resolver exactly
 * as the shell does on a valid submit (form, submitter) and asserts the tone of the
 * dialog it opens — on a bare ActionForm and on the four real red buttons N-3 fixed.
 */
const seen = vi.hoisted(() => ({ forms: [] as Array<Record<string, unknown>> }));
vi.mock('../apps/web/src/components/form-feedback.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apps/web/src/components/form-feedback.js')>();
  return {
    ...actual,
    FeedbackForm: (props: Parameters<typeof actual.FeedbackForm>[0]) => {
      seen.forms.push(props as unknown as Record<string, unknown>);
      return actual.FeedbackForm(props);
    }
  };
});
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
const { ApprovalCard } = await import('../apps/web/src/components/ApprovalCard.js');
const { cardFromServer } = await import('../apps/web/src/lib/approval-card.js');

type Opened = { options: { tone?: string; title: string }; confirmLabel: string } | null;
type Resolver = (form: HTMLFormElement, submitter: HTMLElement | null) => Opened;

const render = (node: ReactNode) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: 'project-a', showKorean: false }}>{node}</RenderedContextProvider>
);
const action = async () => ({ ok: true, message: '' });
/** An empty form: the dialog rows of summaryFields (差し戻す lists 「差し戻しの理由」) read as （未入力）. */
const form = { elements: Object.assign([], { namedItem: () => null }) } as unknown as HTMLFormElement;

/** What the dialog shows once a submit opened it: the shell's call of the resolver (onSubmit). */
function opened(): Array<{ intent: unknown; closedTone: unknown; openedTone: unknown; confirmLabel: unknown }> {
  return seen.forms
    .filter((props) => typeof props.confirm === 'function')
    .map((props) => {
      const dialog = (props.confirm as Resolver)(form, null);
      return {
        intent: props.intentLabel,
        closedTone: (props.dialogDefaults as { options: { tone?: string } } | undefined)?.options.tone,
        openedTone: dialog?.options.tone,
        confirmLabel: dialog?.confirmLabel
      };
    });
}

beforeEach(() => {
  seen.forms.length = 0;
  // the resolver reads summaryFields with instanceof checks; the empty form matches none of them
  for (const name of ['Element', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'RadioNodeList']) vi.stubGlobal(name, class {});
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('L-B: the confirm dialog a submit opens keeps the colour of the button that opened it', () => {
  it('a red form whose confirm options give no tone: the opened dialog is red, like the closed one', () => {
    render(<ActionForm action={action} submitLabel="使用停止にする" tone="danger" confirm={{ title: '止めますか？', body: '止めます。' }} />);
    expect(opened()).toEqual([{ intent: '使用停止にする', closedTone: 'danger', openedTone: 'danger', confirmLabel: '使用停止にする' }]);
  });

  it('a primary and a quiet form open a dialog without a tone (blue), and a written tone wins both ways', () => {
    render(<ActionForm action={action} submitLabel="記録する" confirm={{ title: 't', body: 'b' }} />);
    render(<ActionForm action={action} submitLabel="記録する" quiet confirm={{ title: 't', body: 'b' }} />);
    render(<ActionForm action={action} submitLabel="進める" confirm={{ title: 't', body: 'b', tone: 'danger' }} />);
    render(<ActionForm action={action} submitLabel="進める" tone="danger" confirm={{ title: 't', body: 'b', tone: 'primary' }} />);
    expect(opened().map((dialog) => dialog.openedTone)).toEqual([undefined, undefined, 'danger', 'primary']);
  });

  it('the four red buttons N-3 fixed open a red dialog: 使用停止にする・連絡先を消す (/partners), 外す, 差し戻す', () => {
    const account = {
      id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c55', name: '合成顧客', role: 'end_customer', externalCode: 'C-1', contactEmail: 'a@example.com',
      postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678', isActive: true, projectCodes: [], openProjectCount: 0,
      updatedAt: '2026-11-25T00:00:00Z'
    };
    render(<PartnerContactsScreen read={{ kind: 'ok', accounts: [account] } as never} showKorean={false} />);
    render(
      <ProjectAssignmentsPanel
        view={{ assignments: [{ userId: 'u-1', displayName: '合成担当', role: 'staff', isActive: true, assignedAt: null }], assignableRoles: ['staff'], error: null } as never}
        directory={{ candidates: [], truncated: false, error: null }}
      />
    );
    const dialogs = opened();
    for (const label of ['使用停止にする', '連絡先を消す', '外す']) {
      const dialog = dialogs.find((entry) => entry.intent === label);
      expect(dialog, label).toMatchObject({ closedTone: 'danger', openedTone: 'danger' });
    }
  });

  it('差し戻す on the representative approval card opens a red dialog', () => {
    const view = cardFromServer('mpo-1', {
      makerPurchaseOrder: { id: 'mpo-1', status: 'DRAFT', approvalSnapshotSha256: 'ab12'.repeat(16) },
      order: { code: 'FSO-1', paymentTerms: 'prepaid', requestedDeliveryDate: '2026-12-20', updatedAt: '2026-11-21T10:00:00.000Z' },
      snapshot: { items: [], artworkFiles: [], amounts: null, recipient: { address: 'a@b.example', isEmail: true } },
      sevenPurchaseOrder: { id: 'po-1', poNumber: 'SC-1', orderFacts: null },
      canApprove: true,
      canReturn: true
    });
    expect(view).not.toBeNull();
    render(<ApprovalCard card={view!} korean={false} />);
    const back = opened().find((dialog) => dialog.intent === '差し戻す');
    expect(back).toEqual({ intent: '差し戻す', closedTone: 'danger', openedTone: 'danger', confirmLabel: '差し戻す' });
  });
});
