import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 3, review Low-5: the header picker's 「詳細（案件IDで開く）」 field
 * emptied after a refused switch (「案件が見つかりません…」). The picker ran React's
 * form-action path, which resets the form after every result. Like 利用者を追加する
 * (fix 2) and the form shell (review H1), the picker now prevents the native submit
 * and dispatches the action itself, so a refusal keeps the pasted id. A switch that
 * goes through navigates (redirect) and the layout draws the new project: the id field
 * is keyed by the project like the select (B1), so it starts empty again. Before
 * hydration the browser still posts to the server action.
 *
 * No DOM (no jsdom, no new tool): hooks are stand-ins that keep state by call order
 * across renders, the component is called as a function, the submit handler is run
 * with a fake event.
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

const { ProjectPicker } = await import('../apps/web/src/components/ProjectPicker.js');

class FakeFormData {
  constructor(readonly form: unknown) {}
}

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const PROJECT_A = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c55';
const PROJECT_B = '01a1ec52-a795-7bdb-bc42-fd346d93d334';
const choices = [{ value: PROJECT_A, label: 'CMP-A（合成A）' }];
const action = async () => ({ ok: false, message: '' });
const form = { reset: vi.fn() };

function render(state: unknown, pending: boolean, currentProjectId: string | null = PROJECT_A): AnyElement {
  runtime.index = 0;
  runtime.state = state;
  runtime.pending = pending;
  return ProjectPicker({ action, choices, currentProjectId }) as AnyElement;
}

function submit(element: AnyElement) {
  const event = { preventDefault: vi.fn(), currentTarget: form, nativeEvent: {} };
  (element.props.onSubmit as (event: unknown) => void)(event);
  return event;
}

function find(node: ReactNode, test: (element: AnyElement) => boolean): AnyElement | null {
  if (node === null || typeof node !== 'object') return null;
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = find(child, test);
      if (hit) return hit;
    }
    return null;
  }
  if (!('props' in node)) return null;
  const element = node as AnyElement;
  if (test(element)) return element;
  return find(element.props.children, test);
}
const idField = (tree: AnyElement) => find(tree, (element) => element.type === 'input' && element.props.name === 'directProjectId');

beforeEach(() => {
  runtime.slots = [];
  runtime.dispatched.length = 0;
  runtime.inTransition = false;
  runtime.dispatchedInTransition.length = 0;
  form.reset.mockClear();
  vi.stubGlobal('FormData', FakeFormData);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Low-5: a refused switch keeps the pasted 案件ID', () => {
  it('a submit is default-prevented (no React form-action reset) and the picker dispatches the action itself, once', () => {
    const tree = render(null, false);
    const event = submit(tree);
    expect(event.preventDefault).toHaveBeenCalledTimes(1);
    expect(runtime.dispatched).toHaveLength(1);
    expect((runtime.dispatched[0] as FakeFormData).form).toBe(form);
    // before hydration the browser still posts to the server action
    expect(typeof tree.props.action).toBe('function');
  });

  it('fix 4 (review 4 Low-B): the action is dispatched from inside startTransition, so React raises pending (切り替え中…, aria-disabled)', () => {
    submit(render(null, false));
    submit(render({ ok: false, message: '案件が見つかりません。' }, false));
    expect(runtime.dispatched).toHaveLength(2);
    expect(runtime.dispatchedInTransition).toEqual([true, true]);
    expect(runtime.inTransition).toBe(false);
  });

  it('a refusal neither resets the form nor remounts the id field (same key as before the submit)', () => {
    const before = render(null, false);
    submit(before);
    const refused = render({ ok: false, message: '案件が見つかりません。画面上部の「案件」から案件を選び直してください。' }, false);
    expect(form.reset).not.toHaveBeenCalled();
    expect(idField(refused)?.key).toBe(idField(before)?.key);
  });

  it('a switch that went through draws the new project: the id field is keyed by it, so it starts empty', () => {
    const before = idField(render(null, false, PROJECT_A));
    const after = idField(render(null, false, PROJECT_B));
    expect(before?.key).toBe(PROJECT_A);
    expect(after?.key).toBe(PROJECT_B);
    expect(idField(render(null, false, null))?.key).toBe('');
  });

  it('while a switch runs, and in the same tick, a second submit is dropped (still default-prevented)', () => {
    const tree = render(null, false);
    submit(tree);
    const second = submit(tree);
    expect(second.preventDefault).toHaveBeenCalledTimes(1);
    const third = submit(render(null, true));
    expect(third.preventDefault).toHaveBeenCalledTimes(1);
    expect(runtime.dispatched).toHaveLength(1);
    // the answer releases the lock: the next switch goes out
    submit(render({ ok: false, message: '案件が見つかりません。' }, false));
    expect(runtime.dispatched).toHaveLength(2);
  });
});
