import { readFileSync } from 'node:fs';
import { prerenderToNodeStream } from 'react-dom/static';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/decide (owner decisions 2026-11-29) on the screen side, API mocked:
 *
 * 1. The rename action refuses a non-representative before the API, and the
 *    lifecycle panel (the only rename form) is drawn for the representative only.
 * 2. Every quantity form reads the shared rule (@kanei/core decimal-input):
 *    12.3456 / 0.0004 / 1e-7 / 0 are refused before the send with the sentence
 *    the field itself shows; 12.345 and 12.3450 go through as 12.345.
 * 3. The change request's 影響金額 is 0 or more (like 影響数量 and 実費).
 */
const state = vi.hoisted(() => ({ role: null as string | null }));
const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => 'project-a',
  loadSessionUser: async () => (state.role ? { id: 'user-1', role: state.role } : null),
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('next/navigation', () => ({
  redirect: (to: string) => { throw new Error(`NEXT_REDIRECT ${to}`); },
  usePathname: () => '/p/PRJ-1',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const actions = await import('../apps/web/src/app/actions.js');
const stepActions = await import('../apps/web/src/app/step-actions.js');
const { renameProjectAction } = await import('../apps/web/src/app/project-actions.js');
const { canSeeProjectLifecycle } = await import('../apps/web/src/components/ProjectLifecycle.js');
const { RENDERED_PROJECT_FIELD, IDEMPOTENCY_FIELD } = await import('../apps/web/src/lib/project-context.js');
const { orderQuantityChange, QUANTITY_INVALID_MESSAGE } = await import('../apps/web/src/lib/order-terms.js');
const { quantityFieldIssue, readQuantityText } = await import('../apps/web/src/lib/form-validation.js');
const { DELIVERED_QUANTITY_MESSAGE, lineDeliveredQuantityMessage, lineQuantityMessage } = await import('../apps/web/src/lib/quantity-messages.js');
const { fieldForActionMessage } = await import('../apps/web/src/lib/form-messages.js');
const { checkChangeNumberInput, normalizeQuantityInput } = await import('../apps/web/src/components/form-feedback.js');
const { CHANGE_NUMBER_RULES, changeNumberIssue } = await import('../apps/web/src/lib/change-request-numbers.js');
const { TextField } = await import('../apps/web/src/components/fields.js');
const { LineInputs, lineQuantityBlur } = await import('../apps/web/src/components/OrderCreateForm.js');
const core = await import('@kanei/core/decimal-input');

const ok = () => ({ ok: true, status: 201, error: null, code: null, data: { id: 'x-1', order: { id: 'ord-1' }, lines: [] } });

function form(entries: Record<string, string | string[]>): FormData {
  const data = new FormData();
  data.set(RENDERED_PROJECT_FIELD, 'project-a');
  data.set(IDEMPOTENCY_FIELD, 'p7decide-web-key-1');
  for (const [name, value] of Object.entries(entries)) {
    for (const item of Array.isArray(value) ? value : [value]) data.append(name, item);
  }
  return data;
}
const lines = (quantity: string) => JSON.stringify([{ description: '合成フィルム', orderedQuantity: quantity, unit: 'rolls' }]);
const fillingLines = (quantity: string) => JSON.stringify([{ description: '合成充填', orderedQuantity: quantity, unit: 'pods' }]);
const writes = () => callApi.mock.calls.filter((call) => (call[1] as { method?: string } | undefined)?.method !== undefined && (call[1] as { method: string }).method !== 'GET');

async function html(node: React.ReactNode) {
  const { prelude } = await prerenderToNodeStream(node);
  const chunks: Buffer[] = [];
  for await (const chunk of prelude) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8').replaceAll('<!-- -->', '');
}

beforeEach(() => {
  state.role = null;
  callApi.mockReset();
  callApi.mockResolvedValue(ok());
});
afterEach(() => { vi.unstubAllGlobals(); });

// p7/decide L-1: 100000000000 is 12 integer digits — over numeric(14,3), refused with the same sentence.
const REFUSED_TEXT = ['12.3456', '0.0004', '1e-7', '0.0000001', '0', '0.000', '-0.01', '-1', 'abc', '100000000000', '100,000,000,000'];

describe('shared rule (@kanei/core decimal-input)', () => {
  it.each([
    ['12.345', 3], ['12.3450', 3], ['12.3456', 4], ['0.0004', 4], ['1e-7', 7], ['1.5e-9', 10],
    ['1200e-2', 0], ['1000', 0], ['0.000', 0], ['1e3', 0], ['12.30e1', 0], ['-0.01', 2]
  ])('decimalTextPlaces(%s) = %s', (text, places) => {
    expect(core.decimalTextPlaces(text)).toBe(places);
  });
  it.each(['.5', '1,000', 'abc', '', '1e', '+1'])('decimalTextPlaces(%j) is not a decimal', (text) => {
    expect(core.decimalTextPlaces(text)).toBeNull();
  });
  it.each([[12.345, true], [0.001, true], [12.3456, false], [0.0004, false], [1e-7, false], [0, false], [-1, false], [Number.NaN, false]])(
    'isAcceptedQuantity(%s) = %s', (value, accepted) => { expect(core.isAcceptedQuantity(value)).toBe(accepted); }
  );
  it('the sentences name the 3 places', () => {
    expect(core.QUANTITY_INVALID_MESSAGE_JA).toBe('数量は0より大きい数で、小数は3桁まで入力してください（例 1000 / 12.5）。');
    expect(DELIVERED_QUANTITY_MESSAGE).toBe('納品数量は0より大きい数で、小数は3桁まで入力してください。');
    expect(lineQuantityMessage(2)).toBe('明細2の数量は0より大きい数で、小数は3桁まで入力してください。');
    expect(lineDeliveredQuantityMessage(1)).toBe('明細1の納品数量は0より大きい数で、小数は3桁まで入力してください。');
  });
  it('readQuantityText takes full-width digits and separators the way the actions did', () => {
    expect(readQuantityText('１，２００．５')).toEqual({ ok: true, value: 1200.5, text: '1200.5' });
    expect(readQuantityText('12.3450')).toEqual({ ok: true, value: 12.345, text: '12.345' });
    expect(readQuantityText('12.3456')).toEqual({ ok: false, reason: 'rule' });
  });
});

describe('2. quantity forms: refused before the send, with the field\'s own sentence', () => {
  it.each(REFUSED_TEXT)('createFilmSupplyOrderAction refuses line quantity %j (no API write)', async (quantity) => {
    const result = await actions.createFilmSupplyOrderAction(null, form({ code: 'FSO-1', paymentTerms: 'prepaid', sevenPurchaseOrderId: 'po-1', lines: lines(quantity) }));
    expect(result).toEqual({ ok: false, message: lineQuantityMessage(1) });
    expect(writes()).toEqual([]);
  });

  it.each(REFUSED_TEXT)('createFillingOrderAction refuses line quantity %j (no API write)', async (quantity) => {
    const result = await actions.createFillingOrderAction(null, form({ code: 'FIL-1', lines: fillingLines(quantity) }));
    expect(result).toEqual({ ok: false, message: lineQuantityMessage(1) });
    expect(writes()).toEqual([]);
  });

  it.each([['12.345', 12.345], ['12.3450', 12.345], ['0.001', 0.001]])('createFilmSupplyOrderAction sends %s as %s', async (typed, sent) => {
    await actions.createFilmSupplyOrderAction(null, form({ code: 'FSO-1', paymentTerms: 'prepaid', sevenPurchaseOrderId: 'po-1', lines: lines(typed) }));
    const post = callApi.mock.calls.find((call) => String(call[0]).endsWith('/film-supply-orders'));
    expect((post![1] as { body: { lines: Array<{ orderedQuantity: number }> } }).body.lines[0]!.orderedQuantity).toBe(sent);
  });

  it.each(REFUSED_TEXT)('recordDeliveryAction refuses %j (no API write)', async (quantity) => {
    const result = await actions.recordDeliveryAction(null, form({ kind: 'film', orderId: 'ord-1', lineId: 'l-1', unit: 'rolls', deliveredQuantity: quantity }));
    expect(result).toEqual({ ok: false, message: DELIVERED_QUANTITY_MESSAGE });
    expect(writes()).toEqual([]);
  });

  it('L-1: the column maximum 99999999999.999 goes through the delivery action', async () => {
    await actions.recordDeliveryAction(null, form({ kind: 'film', orderId: 'ord-1', lineId: 'l-1', unit: 'rolls', deliveredQuantity: '99999999999.999' }));
    expect((callApi.mock.calls[0]![1] as { body: Record<string, unknown> }).body).toMatchObject({ deliveredQuantity: 99_999_999_999.999 });
  });

  it('recordDeliveryAction sends 12.3450 as 12.345', async () => {
    await actions.recordDeliveryAction(null, form({ kind: 'film', orderId: 'ord-1', lineId: 'l-1', unit: 'rolls', deliveredQuantity: '12.3450' }));
    expect((callApi.mock.calls[0]![1] as { body: Record<string, unknown> }).body).toMatchObject({ deliveredQuantity: 12.345 });
  });

  it.each(REFUSED_TEXT)('step 12 recordDeliveryStepAction refuses %j on line 2 (no API write)', async (quantity) => {
    const result = await stepActions.recordDeliveryStepAction(null, form({ orderId: 'ord-1', lineId: ['l1', 'l2'], quantity_l1: '5', unit_l1: 'rolls', quantity_l2: quantity, unit_l2: 'rolls' }));
    expect(result).toEqual({ ok: false, message: lineDeliveredQuantityMessage(2) });
    expect(writes()).toEqual([]);
  });

  it.each(REFUSED_TEXT)('new-order wizard startFilmOrderAction refuses line quantity %j (no API write)', async (quantity) => {
    const result = await stepActions.startFilmOrderAction(null, form({
      poNumber: 'PO-100', officialRegisteredAt: '2026-11-01', code: 'FSO-NEW', paymentTerms: 'prepaid', lines: lines(quantity), projectCode: 'PRJ-1'
    }));
    expect(result).toMatchObject({ ok: false, message: lineQuantityMessage(1) });
    expect(writes()).toEqual([]);
  });

  it.each(['12.3456', '0.0004', '1e-7', '0', '-5', '100000000000', '100,000,000,000'])('order terms: %j → the 3-place sentence', (typed) => {
    const data = form({ orderedQuantity: typed, orderedUnit: 'meters' });
    expect(orderQuantityChange(data)).toEqual({ error: QUANTITY_INVALID_MESSAGE });
  });

  it.each([['12.3450', '12.345'], ['1,000', '1000'], ['12.5', '12.5'], ['1e3', '1000'], ['99,999,999,999.999', '99999999999.999']])('order terms: %j is sent as %j', (typed, sent) => {
    expect(orderQuantityChange(form({ orderedQuantity: typed, orderedUnit: 'meters' }))).toEqual({ body: { orderedQuantity: sent, orderedUnit: 'meters' } });
  });

  it('the refusals still mark their field', () => {
    expect(fieldForActionMessage(DELIVERED_QUANTITY_MESSAGE)).toBe('deliveredQuantity');
    expect(fieldForActionMessage(lineQuantityMessage(1))).toBe('lines.0.quantity');
  });
});

describe('2. the browser-side check shows the same sentence before the send', () => {
  function input(value: string, message?: string) {
    const setCustomValidity = vi.fn();
    return { value, dataset: message ? { quantityMessage: message } : {}, setCustomValidity } as unknown as HTMLInputElement & { setCustomValidity: ReturnType<typeof vi.fn> };
  }

  it.each(REFUSED_TEXT)('quantityFieldIssue(%j) is the given sentence', (typed) => {
    expect(quantityFieldIssue(typed, DELIVERED_QUANTITY_MESSAGE)).toBe(DELIVERED_QUANTITY_MESSAGE);
  });

  it.each(['12.345', '12.3450', '0.001', '１２．５', '1,000', ''])('quantityFieldIssue(%j) is empty', (typed) => {
    expect(quantityFieldIssue(typed, DELIVERED_QUANTITY_MESSAGE)).toBe('');
  });

  it('normalizeQuantityInput sets and clears the custom error from data-quantity-message', () => {
    const field = input('１２．３４５６', DELIVERED_QUANTITY_MESSAGE);
    normalizeQuantityInput(field);
    expect(field.value).toBe('12.3456');
    expect(field.setCustomValidity).toHaveBeenLastCalledWith(DELIVERED_QUANTITY_MESSAGE);
    field.value = '12.3450';
    normalizeQuantityInput(field);
    expect(field.setCustomValidity).toHaveBeenLastCalledWith('');
    const plain = input('0.0004');
    normalizeQuantityInput(plain);
    expect(plain.setCustomValidity).not.toHaveBeenCalled();
  });

  it('a quantity TextField and a new-order line carry the action\'s sentence', async () => {
    const field = await html(<TextField name="quantity_l1" label="明細1の納品数量" quantityMessage={lineDeliveredQuantityMessage(1)} />);
    expect(field).toContain(`data-quantity-message="${lineDeliveredQuantityMessage(1)}"`);
    expect(field).toContain('data-quantity-text=""');
    const line = await html(<LineInputs index={1} line={{ description: '', quantity: '', unit: 'rolls' }} unitChoices={[{ value: 'rolls', label: 'ロール' }]} onChange={() => undefined} />);
    expect(line).toContain(`data-quantity-message="${lineQuantityMessage(2)}"`);
  });
});

describe('1. project rename: representative only on the screen side', () => {
  it.each(['staff', 'viewer', 'auditor'])('%s: renameProjectAction is refused before the API', async (role) => {
    state.role = role;
    const result = await renameProjectAction(null, form({ projectId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', code: 'PRJ-1', name: '担当者の名前' }));
    expect(result).toMatchObject({ ok: false, code: role === 'staff' ? 'CEO_ONLY' : 'READ_ONLY_ROLE', message: 'この操作は代表者だけが行えます。' });
    expect(callApi).not.toHaveBeenCalled();
  });

  it('admin: renameProjectAction sends the name', async () => {
    state.role = 'admin';
    callApi.mockResolvedValue({ ok: true, status: 200, error: null, code: null, data: { name: '新しい名前' } });
    const result = await renameProjectAction(null, form({ projectId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b', code: 'PRJ-1', name: '新しい名前' }));
    expect(result).toMatchObject({ ok: true });
    expect(callApi.mock.calls[0]![1]).toMatchObject({ method: 'PATCH', body: { name: '新しい名前' } });
  });

  it.each([['admin', true], ['staff', false], ['viewer', false], ['auditor', false], [null, false]])('the name form (lifecycle panel) is drawn for %s: %s', (role, visible) => {
    expect(canSeeProjectLifecycle(role)).toBe(visible);
  });
});

describe('3. change request 影響金額 is 0 or more', () => {
  const COMPLETE = {
    changeRequest: 'on', changeRequestedOrganization: 'customer', changeReason: '顧客の依頼', changeEvidenceDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
    impactSchedule: 'なし', impactQuantity: '0', impactAmount: '0', actualCost: '0', lotMarking: 'LOT-1'
  };
  const revision = (entries: Record<string, string>) => form({ orderId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d', designKey: 'label', fileDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e', ...COMPLETE, ...entries });
  const posted = () => callApi.mock.calls.filter((call) => String(call[0]).endsWith('/artwork-revisions'));

  it.each(['-0.01', '-1', '－１５，０００', '-0.001'])('impactAmount %j is refused before the send', async (typed) => {
    const result = await actions.registerArtworkRevisionAction(null, revision({ impactAmount: typed }));
    expect(result).toEqual({ ok: false, message: '影響金額は0以上の数で、小数点以下2桁まで入力してください。' });
    expect(posted()).toEqual([]);
    expect(fieldForActionMessage(result.message)).toBe('impactAmount');
  });

  it.each([['0', 0], ['12000', 12000], ['12.34', 12.34]])('impactAmount %j is sent as %s', async (typed, sent) => {
    await actions.registerArtworkRevisionAction(null, revision({ impactAmount: typed }));
    expect((posted()[0]![1] as { body: { changeRequest: Record<string, unknown> } }).body.changeRequest).toMatchObject({ impactAmount: sent });
  });
});

describe('p7/decide L-4: the change-request numbers show the action\'s sentence before the send', () => {
  function input(key: string, value: string) {
    const rule = CHANGE_NUMBER_RULES.find((entry) => entry.key === key)!;
    const setCustomValidity = vi.fn();
    return {
      value,
      dataset: { changeNumber: key, changeNumberMessage: rule.invalid.message, changeNumberTooLargeMessage: rule.tooLarge.message },
      setCustomValidity
    } as unknown as HTMLInputElement & { setCustomValidity: ReturnType<typeof vi.fn> };
  }

  it.each([
    ['impactAmount', '-0.01', 'invalid'], ['impactAmount', '－１５，０００', 'invalid'], ['impactAmount', '10.001', 'invalid'],
    ['impactAmount', '1000000000000', 'tooLarge'], ['impactQuantity', '1.2345', 'invalid'], ['impactQuantity', '1e-7', 'invalid'],
    ['impactQuantity', '100000000000', 'tooLarge'], ['actualCost', '-1', 'invalid'], ['actualCost', 'abc', 'invalid']
  ] as const)('%s %j → the %s sentence of the action, before the send', async (key, typed, which) => {
    const field = input(key, typed);
    checkChangeNumberInput(field);
    const rule = CHANGE_NUMBER_RULES.find((entry) => entry.key === key)!;
    expect(field.setCustomValidity).toHaveBeenLastCalledWith(rule[which].message);
    // The server action answers the same sentence for the same text.
    const result = await actions.registerArtworkRevisionAction(null, form({
      orderId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d', designKey: 'label', fileDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e',
      changeRequest: 'on', changeRequestedOrganization: 'customer', changeReason: '顧客の依頼', changeEvidenceDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
      impactSchedule: 'なし', impactQuantity: '0', impactAmount: '0', actualCost: '0', lotMarking: 'LOT-1', [key]: typed
    }));
    expect(result).toEqual({ ok: false, message: rule[which].message });
  });

  it.each([['impactAmount', '0'], ['impactAmount', '１２，０００'], ['impactQuantity', '12.345'], ['actualCost', '12.34'], ['actualCost', '']])('%s %j → no custom error', (key, typed) => {
    const field = input(key, typed);
    checkChangeNumberInput(field);
    expect(field.setCustomValidity).toHaveBeenLastCalledWith('');
    expect(changeNumberIssue(typed, key as 'impactAmount')).toBe('');
  });

  it('the three fields carry their action\'s sentences', async () => {
    for (const rule of CHANGE_NUMBER_RULES) {
      const markup = await html(<TextField name={rule.key} label={rule.key} changeNumber={rule.key} />);
      expect(markup).toContain(`data-change-number="${rule.key}"`);
      expect(markup).toContain(`data-change-number-message="${rule.invalid.message}"`);
      expect(markup).toContain(`data-change-number-too-large-message="${rule.tooLarge.message}"`);
    }
  });
});

describe('p7/decide L-5: a new-order line quantity sets the Japanese sentence on blur', () => {
  function target(value: string) {
    const setCustomValidity = vi.fn();
    return { value, dataset: { quantityMessage: lineQuantityMessage(1) }, setCustomValidity } as unknown as HTMLInputElement & { setCustomValidity: ReturnType<typeof vi.fn> };
  }

  it.each(['1e-7', '0.0004', '12.3456', '0', 'abc'])('blur on %j sets 明細1の数量… as the custom error (not the browser pattern text)', (typed) => {
    const input = target(typed);
    lineQuantityBlur(input, typed, vi.fn());
    expect(input.setCustomValidity).toHaveBeenLastCalledWith(lineQuantityMessage(1));
  });

  it('blur on １２．３４５０ normalizes the text, clears the custom error and updates the line', () => {
    const input = target('１２．３４５０');
    const onChange = vi.fn();
    lineQuantityBlur(input, '１２．３４５０', onChange);
    expect(input.value).toBe('12.3450');
    expect(input.setCustomValidity).toHaveBeenLastCalledWith('');
    expect(onChange).toHaveBeenCalledWith({ quantity: '12.3450' });
  });

  it('the line input wires its blur to lineQuantityBlur', () => {
    const source = readFileSync(new URL('../apps/web/src/components/OrderCreateForm.tsx', import.meta.url), 'utf8');
    expect(source).toContain('onBlur={(event) => lineQuantityBlur(event.currentTarget, line.quantity, onChange)}');
  });
});
