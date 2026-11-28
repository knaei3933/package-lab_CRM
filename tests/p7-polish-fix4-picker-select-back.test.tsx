import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 4, review 4 Low-A (owner decision (a)): since fix 3 (Low-5) the picker
 * dispatches its action itself, so React's form-action reset no longer runs. That kept
 * the pasted 案件ID after a refusal (wanted), but also left the header's 「案件」 select
 * on （選択なし）: the header no longer said which project the screen shows. Now a
 * refusal puts the select back on the current project (like the reset did) and leaves
 * the 案件ID field as typed. The select is not remounted (no key change), so focus stays.
 *
 * No DOM (no jsdom, no new tool): hooks are stand-ins that keep state by call order
 * across renders; effects run like React's (after the render, again only when a
 * dependency changed); the select's DOM node is a fake attached through its ref.
 */
const runtime = vi.hoisted(() => ({
  slots: [] as unknown[],
  index: 0,
  state: null as unknown,
  pending: false,
  dispatched: [] as unknown[],
  effects: [] as Array<() => void>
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
    useActionState: () => [runtime.state, (payload: unknown) => { runtime.dispatched.push(payload); }, runtime.pending],
    useState: (initial: unknown) => {
      const i = slot(() => (typeof initial === 'function' ? (initial as () => unknown)() : initial));
      return [runtime.slots[i], (next: unknown) => { runtime.slots[i] = next; }];
    },
    useRef: (value: unknown) => runtime.slots[slot(() => ({ current: value === undefined ? null : value }))],
    useEffect: (effect: () => void, deps?: unknown[]) => {
      const i = slot(() => ({ deps: undefined as unknown[] | undefined, ran: false }));
      const held = runtime.slots[i] as { deps: unknown[] | undefined; ran: boolean };
      const changed = !held.ran || deps === undefined || held.deps === undefined
        || deps.length !== held.deps.length || deps.some((dep, n) => !Object.is(dep, held.deps![n]));
      held.deps = deps;
      held.ran = true;
      if (changed) runtime.effects.push(effect);
    },
    startTransition: (scope: () => void) => scope()
  };
});

const { ProjectPicker } = await import('../apps/web/src/components/ProjectPicker.js');

class FakeFormData {
  constructor(readonly form: unknown) {}
}

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const PROJECT_A = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c55';
const PROJECT_B = '01a1ec52-a795-7bdb-bc42-fd346d93d334';
const UNKNOWN = '00000000-0000-4000-8000-00000000f104';
const choices = [
  { value: PROJECT_A, label: 'CMP-A（合成A）' },
  { value: PROJECT_B, label: 'CMP-B（合成B）' }
];
const action = async () => ({ ok: false, message: '' });
/**
 * fix 5 (review 5 L-1): the form stand-in answers elements.namedItem like a real form, so a change
 * that reaches the 案件ID field through the form (e.g. empties it on a refusal) is seen.
 */
const form = {
  reset: vi.fn(),
  elements: { namedItem: (name: string): { value: string } | null => (name === 'projectId' ? selectNode : name === 'directProjectId' ? idNode : null) }
};
const refusal = () => ({ ok: false, message: '案件が見つかりません。画面上部の「案件」から案件を選び直してください。' });

