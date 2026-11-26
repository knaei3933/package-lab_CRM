import { isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/b1 s10 review M-1 and L-2. The orders page decides, before any list is
 * read, that a stopped (ARCHIVED) project gets the overview, and it hands the
 * `cursor` query parameter to the list as `filmOrderCursor`. OrdersScreen turns
 * a stopped project into a banner and no order links. These tests go through the
 * real page component and the real OrdersScreen; only the data reads and the
 * route lookup are replaced.
 */
const session = vi.hoisted(() => ({ user: { id: 'user-staff', role: 'staff', displayName: '合成担当' } as { id: string; role: string; displayName?: string | null } | null }));
const loadWorkspaceMock = vi.hoisted(() => vi.fn());
const resolveRoute = vi.hoisted(() => vi.fn());
const overviewCalls = vi.hoisted(() => ({ props: [] as Array<Record<string, unknown>> }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: async () => ({ ok: true, status: 200, error: null, errorKo: null, code: null, failure: null, data: {} })
}));
vi.mock('../apps/web/src/lib/project-data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../apps/web/src/lib/project-data.js')>()),
  loadWorkspace: (...args: unknown[]) => loadWorkspaceMock(...args),
  loadSelectableProjectList: async () => ({ projects: [], error: null })
}));
vi.mock('../apps/web/src/lib/project-route-server.js', () => ({ resolveRouteProject: (...args: unknown[]) => resolveRoute(...args) }));
vi.mock('../apps/web/src/screens/ProjectOverviewScreen.js', () => ({
  ProjectOverviewScreen: (props: Record<string, unknown>) => {
    overviewCalls.props.push(props);
    return <p data-overview-screen="true">overview-screen</p>;
  }
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => ({ get: () => null })
}));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/p/PRJ/orders',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { default: OrdersPage } = await import('../apps/web/src/app/p/[project]/orders/page.js');
const { OrdersScreen } = await import('../apps/web/src/screens/OrdersScreen.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const PROJECT_ID = '01a21130-0000-7000-8000-0000000000a1';
const ORDER_ID = '01a21130-0000-7000-8000-0000000000a2';
const ARCHIVED_BANNER = 'この案件は使用停止中です。';
const PROGRESS_LINK = 'class="progress-code p4w3-target" href="/p/PRJ/o/FSO-ROUTE"';

function orderView() {
  return {
    id: ORDER_ID, code: 'FSO-ROUTE', status: 'DRAFT', sevenPurchaseOrderId: null, lineCount: 0, lines: [],
    detailsHidden: false, statusHidden: false, lastNormalStatus: 'DRAFT',
    paymentTerms: 'undetermined', paymentTermsHidden: false, deliveryDatesRead: true,
    paymentTermsUndetermined: true, createdAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T00:00:00Z'
  };
}
function workspace(status: string) {
  const order = orderView();
  return {
    error: null,
    project: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status },
    labels: { filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] },
    filmOrders: [order], filmOrderPage: [order], filmOrderPagination: { hasMore: false, nextCursor: null }, filmOrderPageError: null,
    fillingOrders: [], sevenPurchaseOrders: [], documents: [], revisions: [], approvalEvents: [],
    deliveries: [], readiness: null, documentVersionsWithheld: false, revisionsWithheld: 0, makerPaperCleanup: {}
  };
}
function openRoute(status: string) {
  resolveRoute.mockResolvedValue({ kind: 'open', project: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', status } });
}

async function renderNode(node: ReactNode): Promise<string> {
  // Resolve the async server components the page returns (the page itself is awaited by the caller).
  let current = node;
  while (isValidElement(current) && typeof current.type === 'function' && current.type.constructor.name === 'AsyncFunction') {
    current = await (current.type as (props: unknown) => Promise<ReactNode>)((current as ReactElement).props);
  }
  return renderToStaticMarkup(
    <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: true, lang: 'ja-ko' }}>{current}</RenderedContextProvider>
  ).replaceAll('<!-- -->', '');
}
const page = (searchParams: Record<string, string | string[] | undefined> = {}) =>
  OrdersPage({ params: Promise.resolve({ project: 'PRJ' }), searchParams: Promise.resolve(searchParams) });

beforeEach(() => {
  loadWorkspaceMock.mockReset();
  resolveRoute.mockReset();
  overviewCalls.props = [];
  session.user = { id: 'user-staff', role: 'staff', displayName: '合成担当' };
});

describe('orders page route (M-1)', () => {
  it('returns the stop overview for an ARCHIVED project before reading any order list', async () => {
    openRoute('ARCHIVED');
    loadWorkspaceMock.mockResolvedValue(workspace('ARCHIVED'));
    const html = await renderNode(await page({ cursor: 'abc' }));
    expect(html).toContain('data-overview-screen="true"');
    expect(overviewCalls.props).toEqual([{ projectId: PROJECT_ID, projectCode: 'PRJ', projectStatus: 'ARCHIVED' }]);
    expect(loadWorkspaceMock).not.toHaveBeenCalled();
    expect(html).not.toContain('FSO-ROUTE');
  });

  it.each(['ACTIVE', 'DRAFT'])('shows the order list, not the overview, for a %s project', async (status) => {
    openRoute(status);
    loadWorkspaceMock.mockResolvedValue(workspace(status));
    const html = await renderNode(await page());
    expect(overviewCalls.props).toHaveLength(0);
    expect(html).not.toContain('data-overview-screen');
    expect(html).toContain('FSO-ROUTE');
  });

  it('passes the cursor query parameter to the list read as filmOrderCursor', async () => {
    openRoute('ACTIVE');
    loadWorkspaceMock.mockResolvedValue(workspace('ACTIVE'));
    await renderNode(await page({ cursor: 'opaque-next-page' }));
    expect(loadWorkspaceMock).toHaveBeenCalledTimes(1);
    expect(loadWorkspaceMock).toHaveBeenCalledWith(PROJECT_ID, { filmOrderCursor: 'opaque-next-page' });
  });

  it.each([
    ['absent', {}],
    ['repeated', { cursor: ['a', 'b'] }]
  ] as const)('reads the first page when the cursor is %s', async (_label, search) => {
    openRoute('ACTIVE');
    loadWorkspaceMock.mockResolvedValue(workspace('ACTIVE'));
    await renderNode(await page(search as Record<string, string | string[]>));
    expect(loadWorkspaceMock).toHaveBeenCalledWith(PROJECT_ID, { filmOrderCursor: null });
  });
});

describe('OrdersScreen for a stopped project (L-2)', () => {
  async function screen(status: string) {
    loadWorkspaceMock.mockResolvedValue(workspace(status));
    return renderNode(await OrdersScreen({ projectId: PROJECT_ID, projectCode: 'PRJ', filmOrderCursor: null } as never));
  }

  it('shows the stop banner and offers no progress link to the order of a stopped project', async () => {
    const stopped = await screen('ARCHIVED');
    expect(stopped).toContain('data-project-archived-banner="true"');
    expect(stopped).toContain(ARCHIVED_BANNER);
    expect(stopped).toContain('FSO-ROUTE');
    expect(stopped).not.toContain(PROGRESS_LINK);
  });

  it('keeps the order link and shows no stop banner for an ACTIVE project', async () => {
    const active = await screen('ACTIVE');
    expect(active).not.toContain('data-project-archived-banner');
    expect(active).not.toContain(ARCHIVED_BANNER);
    expect(active).toContain(PROGRESS_LINK);
  });
});
