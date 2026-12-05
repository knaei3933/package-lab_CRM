import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p8/lows-ui (base p8/fix1 d31cc1b): the small screen fixes of REMAINING.md §4-2 / §4-3 that need no owner decision.
 * One describe per item. Real components are rendered (renderToStaticMarkup); the API is mocked and still decides.
 * P-7: a Japanese-only screen (showKorean false) carries no Hangul.
 */
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  loadSession: async () => ({ kind: 'anonymous' }),
  callApi: async () => ({ ok: true, status: 200, data: {}, error: null, errorKo: null, code: null, failure: null })
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => ({ get: () => null })
}));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/p/PRJ-1/o/FSO-1',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const receipt = await import('../apps/web/src/components/DeliveryReceiptStep.js');
const { DeliveryReceiptStep } = receipt;

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const render = (node: ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: 'project-a', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');

// =============================================================================================
// F5: after 「問題なしで完了」 the receipt form no longer reads as a step that is still required
// =============================================================================================
const delivery = (confirmed: boolean, id = 'del-1') => ({
  id, kind: 'film', orderId: 'ord-1', lineId: 'line-1', unit: 'meters', deliveredQuantity: '500', deliveredAt: '2026-11-22T01:00:00Z',
  recordedAt: '2026-11-22T01:00:00Z', confirmed, confirmationHidden: false, detailsHidden: false
});
const ownReceipt = {
  id: 'doc-r', documentType: 'acceptance_evidence', issuerEntity: 'customer_generated', filename: 'jyuryo.pdf', verificationStatus: 'unverified',
  verificationNote: null, sevenPurchaseOrderId: 'po-1', filmSupplyOrderId: 'ord-1', designKey: null, makerPurchaseOrderId: null, detailsHidden: false,
  typeHidden: false, verificationHidden: false, createdAt: '2026-11-23T01:00:00Z', updatedAt: '2026-11-23T01:00:00Z', uploadedByUserId: 'u-staff',
  versions: [{ id: 'ver-r', versionNumber: 1, filename: 'jyuryo.pdf', sha256: 'a'.repeat(64), byteSize: 10, createdAt: '2026-11-23T01:00:00Z', detailsHidden: false }]
};
const step = ({ completed, role = 'admin', userId = 'u-admin', deliveries = [delivery(false)], documents = [] as unknown[], notice = null as unknown, showKorean = false }: {
  completed: boolean; role?: string; userId?: string; deliveries?: unknown[]; documents?: unknown[]; notice?: unknown; showKorean?: boolean;
}) => render(
  <DeliveryReceiptStep
    order={{ id: 'ord-1', code: 'FSO-1', sevenPurchaseOrderId: 'po-1' } as never}
    projectCode="PRJ-1" role={role} documents={documents as never} completed={completed}
    context={{
      deliveries: deliveries as never, userId, filmOnly: true, readiness: null, readinessLabel: (key: string) => key,
      closure: completed ? { pending: null, recorded: { basis: 'evidence_free_acknowledgment', at: '2026-11-24T01:00:00Z', by: '代表' } } as never : null,
      notice: notice as never
    }}
  />,
  showKorean
);
const OPTIONAL_DETAILS = '<details class="p8-receipt-optional" data-completed-receipt="form"';

describe('F5: a completed order with an unconfirmed delivery says the receipt confirmation is optional', () => {
  it('admin, completed: 「必要な操作はありません」, the form folded under 「（任意）」 (closed), the row 「未確認」 not 「確認待ち」', () => {
    const html = step({ completed: true });
    expect(html).toContain(receipt.COMPLETED_RECEIPT_OPTIONAL_TEXT.ja);
    expect(html).toContain(`${OPTIONAL_DETAILS}>`); // closed: no `open` attribute
    expect(html).toContain(`<summary>${receipt.COMPLETED_RECEIPT_SUMMARY.ja}</summary>`);
    expect(html).toContain(receipt.COMPLETED_UNCONFIRMED_ROW_TEXT);
    expect(html).not.toContain('確認待ち');
    // the form is still there (the confirmation feeds the commission readiness), but inside the folded block
    expect(html).toContain('name="receiptIssuer"');
    expect(html.indexOf(OPTIONAL_DETAILS)).toBeLessThan(html.indexOf('name="receiptIssuer"'));
    expect(html.indexOf('name="receiptIssuer"')).toBeLessThan(html.indexOf('</details>'));
    expect(html).not.toMatch(HANGUL);
  });

  it('the Korean gloss follows the display (showKorean) only', () => {
    const html = step({ completed: true, showKorean: true });
    expect(html).toContain(receipt.COMPLETED_RECEIPT_OPTIONAL_TEXT.ko);
    expect(html).toContain(receipt.COMPLETED_RECEIPT_SUMMARY.ko);
  });

  it('a stopped confirmation (notice) opens the folded block, so the waiting alternative form is reachable', () => {
    const html = step({ completed: true, notice: { reason: 'maker_po_bound', at: '2026-11-24T02:00:00Z' } });
    expect(html).toContain(`${OPTIONAL_DETAILS} open="">`);
  });

  it('before completion (納品済み) nothing changes: the row waits and the form is not folded', () => {
    const html = step({ completed: false });
    expect(html).toContain(receipt.FILM_DELIVERY_CONFIRMATION_LABELS.PENDING_CONFIRMATION.ja);
    expect(html).not.toContain('p8-receipt-optional');
    expect(html).not.toContain(receipt.COMPLETED_RECEIPT_OPTIONAL_TEXT.ja);
    expect(html).toContain('name="receiptIssuer"');
  });

  it('completed and every delivery confirmed: no optional block, 「確認済み」', () => {
    const html = step({ completed: true, deliveries: [delivery(true)] });
    expect(html).not.toContain('p8-receipt-optional');
    expect(html).toContain('この発注の納品: フィルムの納品確認済み');
  });

  it('staff whose own receipt waits for the representative still read that wait (not 「任意」)', () => {
    const html = step({ completed: true, role: 'staff', userId: 'u-staff', documents: [ownReceipt] });
    expect(html).toContain('代表の確認待ち');
    expect(html).not.toContain('p8-receipt-optional');
  });

  it('a role that cannot confirm (auditor) keeps 「閲覧のみ」 and gets no form', () => {
    const html = step({ completed: true, role: 'auditor', userId: 'u-aud' });
    expect(html).toContain(receipt.READ_ONLY_CONFIRMATION_TEXT);
    expect(html).not.toContain('p8-receipt-optional');
    expect(html).not.toContain('name="receiptIssuer"');
  });
});