/** One render of the same mounted picker, then its effects (what React does after a commit). */
function render(state: unknown, pending: boolean, currentProjectId: string | null = PROJECT_A, list = choices): AnyElement {
  runtime.index = 0;
  runtime.state = state;
  runtime.pending = pending;
  runtime.effects.length = 0;
  const tree = ProjectPicker({ action, choices: list, currentProjectId }) as AnyElement;
  attachRefs(tree);
  for (const effect of runtime.effects.splice(0)) effect();
  return tree;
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
const selectOf = (tree: AnyElement) => find(tree, (element) => element.type === 'select' && element.props.name === 'projectId');
const idFieldOf = (tree: AnyElement) => find(tree, (element) => element.type === 'input' && element.props.name === 'directProjectId');

/** The fake DOM nodes: one select and one 案件ID input, kept across renders like mounted nodes. */
let selectNode: { value: string; form: typeof form };
let idNode: { value: string; form: typeof form };

/** React sets ref.current to the mounted node during the commit; do the same for any ref the tree carries. */
function attachRefs(tree: AnyElement): void {
  for (const [element, node] of [[selectOf(tree), selectNode], [idFieldOf(tree), idNode]] as const) {
    const ref = element?.props.ref as { current: unknown } | ((value: unknown) => void) | undefined;
    if (typeof ref === 'function') ref(node);
    else if (ref && typeof ref === 'object') ref.current = node;
  }
}

function submit(tree: AnyElement) {
  const event = { preventDefault: vi.fn(), currentTarget: form, nativeEvent: {} };
  (tree.props.onSubmit as (event: unknown) => void)(event);
  return event;
}

beforeEach(() => {
  runtime.slots = [];
  runtime.dispatched.length = 0;
  form.reset.mockClear();
  selectNode = { value: PROJECT_A, form };
  idNode = { value: '', form };
  vi.stubGlobal('FormData', FakeFormData);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Low-A: after a refused switch the header select is the current project again, the typed 案件ID stays', () => {
  it('（選択なし）+ an unknown 案件ID, refused: the select is back on the current project and the 案件ID field keeps the typed value', () => {
    const before = render(null, false);
    // the operator follows the hint: （選択なし）, then the id
    selectNode.value = '';
    idNode.value = UNKNOWN;
    submit(before);
    expect(runtime.dispatched).toHaveLength(1);
    render(null, true);
    const refused = render(refusal(), false);
    expect(selectNode.value).toBe(PROJECT_A);
    expect(idNode.value).toBe(UNKNOWN);
    // neither field is remounted (focus stays where it was) and the form is not reset
    expect(selectOf(refused)?.key).toBe(selectOf(before)?.key);
    expect(idFieldOf(refused)?.key).toBe(idFieldOf(before)?.key);
    expect(form.reset).not.toHaveBeenCalled();
  });

  it('a project picked from the list and refused (e.g. assignment removed meanwhile) goes back too; no current project = （選択なし）', () => {
    const before = render(null, false);
    selectNode.value = PROJECT_B;
    submit(before);
    render(refusal(), false);
    expect(selectNode.value).toBe(PROJECT_A);

    runtime.slots = [];
    selectNode.value = '';
    const none = render(null, false, null);
    selectNode.value = PROJECT_B;
    submit(none);
    render(refusal(), false, null);
    expect(selectNode.value).toBe('');
  });

  it('every new refusal puts it back, but a re-render with the same answer leaves the operator’s new choice alone', () => {
    const first = refusal();
    render(null, false);
    selectNode.value = '';
    submit(render(null, false));
    render(first, false);
    expect(selectNode.value).toBe(PROJECT_A);
    // the operator picks （選択なし） again; an unrelated re-render (same answer) does not undo it
    selectNode.value = '';
    render(first, false);
    expect(selectNode.value).toBe('');
    // the next refusal (a new answer) puts it back again, the id field still untouched
    idNode.value = UNKNOWN;
    submit(render(first, false));
    render(refusal(), false);
    expect(selectNode.value).toBe(PROJECT_A);
    expect(idNode.value).toBe(UNKNOWN);
  });

  it('before any answer (page load) nothing is touched', () => {
    selectNode.value = PROJECT_B;
    render(null, false);
    expect(selectNode.value).toBe(PROJECT_B);
  });
});

describe('Low-A (fix 5, review 5 L-1): back on the current project wherever it sits in the list; the 案件ID node keeps its value', () => {
  const PROJECT_C = '5d0e7a1b-3c2f-4e8d-9b6a-7f1c2e3d4a5b';
  const second = [
    { value: PROJECT_B, label: 'CMP-B（合成B）' },
    { value: PROJECT_A, label: 'CMP-A（合成A）' }
  ];
  const third = [
    { value: PROJECT_B, label: 'CMP-B（合成B）' },
    { value: PROJECT_C, label: 'CMP-C（合成C）' },
    { value: PROJECT_A, label: 'CMP-A（合成A）' }
  ];

  it.each([
    ['second', second],
    ['third', third]
  ])('the current project is %s in the list: a refusal puts the select back on it, not on the first entry', (_where, list) => {
    const before = render(null, false, PROJECT_A, list);
    selectNode.value = '';
    idNode.value = UNKNOWN;
    submit(before);
    render(refusal(), false, PROJECT_A, list);
    expect(selectNode.value).toBe(PROJECT_A);
    expect(selectNode.value).not.toBe(list[0]!.value);
    expect(idNode.value).toBe(UNKNOWN);
  });

  it('the 案件ID field, read through the form like a browser does, still holds the typed value after the refusal', () => {
    const before = render(null, false, PROJECT_A, second);
    selectNode.value = '';
    idNode.value = UNKNOWN;
    submit(before);
    render(null, true, PROJECT_A, second);
    render(refusal(), false, PROJECT_A, second);
    expect(form.elements.namedItem('directProjectId')?.value).toBe(UNKNOWN);
    expect(form.elements.namedItem('projectId')?.value).toBe(PROJECT_A);
    expect(form.reset).not.toHaveBeenCalled();
  });
});
