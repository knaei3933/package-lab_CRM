import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 5, review 5 M-1 (owner decision (a-1)). Since fix 4 a refused switch puts
 * the header's 「案件」 select back on the current project and keeps the typed 案件ID. The
 * operator then corrects only the 案件ID and presses 「切り替え」 again: the select still
 * posts the current project, the list won (actions.ts), the switch redirected to the same
 * screen and the corrected id was gone. Rule now: when the select still names the project
 * the picker was drawn for and the 案件ID field is filled, the 案件ID is used. A project
 * picked in the list that is NOT the current one still wins, as before.
 *
 * The picker posts the project it was drawn for in a hidden field and the server action
 * applies the rule, so a form posted before hydration (no script) follows it too, and the
 * other callers of the action (old dashboard card forms, without the field) are unchanged.
 *
 * No DOM: hooks are stand-ins (state by call order, effects after the render, again only
 * when a dependency changed, like fix 4's test); the select / 案件ID nodes are fakes, the
 * FormData stand-in reads them plus the hidden inputs the tree draws, and the real
 * selectProjectAction runs on it with the API, cookies and redirect mocked.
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

const PROJECT_A = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c55';
const PROJECT_B = '01a1ec52-a795-7bdb-bc42-fd346d93d334';
const PROJECT_C = '5d0e7a1b-3c2f-4e8d-9b6a-7f1c2e3d4a5b';
const UNKNOWN = '00000000-0000-4000-8000-00000000f105';
const CODES: Record<string, string> = { [PROJECT_A]: 'CMP-A', [PROJECT_B]: 'CMP-B', [PROJECT_C]: 'CMP-C' };
const NOT_FOUND = '案件が見つかりません。画面上部の「案件」から案件を選び直してください。';

const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  callApi: (...args: unknown[]) => callApi(...args)
}));
const cookiesSet = vi.hoisted(() => [] as Array<[string, string]>);
vi.mock('next/cache', () => ({ revalidatePath: () => undefined, refresh: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: (name: string, value: string) => { cookiesSet.push([name, value]); } }) }));
const redirect = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ redirect }));

const { ProjectPicker } = await import('../apps/web/src/components/ProjectPicker.js');
const { selectProjectAction, openProjectFromCardAction } = await import('../apps/web/src/app/actions.js');

/** What the API answers for GET /api/projects/{id}: the three projects exist, anything else is 404. */
function apiAnswer(path: string) {
  const id = decodeURIComponent(path.replace('/api/projects/', ''));
  return CODES[id]
    ? { ok: true, status: 200, data: { code: CODES[id], name: '合成' }, error: null }
    : { ok: false, status: 404, data: null, error: NOT_FOUND, code: 'PROJECT_NOT_FOUND' };
}
const openedIds = () => callApi.mock.calls.map(([path]) => decodeURIComponent(String(path).replace('/api/projects/', '')));

type AnyElement = ReactElement<Record<string, unknown> & { children?: ReactNode }>;
const choices = [
  { value: PROJECT_A, label: 'CMP-A（合成A）' },
  { value: PROJECT_B, label: 'CMP-B（合成B）' }
];

function find(node: ReactNode, test: (element: AnyElement) => boolean, hits: AnyElement[] = []): AnyElement[] {
  if (node === null || typeof node !== 'object') return hits;
  if (Array.isArray(node)) {
    for (const child of node) find(child, test, hits);
    return hits;
  }
  if (!('props' in node)) return hits;
  const element = node as AnyElement;
  if (test(element)) hits.push(element);
  find(element.props.children, test, hits);
  return hits;
}
const selectOf = (tree: AnyElement) => find(tree, (e) => e.type === 'select' && e.props.name === 'projectId')[0] ?? null;
const idFieldOf = (tree: AnyElement) => find(tree, (e) => e.type === 'input' && e.props.name === 'directProjectId')[0] ?? null;
const hiddenOf = (tree: AnyElement) => find(tree, (e) => e.type === 'input' && e.props.type === 'hidden');

/** The fake DOM: one select, one 案件ID input, and the tree last drawn (its hidden inputs post as drawn). */
let selectNode: { value: string; form: unknown };
let idNode: { value: string; form: unknown };
let lastTree: AnyElement | null = null;
const form = {
  reset: vi.fn(),
  elements: { namedItem: (name: string) => (name === 'projectId' ? selectNode : name === 'directProjectId' ? idNode : null) }
};

