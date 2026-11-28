import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 2 (review: a refusal emptied the 利用者を追加する form). The form ran
 * React's form-action path, which resets the form after every result — so after
 * 「表示名は64文字までです」 or 「このログイン名はすでに使われています」 the login name,
 * display name and role had to be typed again. Like the shared form shell (review H1),
 * the form now prevents the native submit, dispatches the action itself and resets
 * only after a success. No password is typed into this form; a refusal carries none.
 *
 * No DOM in this suite (no jsdom, no new tool): React's hooks are plain stand-ins
 * (one render), the component is called as a function and the <form>'s handler and
 * effects are run with small fakes — the pattern of web-ui-batch-c-fix-shell.test.tsx.
 */
const hooks = vi.hoisted(() => ({
  state: null as unknown,
  pending: false,
  dispatched: [] as unknown[],
  effects: [] as Array<() => unknown>
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useActionState: () => [hooks.state, (payload: unknown) => { hooks.dispatched.push(payload); }, hooks.pending],
    useState: (initial: unknown) => [typeof initial === 'function' ? (initial as () => unknown)() : initial, () => undefined],
    useEffect: (effect: () => unknown) => {
      hooks.effects.push(effect);
    },
    useRef: (value: unknown) => ({ current: value === undefined ? null : value }),
    useId: () => ':r0:',
    startTransition: (scope: () => void) => scope()
  };
});

const callApi = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, redirect: () => undefined }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  loadSessionUser: async () => ({ id: 'admin-1', role: 'admin' }),
  loadSession: async () => ({ kind: 'user', user: { id: 'admin-1', role: 'admin' } }),
  callApi: (...args: unknown[]) => callApi(...args)
}));

const { UserCreateForm } = await import('../apps/web/src/components/UserForms.js');
const { createUserAction } = await import('../apps/web/src/app/users-actions.js');

class FakeFormData {
  constructor(readonly form: unknown) {}
}

type FormElement = ReactElement<{ onSubmit?: (event: unknown) => void; ref?: { current: unknown }; action?: unknown }>;
const action = async () => ({ ok: true, message: '' });

function renderForm(): FormElement {
  hooks.effects.length = 0;
  return UserCreateForm({ action }) as FormElement;
}

function submit(element: FormElement, form: unknown) {
  const event = { preventDefault: vi.fn(), currentTarget: form, nativeEvent: {} };
  element.props.onSubmit?.(event);
  return event;
}

/** Runs the render's effects with the <form> attached to its ref (what React does after commit). */
function commit(element: FormElement, form: { reset: () => void }) {
  if (element.props.ref) element.props.ref.current = form;
  for (const effect of hooks.effects) effect();
}

beforeEach(() => {
  hooks.state = null;
  hooks.pending = false;
  hooks.dispatched.length = 0;
  vi.stubGlobal('FormData', FakeFormData);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('利用者を追加する: a refusal keeps what was typed', () => {
  it('the submit is default-prevented (no React form-action reset) and the form dispatches the action itself, once', () => {
    const element = renderForm();
    const form = { reset: vi.fn() };
    const event = submit(element, form);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(hooks.dispatched).toHaveLength(1);
    expect((hooks.dispatched[0] as FakeFormData).form).toBe(form);
    // before hydration the browser still posts to the server action
    expect(typeof element.props.action).toBe('function');
  });

  it('while the action runs a second submit is dropped (still default-prevented)', () => {
    hooks.pending = true;
    const event = submit(renderForm(), { reset: vi.fn() });
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(hooks.dispatched).toHaveLength(0);
  });

  it('a refusal (web or API) does not reset the form: ログイン名・表示名・役割 stay', () => {
    for (const refusal of [
      { ok: false, message: '表示名は64文字までです（いま65文字）。短くしてから追加してください。', code: 'VALIDATION_FAILED', settled: true },
      { ok: false, message: 'このログイン名はすでに使われています。', code: 'DUPLICATE', settled: true },
      { ok: false, message: 'APIに接続できませんでした。' }
    ]) {
      hooks.state = refusal;
      const form = { reset: vi.fn() };
      commit(renderForm(), form);
      expect(form.reset, refusal.message).not.toHaveBeenCalled();
    }
  });

  it('a success empties the form (once per result), so the next person starts blank', () => {
    hooks.state = { ok: true, message: '利用者を追加しました。', oneTimePassword: 'x'.repeat(24), settled: true };
    const form = { reset: vi.fn() };
    commit(renderForm(), form);
    expect(form.reset).toHaveBeenCalledTimes(1);
  });
});

describe('利用者を追加する: a refusal returns no typed value and no password', () => {
  it('the web refusal of a long display name and an API refusal carry only the message fields', async () => {
    vi.unstubAllGlobals();
    const typed = () => {
      const data = new FormData();
      data.set('username', 'fix2_user');
      data.set('displayName', '表'.repeat(65));
      data.set('role', 'viewer');
      return data;
    };
    const web = await createUserAction(null, typed());
    expect(callApi).not.toHaveBeenCalled();
    expect(Object.keys(web).sort()).toEqual(['code', 'message', 'messageKo', 'ok', 'settled']);
    callApi.mockResolvedValueOnce({ ok: false, status: 409, data: null, error: 'このログイン名はすでに使われています。', code: 'DUPLICATE', failure: null });
    const shortName = typed();
    shortName.set('displayName', '合成');
    const api = await createUserAction(null, shortName);
    expect(api.ok).toBe(false);
    const values = JSON.stringify(api);
    for (const value of ['fix2_user', 'viewer', 'Password', 'password']) expect(values).not.toContain(value);
  });
});
