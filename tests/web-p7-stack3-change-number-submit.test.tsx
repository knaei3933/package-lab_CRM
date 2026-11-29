import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7-decide-accept2 Low-2: the change-request numbers are checked on the send itself, not only on blur.
 *
 * The form shell (components/form-feedback.tsx) runs `checkForm` on submit, and its loop over
 * `input[data-change-number]` calls `checkChangeNumberInput` for every such field. Here a field that was
 * never blurred holds `impactAmount = '-0.01'` when the form is sent (Enter, no blur): the submit must set
 * the action's own sentence as the field's custom error, show it under the field, and dispatch nothing
 * (mutant D1: that loop no longer checks). Run without a DOM library, like
 * tests/web-ui-batch-c-fix-shell.test.tsx: React's hooks are plain stand-ins, the shell is called as a
 * function and its onSubmit is invoked with small fake DOM objects.
 */
const effects = vi.hoisted(() => ({ list: [] as Array<() => unknown>, setterCalls: [] as unknown[] }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useState: (initial: unknown) => [
      typeof initial === 'function' ? (initial as () => unknown)() : initial,
      (next: unknown) => { effects.setterCalls.push(next); }
    ],
    useEffect: (effect: () => unknown) => {
      effects.list.push(effect);
    },
    useRef: (value: unknown) => ({ current: value === undefined ? null : value }),
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (callback: unknown) => callback,
    useId: () => ':r0:',
    useContext: () => null,
    startTransition: (scope: () => void) => scope()
  };
});

const state = vi.hoisted(() => ({ role: 'admin' as string | null }));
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

const { FeedbackForm } = await import('../apps/web/src/components/form-feedback.js');
const { changeNumberRule } = await import('../apps/web/src/lib/change-request-numbers.js');
const actions = await import('../apps/web/src/app/actions.js');
const { RENDERED_PROJECT_FIELD, IDEMPOTENCY_FIELD } = await import('../apps/web/src/lib/project-context.js');

class FakeElement {
  dataset: Record<string, string> = {};
  name = '';
  value = '';
  focus = vi.fn();
  setAttribute() {}
  getAttribute() {
    return null;
  }
  closest() {
    return null;
  }
}
/** An input whose setCustomValidity moves validity / validationMessage like the browser's. */
class FakeInput extends FakeElement {
  type = 'text';
  disabled = false;
  willValidate = true;
  validity: Record<string, boolean> = { valid: true };
  validationMessage = '';
  minLength = 0;
  maxLength = 0;
  min = '';
  max = '';
  setCustomValidity = vi.fn((message: string) => {
    this.validationMessage = message;
    this.validity = message ? { valid: false, customError: true } : { valid: true };
  });
}

function changeNumberField(key: 'impactQuantity' | 'impactAmount' | 'actualCost', value: string): FakeInput {
  const rule = changeNumberRule(key);
  return Object.assign(new FakeInput(), {
    name: key,
    value,
    dataset: { changeNumber: key, changeNumberMessage: rule.invalid.message, changeNumberTooLargeMessage: rule.tooLarge.message, feedbackLabel: key }
  });
}

function fakeForm(nodes: FakeElement[]) {
  return {
    id: '',
    elements: nodes,
    querySelectorAll: (selector: string) => (selector === 'input[data-change-number]' ? nodes.filter((node) => 'changeNumber' in node.dataset) : []),
    querySelector: () => null,
    reset: vi.fn(),
    addEventListener: () => undefined,
    removeEventListener: () => undefined
  };
}

type FormProps = { onSubmit: (event: unknown) => void };

function submit(nodes: FakeElement[]) {
  effects.list = [];
  effects.setterCalls = [];
  const action = vi.fn();
  const tree = FeedbackForm({ action, state: null, children: null } as unknown as Parameters<typeof FeedbackForm>[0]) as ReactElement<FormProps>;
  const form = fakeForm(nodes);
  const event = { preventDefault: vi.fn(), currentTarget: form, nativeEvent: { submitter: null }, target: form };
  tree.props.onSubmit(event);
  return { action, event };
}

function revisionForm(entries: Record<string, string>): FormData {
  const data = new FormData();
  data.set(RENDERED_PROJECT_FIELD, 'project-a');
  data.set(IDEMPOTENCY_FIELD, 'p7stack3-web-key-1');
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}

beforeEach(() => {
  callApi.mockReset();
  callApi.mockResolvedValue({ ok: true, status: 201, error: null, code: null, data: { id: 'x-1' } });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubDom() {
  vi.stubGlobal('HTMLElement', FakeElement);
  vi.stubGlobal('HTMLButtonElement', class {});
  vi.stubGlobal('HTMLInputElement', FakeInput);
  vi.stubGlobal('HTMLSelectElement', class {});
  vi.stubGlobal('HTMLTextAreaElement', class {});
  vi.stubGlobal('RadioNodeList', class {});
  // new FormData(form) on a fake form: its named entries, enough for the shell's dispatch.
  vi.stubGlobal('FormData', class {
    readonly entries: Array<[string, string]>;
    constructor(form: { elements: FakeElement[] }) {
      this.entries = form.elements.filter((node) => node.name.length > 0).map((node) => [node.name, node.value]);
    }
    get(name: string): string | null {
      return this.entries.find(([entry]) => entry === name)?.[1] ?? null;
    }
  });
}

describe('p7-decide-accept2 Low-2: the send (checkForm) checks a change-request number that was never blurred', () => {
  it("impactAmount '-0.01' typed and sent without blur: the action's sentence becomes the custom error, nothing is dispatched", async () => {
    // The server action's own answer for the same text (no API call).
    const answered = await actions.registerArtworkRevisionAction(null, revisionForm({
      orderId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5d', designKey: 'label', fileDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5e',
      changeRequest: 'on', changeRequestedOrganization: 'customer', changeReason: '顧客の依頼', changeEvidenceDocumentVersionId: '0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5c',
      impactSchedule: 'なし', impactQuantity: '0', impactAmount: '-0.01', actualCost: '0', lotMarking: 'LOT-1'
    }));
    expect(answered).toEqual({ ok: false, message: changeNumberRule('impactAmount').invalid.message });
    expect(callApi).not.toHaveBeenCalled();

    stubDom();
    const amount = changeNumberField('impactAmount', '-0.01');
    // Never blurred: no custom error yet.
    expect(amount.setCustomValidity).not.toHaveBeenCalled();
    expect(amount.validity.valid).toBe(true);
    const { action, event } = submit([changeNumberField('impactQuantity', '0'), amount, changeNumberField('actualCost', '0')]);

    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(amount.setCustomValidity).toHaveBeenLastCalledWith(answered.message);
    expect(amount.validationMessage).toBe(answered.message);
    expect(action).not.toHaveBeenCalled();
    expect(amount.focus).toHaveBeenCalledTimes(1);
    // The refusal is filed under the field with that sentence, and counted once.
    expect(effects.setterCalls).toContainEqual({ impactAmount: answered.message });
    expect(effects.setterCalls).toContain(1);
  });

  it("impactAmount '0' sent without blur: no custom error and the action is dispatched", () => {
    stubDom();
    const amount = changeNumberField('impactAmount', '0');
    const { action } = submit([changeNumberField('impactQuantity', '0'), amount, changeNumberField('actualCost', '0')]);
    expect(amount.setCustomValidity).toHaveBeenLastCalledWith('');
    expect(amount.validity.valid).toBe(true);
    expect(action).toHaveBeenCalledTimes(1);
  });
});