const RealFormData = globalThis.FormData;
/** new FormData(form) as a browser builds it: every named control of the form with its current value. */
class FormDataOfForm extends RealFormData {
  constructor(target?: unknown) {
    super();
    if (target !== form || !lastTree) return;
    for (const hidden of hiddenOf(lastTree)) this.append(String(hidden.props.name), String(hidden.props.value ?? hidden.props.defaultValue ?? ''));
    this.append('projectId', selectNode.value);
    this.append('directProjectId', idNode.value);
  }
}

function attachRefs(tree: AnyElement): void {
  for (const [element, node] of [[selectOf(tree), selectNode], [idFieldOf(tree), idNode]] as const) {
    const ref = element?.props.ref as { current: unknown } | ((value: unknown) => void) | undefined;
    if (typeof ref === 'function') ref(node);
    else if (ref && typeof ref === 'object') ref.current = node;
  }
}

function render(state: unknown, pending: boolean, currentProjectId: string | null = PROJECT_A, list: typeof choices = choices): AnyElement {
  runtime.index = 0;
  runtime.state = state;
  runtime.pending = pending;
  runtime.effects.length = 0;
  const tree = ProjectPicker({ action: selectProjectAction, choices: list, currentProjectId }) as AnyElement;
  lastTree = tree;
  attachRefs(tree);
  for (const effect of runtime.effects.splice(0)) effect();
  return tree;
}

/** Press 「切り替え」 (the form's submit), then run what the picker dispatched through the real action. */
async function pressSwitch(tree: AnyElement): Promise<unknown> {
  const before = runtime.dispatched.length;
  (tree.props.onSubmit as (event: unknown) => void)({ preventDefault: vi.fn(), currentTarget: form, nativeEvent: {} });
  expect(runtime.dispatched).toHaveLength(before + 1);
  return selectProjectAction(null, runtime.dispatched[before] as FormData);
}

function post(entries: Record<string, string>): FormData {
  const data = new RealFormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
}
const PICKER_FIELD = 'pickerCurrentProjectId';

