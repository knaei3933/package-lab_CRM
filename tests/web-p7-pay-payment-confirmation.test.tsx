import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ERROR_DICTIONARY } from '../apps/web/src/lib/error-dictionary-data.js';

const session = vi.hoisted(() => ({ user: null as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/p/PRJ-1/o/FSO-1',
  useRouter: () => ({ refresh: () => undefined })
}));

const actions = await import('../apps/web/src/app/order-terms-actions.js');
const { PaymentConfirmationSection } = await import('../apps/web/src/components/OrderTermsSection.js');
const { orderRecordText } = await import('../apps/web/src/lib/order-records.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { IDEMPOTENCY_FIELD, RENDERED_PROJECT_FIELD } = await import('../apps/web/src/lib/project-context.js');

const KEY = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02';
const ORDER = {
  id: 'order-1', code: 'FSO-1', status: 'DRAFT', sevenPurchaseOrderId: null,
  lineCount: 0, lines: [], detailsHidden: false, statusHidden: false,
  lastNormalStatus: null, createdAt: '', updatedAt: ''
};

function form(entries: Record<string, string> = {}): FormData {
  const data = new FormData();
  data.set(RENDERED_PROJECT_FIELD, 'project-a');
  data.set(IDEMPOTENCY_FIELD, KEY);
  data.set('orderId', ORDER.id);
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}

const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, errorKo: null, code: null });
const refused = (status: number, code: string) => ({
  ok: false, status, data: { code }, error: ERROR_DICTIONARY[code]?.ja ?? code,
  errorKo: ERROR_DICTIONARY[code]?.ko ?? null, code
});

beforeEach(() => {
  session.user = { id: 'u-admin', role: 'admin' };
  callApi.mockReset();
  revalidatePath.mockReset();
});

describe('payment confirmation markup', () => {
  function component(role: string, confirmedAt: string | null = null, read = true) {
    session.user = { id: `u-${role}`, role };
    return renderToStaticMarkup(
      <RenderedContextProvider value={{ projectId: 'project-a', showKorean: true }}>
        <PaymentConfirmationSection
          order={ORDER as never}
          role={role}
          cancelled={ORDER.status === 'CANCELLED'}
          paymentConfirmation={{ confirmedAt, read }}
        />
      </RenderedContextProvider>
    );
  }

  it('admin sees the state and one recording action; the copy says it changes no approval or order state', () => {
    const html = component('admin');
    expect(html).toContain('入金確認の記録');
    expect(html).toContain('입금 확인 기록');
    expect(html).toContain('まだ確認されていません。');
    expect(html).toContain('入金を確認したと記録する');
    expect(html).toContain('입금 확인 기록');
    expect(html).toContain('承認や発注の状態を変えません');
    expect(html).not.toContain('入金確認を取り消す');
    expect(html).toContain('name="orderId"');
  });

  it('a recorded state shows the timestamp and only the revoking action', () => {
    const html = component('admin', '2026-11-25T03:00:00.000Z');
    expect(html).toContain('2026-11-25');
    expect(html).toContain('入金確認を取り消す');
    expect(html).toContain('取り消し自体も履歴に残ります');
    expect(html).not.toContain('入金を確認したと記録する');
  });

  it('staff sees the current value but no write operation; auditor is not treated as admin', () => {
    for (const role of ['staff', 'viewer', 'auditor']) {
      const html = component(role);
      expect(html).toContain('入金確認の記録は代表者が行います。');
      expect(html).toContain('입금 확인 기록은 대표자가 합니다.');
      expect(html).not.toContain('type="submit"');
    }
    expect(component('auditor', '2026-11-25T03:00:00.000Z')).not.toContain('type="submit"');
  });

  it('a failed read is explicit and never becomes a false 未確認 assertion', () => {
    const html = component('admin', null, false);
    expect(html).toContain('入金確認の状態を読み込めませんでした');
    expect(html).not.toContain('まだ確認されていません');
    expect(html).not.toContain('type="submit"');
  });

  it('the new mobile rule keeps the action full-width and at least 44px tall', () => {
    const css = readFileSync(new URL('../apps/web/src/app/p7-pay.css', import.meta.url), 'utf8');
    expect(css).toContain('.p7-payment-confirmation .form-actions > button');
    expect(css).toContain('width: 100%;');
    expect(css).toContain('min-height: 44px;');
  });
});

describe('payment confirmation actions', () => {
  it('audit records name the confirmation and revocation, not a generic 記録', () => {
    expect(orderRecordText({
      action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMED',
      entityType: 'film_supply_order',
      afterState: { paymentConfirmedAt: '2026-11-25T03:00:00.000Z' }
    }, (key) => key)).toBe('入金確認を記録');
    expect(orderRecordText({
      action: 'FILM_SUPPLY_ORDER_PAYMENT_CONFIRMATION_REVOKED',
      entityType: 'film_supply_order',
      afterState: { paymentConfirmedAt: null }
    }, (key) => key)).toBe('入金確認を取り消し');
  });

  it('confirm sends POST with the rendered project and submit key, and reports a changed or unchanged result', async () => {
    callApi.mockResolvedValue(ok({ orderId: ORDER.id, changed: true }));
    const changed = await actions.confirmFilmPaymentAction(null, form());
    expect(changed).toMatchObject({ ok: true, message: '入金確認を記録しました。', changedId: ORDER.id });
    expect(callApi).toHaveBeenCalledWith('/api/film-supply-orders/order-1/payment-confirmation', {
      method: 'POST',
      body: {},
      idempotencyKey: KEY,
      expectedProjectId: 'project-a'
    });

    callApi.mockResolvedValue(ok({ orderId: ORDER.id, changed: false }));
    const unchanged = await actions.confirmFilmPaymentAction(null, form());
    expect(unchanged).toMatchObject({ ok: true, message: '変更がありません。' });
    expect(revalidatePath).toHaveBeenCalledTimes(2);
  });

  it('revoke sends DELETE and the local admin check prevents a non-admin request before the API call', async () => {
    callApi.mockResolvedValue(ok({ orderId: ORDER.id, changed: true }));
    const revoked = await actions.revokeFilmPaymentAction(null, form());
    expect(revoked).toMatchObject({ ok: true, message: '入金確認の記録を取り消しました。' });
    expect(callApi).toHaveBeenCalledWith('/api/film-supply-orders/order-1/payment-confirmation', {
      method: 'DELETE',
      idempotencyKey: KEY,
      expectedProjectId: 'project-a'
    });

    session.user = { id: 'u-staff', role: 'staff' };
    callApi.mockClear();
    const blocked = await actions.confirmFilmPaymentAction(null, form());
    expect(blocked).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(callApi).not.toHaveBeenCalled();
  });

  it('API refusals use the new bilingual dictionary entries', async () => {
    for (const code of ['PAYMENT_CONFIRMATION_ORDER_CANCELLED', 'PAYMENT_CONFIRMATION_NOT_RECORDED']) {
      callApi.mockResolvedValue(refused(422, code));
      const result = code === 'PAYMENT_CONFIRMATION_ORDER_CANCELLED'
        ? await actions.confirmFilmPaymentAction(null, form())
        : await actions.revokeFilmPaymentAction(null, form());
      expect(result.ok).toBe(false);
      expect(result.code).toBe(code);
      expect(result.message).toBe(ERROR_DICTIONARY[code]!.ja);
      expect(result.messageKo).toBe(ERROR_DICTIONARY[code]!.ko);
    }
  });
});
