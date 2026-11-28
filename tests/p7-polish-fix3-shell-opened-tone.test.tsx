import type { ReactElement, ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 3, review Low-2: fix 2 (L-B) pinned the tone the confirm resolver
 * returns, but not that the form shell hands it to the dialog it opens. The review's
 * mutant B4 (`tone={held ? undefined : dialogDefaults?.options.tone}` in
 * form-feedback.tsx) dropped the tone of every opened dialog with all tests green.
 *
 * Here the shell itself is driven: React's hooks are small stand-ins that keep state
 * by call order across renders (what React does), FeedbackForm is called as a
 * function, a valid submit is run through its onSubmit (which holds the resolver's
 * dialog), and the next render's ConfirmDialog props are read — open, and in the tone
 * the resolver gave, whatever the closed dialog's defaults say. No DOM, no new tool.
 */
const runtime = vi.hoisted(() => ({ slots: [] as unknown[], index: 0 }));
vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  const slot = (init: () => unknown) => {
    const i = runtime.index++;
    if (!(i in runtime.slots)) runtime.slots[i] = init();
    return i;
  };
  return {
    ...actual,
    useState: (initial: unknown) => {
      const i = slot(() => (typeof initial === 'function' ? (initial as () => unknown)() : initial));
      return [runtime.slots[i], (next: unknown) => {
        runtime.slots[i] = typeof next === 'function' ? (next as (prev: unknown) => unknown)(runtime.slots[i]) : next;
      }];
    },
    useRef: (value: unknown) => runtime.slots[slot(() => ({ current: value === undefined ? null : value }))],
    useEffect: () => undefined,
    useMemo: (factory: () => unknown) => factory(),
    useCallback: (callback: unknown) => callback,
    useContext: () => null,
    useId: () => ':r0:',
    startTransition: (scope: () => void) => scope()
  };
});

const { FeedbackForm } = await import('../apps/web/src/components/form-feedback.js');
type ShellProps = Parameters<typeof FeedbackForm>[0];
type Opened = NonNullable<ReturnType<NonNullable<ShellProps['confirm']>>>;
type DialogProps = { open: boolean; tone?: string; title: string; confirmLabel: string; onConfirm: () => void };
type FormProps = { onSubmit: (event: unknown) => void; children: ReactNode[] };

/** An empty, valid form: nothing to normalize, nothing invalid. */
const form = {
  elements: [] as unknown[],
  querySelectorAll: () => [],
  querySelector: () => null,
  reset: () => undefined,
  addEventListener: () => undefined,
  removeEventListener: () => undefined
};

function render(props: Partial<ShellProps>) {
  runtime.index = 0;
  const tree = FeedbackForm({ action: vi.fn(), state: null, pending: false, children: null, ...props } as ShellProps) as ReactElement<FormProps>;
  const dialog = (tree.props.children as ReactNode[]).find(
    (child) => child !== null && typeof child === 'object' && 'props' in child && typeof (child as ReactElement<DialogProps>).props.onConfirm === 'function'
  ) as ReactElement<DialogProps>;
  return { tree, dialog: dialog.props };
}

/** First render, a valid submit (the shell holds the resolver's dialog), second render. */
function openWith(opened: Opened, dialogDefaults?: ShellProps['dialogDefaults']) {
  const props = { confirm: () => opened, dialogDefaults };
  const first = render(props);
  first.tree.props.onSubmit({ preventDefault: vi.fn(), currentTarget: form, nativeEvent: { submitter: null }, target: form });
  return { closed: first.dialog, opened: render(props).dialog };
}

const red: Opened = { options: { title: '止めますか？', body: '止めます。', tone: 'danger' }, summary: [], confirmLabel: '停止する' };
const blue: Opened = { options: { title: '記録しますか？', body: '記録します。' }, summary: [], confirmLabel: '記録する' };

beforeEach(() => {
  runtime.slots = [];
  for (const name of ['Element', 'HTMLElement', 'HTMLInputElement', 'HTMLSelectElement', 'HTMLTextAreaElement', 'RadioNodeList']) vi.stubGlobal(name, class {});
  vi.stubGlobal('FormData', class {
    get() {
      return null;
    }
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Low-2: the dialog a submit opens is drawn in the tone the resolver gave', () => {
  it('a red resolver opens a red dialog, even when the closed dialog has no tone', () => {
    const { closed, opened } = openWith(red, { options: { title: '', body: '' }, confirmLabel: '' });
    expect(closed.open).toBe(false);
    expect(closed.tone).toBeUndefined();
    expect(opened).toMatchObject({ open: true, tone: 'danger', title: '止めますか？', confirmLabel: '停止する' });
  });

  it('a red resolver opens a red dialog without any closed defaults', () => {
    expect(openWith(red).opened).toMatchObject({ open: true, tone: 'danger' });
  });

  it('a blue resolver opens a blue dialog, even when the closed defaults are red', () => {
    const { closed, opened } = openWith(blue, { options: { title: '', body: '', tone: 'danger' }, confirmLabel: '' });
    expect(closed.tone).toBe('danger');
    expect(opened.open).toBe(true);
    expect(opened.tone).toBeUndefined();
    expect(opened.confirmLabel).toBe('記録する');
  });
});