beforeEach(() => {
  runtime.slots = [];
  runtime.dispatched.length = 0;
  lastTree = null;
  form.reset.mockClear();
  callApi.mockReset();
  callApi.mockImplementation(async (path: string) => apiAnswer(path));
  redirect.mockReset();
  cookiesSet.length = 0;
  selectNode = { value: PROJECT_A, form };
  idNode = { value: '', form };
  vi.stubGlobal('FormData', FormDataOfForm);
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('M-1: after a refusal, correcting only the 案件ID and pressing 「切り替え」 opens the typed project', () => {
  it('on project A: （選択なし）+ an unknown id is refused, the select goes back to A; then only the 案件ID is corrected to B → B is opened', async () => {
    const before = render(null, false);
    selectNode.value = '';
    idNode.value = UNKNOWN;
    const refusal = await pressSwitch(before);
    expect(refusal).toMatchObject({ ok: false, message: NOT_FOUND });
    expect(redirect).not.toHaveBeenCalled();
    render(null, true);
    const refused = render(refusal, false);
    // fix 4 (decision (a)): the select names the current project again, the typed id stays
    expect(selectNode.value).toBe(PROJECT_A);
    expect(idNode.value).toBe(UNKNOWN);

    // the operator corrects only the 案件ID field (the select is left on A)
    idNode.value = PROJECT_B;
    await pressSwitch(refused);
    expect(openedIds()).toEqual([UNKNOWN, PROJECT_B]);
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith('/p/CMP-B');
    expect(cookiesSet).toEqual([['kanei_web_project', PROJECT_B], ['kanei_web_last_project', 'CMP-B']]);
  });

  it('a project picked in the list that is not the current one still wins over a filled 案件ID (unchanged)', async () => {
    const tree = render(null, false);
    selectNode.value = PROJECT_B;
    idNode.value = UNKNOWN;
    await pressSwitch(tree);
    expect(openedIds()).toEqual([PROJECT_B]);
    expect(redirect).toHaveBeenCalledWith('/p/CMP-B');
  });

  it('the picker posts the project it was drawn for; with no current project (first pick) it posts none', () => {
    const onA = hiddenOf(render(null, false));
    expect(onA.map((e) => [e.props.name, e.props.value])).toEqual([[PICKER_FIELD, PROJECT_A]]);
    runtime.slots = [];
    expect(hiddenOf(render(null, false, null))).toEqual([]);
  });

  it('no current project (the dashboard): （選択なし）+ id opens the id; the list choice wins over the id (unchanged)', async () => {
    selectNode.value = '';
    const none = render(null, false, null);
    idNode.value = PROJECT_B;
    await pressSwitch(none);
    expect(openedIds()).toEqual([PROJECT_B]);
    callApi.mockClear();
    // a fresh screen (the switch above went through and redirected; the in-flight lock is per mount)
    runtime.slots = [];
    selectNode.value = PROJECT_A;
    idNode.value = PROJECT_C;
    await pressSwitch(render(null, false, null));
    expect(openedIds()).toEqual([PROJECT_A]);
  });
});

/**
 * p7/polish fix 6 (review 6 Low-1): above, the current project is always the first list item,
 * so a picker that posted the first list item (or anything but the drawn-for project) in the
 * hidden field passed. Here the current project is the second or the third of three.
 */
describe('M-1 when the current project is not the first list item', () => {
  const three = [
    { value: PROJECT_A, label: 'CMP-A（合成A）' },
    { value: PROJECT_B, label: 'CMP-B（合成B）' },
    { value: PROJECT_C, label: 'CMP-C（合成C）' }
  ];
  const positions = [
    { position: 'second', current: PROJECT_B, typed: PROJECT_C, code: 'CMP-C' },
    { position: 'third', current: PROJECT_C, typed: PROJECT_A, code: 'CMP-A' }
  ];

  it.each(positions)('the hidden field names the current project when it is the $position list item', ({ current }) => {
    const tree = render(null, false, current, three);
    expect(hiddenOf(tree).map((e) => [e.props.name, e.props.value])).toEqual([[PICKER_FIELD, current]]);
  });

  it.each(positions)('current project = the $position list item: refusal, then only the 案件ID corrected → the typed project opens', async ({ current, typed, code }) => {
    selectNode.value = current;
    const before = render(null, false, current, three);
    selectNode.value = '';
    idNode.value = UNKNOWN;
    const refusal = await pressSwitch(before);
    expect(refusal).toMatchObject({ ok: false, message: NOT_FOUND });
    render(null, true, current, three);
    const refused = render(refusal, false, current, three);
    // the select is back on the current project (not the first list item), the typed id stays
    expect(selectNode.value).toBe(current);
    expect(idNode.value).toBe(UNKNOWN);

    idNode.value = typed;
    await pressSwitch(refused);
    const posted = runtime.dispatched[runtime.dispatched.length - 1] as FormData;
    expect(posted.get(PICKER_FIELD)).toBe(current);
    expect(posted.get('projectId')).toBe(current);
    expect(posted.get('directProjectId')).toBe(typed);
    expect(openedIds()).toEqual([UNKNOWN, typed]);
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith(`/p/${code}`);
    expect(cookiesSet).toEqual([['kanei_web_project', typed], ['kanei_web_last_project', code]]);
  });
});

describe('M-1: the rule in selectProjectAction (also for a form posted without script)', () => {
  it('select = the drawn-for project and the 案件ID filled → the 案件ID', async () => {
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: PROJECT_A, directProjectId: ` ${PROJECT_C} ` }));
    expect(openedIds()).toEqual([PROJECT_C]);
    expect(redirect).toHaveBeenCalledWith('/p/CMP-C');
  });

  it('select = the drawn-for project and the 案件ID empty or blank → the current project (pressing 「切り替え」 as before)', async () => {
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: PROJECT_A, directProjectId: '' }));
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: PROJECT_A, directProjectId: '   ' }));
    expect(openedIds()).toEqual([PROJECT_A, PROJECT_A]);
  });

  it('another project in the list wins, with or without a 案件ID (unchanged)', async () => {
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: PROJECT_B, directProjectId: PROJECT_C }));
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: PROJECT_B, directProjectId: '' }));
    expect(openedIds()).toEqual([PROJECT_B, PROJECT_B]);
  });

  it('（選択なし）+ 案件ID → the 案件ID; nothing at all → the same refusal and no API call (unchanged)', async () => {
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: '', directProjectId: PROJECT_B }));
    expect(openedIds()).toEqual([PROJECT_B]);
    callApi.mockClear();
    const empty = await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_A, projectId: '', directProjectId: '' }));
    expect(empty).toEqual({ ok: false, message: '案件を選択するか、案件IDを入力してください。' });
    expect(callApi).not.toHaveBeenCalled();
  });

  it('a form without the picker field (old dashboard card forms, other callers): the list wins exactly as before', async () => {
    await selectProjectAction(null, post({ projectId: PROJECT_A, directProjectId: PROJECT_C }));
    await expect(openProjectFromCardAction(post({ projectId: PROJECT_A, directProjectId: PROJECT_C }))).resolves.toBeUndefined();
    expect(openedIds()).toEqual([PROJECT_A, PROJECT_A]);
    expect(redirect.mock.calls).toEqual([['/p/CMP-A'], ['/p/CMP-A'], ['/dashboard']]);
  });

  it('the field only names the drawn-for project: a value that differs from the select does not change the list rule', async () => {
    await selectProjectAction(null, post({ [PICKER_FIELD]: PROJECT_B, projectId: PROJECT_A, directProjectId: PROJECT_C }));
    expect(openedIds()).toEqual([PROJECT_A]);
  });
});

