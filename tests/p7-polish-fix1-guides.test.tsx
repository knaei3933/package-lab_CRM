import { isValidElement, cloneElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 1, review L-2: the viewer and auditor dashboard guide pointed at
 * 「いま起きていること」, a heading no screen draws. Every 「…」 the guide names
 * must be a heading the same role sees on the project dashboard, in the
 * Japanese line and in the Korean line alike (the Korean gloss quotes the
 * Japanese heading, since the headings are Japanese only).
 */
const state = vi.hoisted(() => ({ user: { role: 'viewer' } as { role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => 'p-a',
  loadSession: async () => ({ kind: 'anonymous' }),
  loadSessionUser: async () => state.user,
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('../apps/web/src/lib/my-work.js', () => ({ loadMyWork: async () => ({ rows: [], unreadProjects: [], skippedProjects: 0 }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined }) }));
vi.mock('next/navigation', () => ({ redirect: () => undefined, useRouter: () => ({ replace: () => undefined, refresh: () => undefined }), usePathname: () => '/dashboard' }));

const { screenGuideFor } = await import('../apps/web/src/lib/navigation.js');
const { ProjectOverviewScreen } = await import('../apps/web/src/screens/ProjectOverviewScreen.js');

async function resolve(node: ReactNode): Promise<ReactNode> {
  if (Array.isArray(node)) return Promise.all(node.map(resolve));
  if (!isValidElement(node)) return node;
  const element = node as ReactElement<{ children?: ReactNode }>;
  if (typeof element.type === 'function' && element.type.constructor.name === 'AsyncFunction') {
    return resolve(await (element.type as (props: unknown) => Promise<ReactNode>)(element.props));
  }
  const children = element.props.children;
  if (children === undefined) return element;
  const resolved = await resolve(children);
  return Array.isArray(resolved) ? cloneElement(element, undefined, ...resolved) : cloneElement(element, undefined, resolved);
}

const A = { id: 'p-a', code: 'PRS-A', name: '案件A', status: 'ACTIVE' };
const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, code: null });
const fail = (status: number) => ({ ok: false, status, data: null, error: '失敗しました', code: null });

/** The text of every heading (h1–h3) the dashboard draws for the signed-in role. */
async function dashboardHeadings(role: string): Promise<string[]> {
  state.user = { role };
  const html = renderToStaticMarkup((await resolve(await ProjectOverviewScreen({ projectId: 'p-a', projectCode: 'PRS-A' }))) as ReactElement);
  return [...html.matchAll(/<h[1-3][^>]*>(.*?)<\/h[1-3]>/g)].map((match) => match[1]!.replace(/<[^>]+>/g, ''));
}

const quoted = (text: string) => [...text.matchAll(/「([^」]+)」/g)].map((match) => match[1]!);

beforeEach(() => {
  callApi.mockReset();
  callApi.mockImplementation(async (path: string) => {
    if (String(path) === '/api/projects/p-a') return ok({ project: A });
    if (String(path).includes('/film-supply-orders')) return ok({ orders: [] });
    return fail(403);
  });
});

describe('L-2: the read-only dashboard guide names headings the screen draws', () => {
  it.each(['viewer', 'auditor'] as const)('%s: every 「…」 of the Japanese and the Korean guide line is a dashboard heading', async (role) => {
    const headings = await dashboardHeadings(role);
    const guide = screenGuideFor('/dashboard', role)!;
    const named = [...quoted(guide.doHere), ...quoted(guide.doHereKo)];
    expect(named.length).toBeGreaterThanOrEqual(4);
    for (const name of named) expect(headings, name).toContain(name);
  });

  it.each(['viewer', 'auditor'] as const)('%s: the guide no longer names 「いま起きていること」 (ja) or 「지금 일어나고 있는 일」 (ko)', (role) => {
    const guide = screenGuideFor('/dashboard', role)!;
    expect(guide.doHere).not.toContain('いま起きていること');
    expect(guide.doHereKo).not.toContain('지금 일어나고 있는 일');
  });

  it('the heading 「いま起きていること」 is indeed on no dashboard (the guide pointed at nothing)', async () => {
    for (const role of ['viewer', 'auditor', 'staff', 'admin']) expect(await dashboardHeadings(role)).not.toContain('いま起きていること');
  });

  it('keeps the role-specific second half of each line', () => {
    expect(screenGuideFor('/dashboard', 'viewer')!.doHere).toContain('行は表示だけです。発注の画面は閲覧権限では開けません。');
    expect(screenGuideFor('/dashboard', 'auditor')!.doHere).toContain('発注の画面は開けますが、監査のため記録・変更はできません。');
    expect(screenGuideFor('/dashboard', 'viewer')!.doHereKo).toContain('행은 표시만입니다. 발주 화면은 열람 권한으로 열 수 없습니다.');
    expect(screenGuideFor('/dashboard', 'auditor')!.doHereKo).toContain('발주 화면은 열 수 있지만 감사를 위해 기록·변경은 할 수 없습니다.');
  });
});
