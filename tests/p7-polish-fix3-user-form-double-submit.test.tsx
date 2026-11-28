import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 3, review Low-1: 「追加する」 pressed twice in the same tick (a double
 * click, Enter twice) sent the action twice. The first answer created the person and
 * carried the initial password; the second was refused (「このログイン名はすでに使われ
 * ています」) and replaced the first, so the password was never shown — with the typed
 * values still in the form, the person looked not created. `if (pending) return` did
 * not stop it: React's pending arrives a render later. Like the form shell (P0 R05 H7)
 * the form now holds a ref-held in-flight lock (createSubmitInFlight).
 *
 * No DOM here (no jsdom, no new tool): React's hooks are small stand-ins that keep
 * state and refs across renders by call order (what React does), the component is
 * called as a function and the <form>'s submit handler is run with a fake event.
 */
const runtime = vi.hoisted(() => ({
  slots: [] as unknown[],
  index: 0,
  state: null as unknown,
  pending: false,
  dispatched: [] as unknown[],
  // fix 4 (review 4 Low-B): set only while the startTransition stand-in runs its scope;
  // each dispatch records whether it came from inside a transition.
  inTransition: false,
  dispatchedInTransition: [] as boolean[]
}));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = (init: () => unknown) => {
    const i = runtime.index++;
    if (!(i in runtime.slots)) runtime.slots[i] = init();
    return i;
  };
  return {
    ...actual,
    useActionState: () => [runtime.state, (payload: unknown) => {
      runtime.dispatched.push(payload);
      runtime.dispatchedInTransition.push(runtime.inTransition);
    }, runtime.pending],
    useState: (initial: unknown) => {
      const i = slot(() => (typeof initial === 'function' ? (initial as () => unknown)() : initial));
      return [runtime.slots[i], (next: unknown) => { runtime.slots[i] = next; }];
    },
    useRef: (value: unknown) => runtime.slots[slot(() => ({ current: value === undefined ? null : value }))],
    useEffect: () => undefined,
    useId: () => ':r0:',
    startTransition: (scope: () => void) => {
      runtime.inTransition = true;
      try {
        scope();
      } finally {
        runtime.inTransition = false;
      }
    }
  };
});

const { UserCreateForm, PasswordOnce } = await import('../apps/web/src/components/UserForms.js');

class FakeFormData {
  constructor(readonly form: unknown) {}
}

type FormElement = ReactElement<{ onSubmit: (event: unknown) => void; children: ReactNode }>;
const action = async () => ({ ok: true, message: '' });
const form = { reset: () => undefined };

/** One render of the same mounted form (hook slots kept, like React). */
function render(state: unknown, pending: boolean): FormElement {
  runtime.index = 0;
  runtime.state = state;
  runtime.pending = pending;
  return UserCreateForm({ action }) as FormElement;
}

function submit(element: FormElement) {
  const event = { preventDefault: vi.fn(), currentTarget: form, nativeEvent: {} };
  element.props.onSubmit(event);
  return event;
}

function passwordShown(element: FormElement): string | null {
  const children = ([] as ReactNode[]).concat(element.props.children);
  const box = children.find((child) => child !== null && typeof child === 'object' && 'type' in child && child.type === PasswordOnce) as
    | ReactElement<{ password: string }>
    | undefined;
  return box ? box.props.password : null;
}

beforeEach(() => {
  runtime.slots = [];
  runtime.dispatched.length = 0;
  runtime.inTransition = false;
  runtime.dispatchedInTransition.length = 0;
  vi.stubGlobal('FormData', FakeFormData);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Low-1: 利用者を追加する sends once when pressed twice in the same tick', () => {
  it('two submits before React re-renders: the action runs once, both are default-prevented', () => {
    const element = render(null, false);
    const first = submit(element);
    const second = submit(element);
    expect(first.preventDefault).toHaveBeenCalledTimes(1);
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    expect(runtime.dispatched).toHaveLength(1);
  });

  it('fix 4 (review 4 Low-B): the action is dispatched from inside startTransition, so React raises pending (the button is disabled)', () => {
    submit(render(null, false));
    const refusal = { ok: false, message: 'このログイン名はすでに使われています。', code: 'DUPLICATE', settled: true };
    submit(render(refusal, false));
    expect(runtime.dispatched).toHaveLength(2);
    expect(runtime.dispatchedInTransition).toEqual([true, true]);
    expect(runtime.inTransition).toBe(false);
  });

  it('the one answer (a success) is what the form shows: the initial password box is drawn', () => {
    const element = render(null, false);
    submit(element);
    submit(element);
    // what React does next: pending, then the single answer
    submit(render(null, true));
    expect(runtime.dispatched).toHaveLength(1);
    const success = { ok: true, message: '利用者を追加しました。', oneTimePassword: 'x'.repeat(24), settled: true };
    const after = render(success, false);
    expect(passwordShown(after)).toBe('x'.repeat(24));
  });

  it('the lock is released by the answer: the next person can be added (success or refusal)', () => {
    submit(render(null, false));
    render(null, true);
    const success = { ok: true, message: '利用者を追加しました。', oneTimePassword: 'y'.repeat(24), settled: true };
    submit(render(success, false));
    expect(runtime.dispatched).toHaveLength(2);
    render(success, true);
    const refusal = { ok: false, message: 'このログイン名はすでに使われています。', code: 'DUPLICATE', settled: true };
    const refused = render(refusal, false);
    expect(passwordShown(refused)).toBeNull();
    submit(refused);
    expect(runtime.dispatched).toHaveLength(3);
  });

  it('a second press in the same tick after a success is dropped too', () => {
    const success = { ok: true, message: '利用者を追加しました。', oneTimePassword: 'z'.repeat(24), settled: true };
    const element = render(success, false);
    submit(element);
    submit(element);
    expect(runtime.dispatched).toHaveLength(1);
  });
});