/**
 * p7-polish-accept7 Low-1: every refusal above came while the select was on （選択なし）, so on the
 * refused render the select's value was empty, and a picker that posted "the select's value, or the
 * current project when it is empty" in the hidden field passed. Here the refusal comes while the
 * select names ANOTHER list item: on project A the operator picks B in the list, B cannot be opened
 * (404), the select goes back to A; then only the 案件ID is corrected to C. The hidden field must still
 * name A (the drawn-for project), so the 案件ID wins and C opens.
 */
describe('Low-1: a refusal while the select names another list item, then only the 案件ID corrected', () => {
  const three = [
    { value: PROJECT_A, label: 'CMP-A（合成A）' },
    { value: PROJECT_B, label: 'CMP-B（合成B）' },
    { value: PROJECT_C, label: 'CMP-C（合成C）' }
  ];

  it('current A; B picked in the list is refused (404); the 案件ID alone corrected to C → C opens, the hidden field names A', async () => {
    const refusedId = PROJECT_B;
    callApi.mockImplementation(async (path: string) => (decodeURIComponent(String(path).replace('/api/projects/', '')) === refusedId
      ? { ok: false, status: 404, data: null, error: NOT_FOUND, code: 'PROJECT_NOT_FOUND' }
      : apiAnswer(path)));
    const before = render(null, false, PROJECT_A, three);
    selectNode.value = PROJECT_B;
    idNode.value = '';
    const refusal = await pressSwitch(before);
    expect(refusal).toMatchObject({ ok: false, message: NOT_FOUND });
    expect(redirect).not.toHaveBeenCalled();
    const firstPost = runtime.dispatched[runtime.dispatched.length - 1] as FormData;
    expect(firstPost.get('projectId')).toBe(PROJECT_B);

    render(null, true, PROJECT_A, three);
    const refused = render(refusal, false, PROJECT_A, three);
    // fix 4: the select names the current project again (the effect put it back), the 案件ID is untouched
    expect(selectNode.value).toBe(PROJECT_A);
    expect(idNode.value).toBe('');
    // the hidden field of the refused render still names the drawn-for project, not the refused pick
    expect(hiddenOf(refused).map((e) => [e.props.name, e.props.value])).toEqual([[PICKER_FIELD, PROJECT_A]]);

    idNode.value = PROJECT_C;
    await pressSwitch(refused);
    const posted = runtime.dispatched[runtime.dispatched.length - 1] as FormData;
    expect(posted.get(PICKER_FIELD)).toBe(PROJECT_A);
    expect(posted.get('projectId')).toBe(PROJECT_A);
    expect(posted.get('directProjectId')).toBe(PROJECT_C);
    expect(openedIds()).toEqual([PROJECT_B, PROJECT_C]);
    expect(redirect).toHaveBeenCalledTimes(1);
    expect(redirect).toHaveBeenCalledWith('/p/CMP-C');
    expect(cookiesSet).toEqual([['kanei_web_project', PROJECT_C], ['kanei_web_last_project', 'CMP-C']]);
  });
});
