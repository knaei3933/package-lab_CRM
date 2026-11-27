import { cloneElement, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { buildAuditViewForRole } from '../apps/api/src/audit-view.js';
import type { AuditHistoryRow } from '../apps/api/src/audit-view.js';

/**
 * P7 list: the project screen reads its newest-first page from the order table
 * API, while the wider workspace keeps the existing full list. The old audit
 * replay no longer owns membership, and R05 hides operator-only list links from
 * a viewer without changing the server's own authorization.
 */
const callApi = vi.hoisted(() => vi.fn());
const loadWorkspaceMock = vi.hoisted(() => vi.fn());
const session = vi.hoisted(() => ({ user: { id: 'user-viewer', role: 'viewer', displayName: '合成閲覧者' } as { id: string; role: string; displayName?: string | null } | null }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('../apps/web/src/lib/project-data.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../apps/web/src/lib/project-data.js')>()),
  loadWorkspace: (...args: unknown[]) => loadWorkspaceMock(...args)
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

const { OrdersScreen } = await import('../apps/web/src/screens/OrdersScreen.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const projectData = await import('../apps/web/src/lib/project-data.js');
const actualProjectData = await vi.importActual<typeof import('../apps/web/src/lib/project-data.js')>('../apps/web/src/lib/project-data.js');

const PROJECT_ID = '01a21130-0000-7000-8000-000000000001';
const OLD_ID = '01a21130-0000-7000-8000-000000000002';
const NEW_ID = '01a21130-0000-7000-8000-000000000003';
const PAGE_CURSOR = 'opaque-cursor';

function listRow(id: string, code: string, createdAt: string) {
  return {
    id, code, status: 'DRAFT', lineCount: 0, paymentTerms: 'undetermined',
    paymentTermsEditable: true, attention: [], createdAt, updatedAt: createdAt
  };
}

function linkedListRow(id: string, code: string, createdAt: string, sevenPurchaseOrderId: string | null) {
  return { ...listRow(id, code, createdAt), sevenPurchaseOrderId };
}

function orderView(id: string, code: string, createdAt: string) {
  return {
    id, code, status: 'DRAFT', sevenPurchaseOrderId: null, lineCount: 0, lines: [],
    detailsHidden: false, statusHidden: false, lastNormalStatus: 'DRAFT',
    paymentTerms: 'undetermined', paymentTermsHidden: false, deliveryDatesRead: true,
    paymentTermsUndetermined: true, createdAt, updatedAt: createdAt
  };
}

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

async function renderScreen(cursor: string | null): Promise<string> {
  const tree = await OrdersScreen({ projectId: PROJECT_ID, projectCode: 'PRJ', filmOrderCursor: cursor } as never);
  return renderToStaticMarkup(
    <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: true, lang: 'ja-ko' }}>
      {tree}
    </RenderedContextProvider>
  ).replaceAll('<!-- -->', '');
}

beforeEach(() => {
  callApi.mockReset();
  loadWorkspaceMock.mockReset();
});

describe('P7 project order list', () => {
  it('renders the table-backed newest page, a 44px continuation link, and no operator-only viewer links', async () => {
    loadWorkspaceMock.mockResolvedValue({
      error: null,
      project: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' },
      labels: { filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] },
      filmOrders: [orderView(NEW_ID, 'FSO-NEW', '2026-11-02T00:00:00Z'), orderView(OLD_ID, 'FSO-OLD', '2026-11-01T00:00:00Z')],
      filmOrderPage: [orderView(NEW_ID, 'FSO-NEW', '2026-11-02T00:00:00Z')],
      filmOrderPagination: { hasMore: true, nextCursor: PAGE_CURSOR },
      filmOrderPageError: null,
      fillingOrders: [], sevenPurchaseOrders: [], documents: [], revisions: [], approvalEvents: [],
      deliveries: [], readiness: null, documentVersionsWithheld: false, revisionsWithheld: 0, makerPaperCleanup: {}
    });
    const html = await renderScreen(null);
    expect(html).toContain('FSO-NEW');
    // Progress uses the complete workspace list; the film-order table itself
    // must not contain a row anchor for the page-only omission.
    expect(html).not.toContain(`data-record-id="${OLD_ID}"`);
    expect(html).toContain(`href="/p/PRJ/orders?cursor=${encodeURIComponent(PAGE_CURSOR)}"`);
    expect(html).toContain('続きの発注を読み込む');
    expect(html).toContain('다음 발주 불러오기');
    // R05: the viewer menu keeps メーカー発注 and 納品, not 文書 or 承認.
    expect(html).toContain('href="/p/PRJ/maker-po"');
    expect(html).toContain('href="/p/PRJ/deliveries"');
    expect(html).not.toContain('href="/p/PRJ/documents"');
    expect(html).not.toContain('href="/p/PRJ/approvals"');
  });

  it('renders a table-only linked order as linked for an operator role', async () => {
    const sevenPurchaseOrderId = '01a21130-0000-7000-8000-000000000004';
    session.user = { id: 'user-staff', role: 'staff', displayName: '合成担当' };
    const linked = { ...orderView(NEW_ID, 'FSO-LINKED', '2026-11-02T00:00:00Z'), sevenPurchaseOrderId };
    loadWorkspaceMock.mockResolvedValue({
      error: null,
      project: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' },
      labels: { filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] },
      filmOrders: [linked],
      filmOrderPage: [linked],
      filmOrderPagination: { hasMore: false, nextCursor: null },
      filmOrderPageError: null,
      fillingOrders: [], sevenPurchaseOrders: [{ id: sevenPurchaseOrderId, poNumber: 'ACC-PO-LNK' }],
      documents: [], revisions: [], approvalEvents: [], deliveries: [], readiness: null,
      documentVersionsWithheld: false, revisionsWithheld: 0, makerPaperCleanup: {}
    });
    const html = await renderScreen(null);
    expect(html).toContain('ACC-PO-LNK');
    expect(html).not.toContain('紐付けなし');
    expect(html).not.toContain('作り直し');
  });

  it('builds workspace membership from the order table even when audit replay omits the newest row', async () => {
    session.user = { id: 'user-viewer', role: 'viewer', displayName: '合成閲覧者' };
    const createdAt = '2026-11-01T00:00:01.000Z';
    const oldEvent: AuditHistoryRow = {
      id: '01a21130-0000-7000-8000-000000000010',
      action: 'FILM_SUPPLY_ORDER_CREATED',
      entityType: 'film_supply_order',
      entityId: OLD_ID,
      beforeState: null,
      afterState: { id: OLD_ID, code: 'FSO-OLD', status: 'DRAFT', paymentTerms: 'undetermined', lineCount: 1 },
      occurredAt: new Date(createdAt),
      requestMetadata: { operation: 'film_order:create' },
      actor: { id: 'user-viewer', displayName: '合成担当', role: 'staff' }
    };
    callApi.mockImplementation(async (path: string) => {
      const result = { ok: true, status: 200, error: null, errorKo: null, code: null, failure: null };
      if (path === `/api/projects/${PROJECT_ID}`) {
        return { ...result, data: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' } };
      }
      if (path === '/api/status-labels') {
        return {
          ...result,
          data: {
            filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [],
            fillingDeliveryConfirmationStates: [], approvalOrganizations: []
          }
        };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders?limit=50&order=desc`) {
        return { ...result, data: { orders: [listRow(NEW_ID, 'FSO-NEW', '2026-11-01T00:00:02.000Z')], count: 1, pagination: { hasMore: false, nextCursor: null } } };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders`) {
        return {
          ...result,
          data: {
            orders: [listRow(NEW_ID, 'FSO-NEW', '2026-11-01T00:00:02.000Z'), listRow(OLD_ID, 'FSO-OLD', createdAt)],
            count: 2,
            pagination: { hasMore: false, nextCursor: null }
          }
        };
      }
      const url = new URL(path, 'http://x');
      if (url.pathname === `/api/projects/${PROJECT_ID}/audit-history` || url.pathname === `/api/projects/${PROJECT_ID}/records`) {
        const entityType = url.searchParams.get('entityType');
        const rows = entityType === 'film_supply_order' || url.pathname.endsWith('/records') ? [oldEvent] : [];
        return { ...result, data: { events: JSON.parse(JSON.stringify(buildAuditViewForRole('viewer', rows))) } };
      }
      return { ...result, data: {} };
    });

    const workspace = await actualProjectData.loadWorkspace(PROJECT_ID);
    expect(workspace.error).toBeNull();
    expect(workspace.filmOrders.map((order) => order.id)).toEqual([NEW_ID, OLD_ID]);
    expect(workspace.filmOrderPage.map((order) => order.id)).toEqual([NEW_ID]);
    // The newest row has no audit event: only the table-backed seed can carry
    // the viewer's detail-hiding flag.
    expect(workspace.filmOrders[0]).toMatchObject({ code: 'FSO-NEW', detailsHidden: true });
    expect(workspace.filmOrders[1]).toMatchObject({ code: 'FSO-OLD', status: 'DRAFT', statusHidden: false, detailsHidden: true });
  });

  it('falls back to the complete legacy answer when only the page read fails', async () => {
    session.user = { id: 'user-viewer', role: 'viewer', displayName: '合成閲覧者' };
    const createdAt = '2026-11-01T00:00:01.000Z';
    callApi.mockImplementation(async (path: string) => {
      const result = { ok: true, status: 200, error: null, errorKo: null, code: null, failure: null };
      if (path === `/api/projects/${PROJECT_ID}`) {
        return { ...result, data: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' } };
      }
      if (path === '/api/status-labels') {
        return {
          ...result,
          data: {
            filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [],
            fillingDeliveryConfirmationStates: [], approvalOrganizations: []
          }
        };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders?limit=50&order=desc`) {
        return { ...result, ok: false, status: 503, data: null, error: 'システムに接続できません', failure: 'unreachable' };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders`) {
        return {
          ...result,
          data: { orders: [listRow(NEW_ID, 'FSO-NEW', createdAt), listRow(OLD_ID, 'FSO-OLD', createdAt)], count: 2, pagination: { hasMore: false, nextCursor: null } }
        };
      }
      const url = new URL(path, 'http://x');
      if (url.pathname === `/api/projects/${PROJECT_ID}/audit-history` || url.pathname === `/api/projects/${PROJECT_ID}/records`) return { ...result, data: { events: [] } };
      return { ...result, data: {} };
    });

    const workspace = await actualProjectData.loadWorkspace(PROJECT_ID);
    expect(workspace.error).toBeNull();
    expect(workspace.filmOrders.map((order) => order.id)).toEqual([NEW_ID, OLD_ID]);
    expect(workspace.filmOrderPage.map((order) => order.id)).toEqual([NEW_ID, OLD_ID]);
    expect(workspace.filmOrderPage).toBe(workspace.filmOrders);
  });

  it('keeps the linked order identity when audit replay never saw the row', async () => {
    const sevenPurchaseOrderId = '01a21130-0000-7000-8000-000000000005';
    session.user = { id: 'user-staff', role: 'staff', displayName: '合成担当' };
    const linkedAt = '2026-11-01T00:00:03.000Z';
    callApi.mockImplementation(async (path: string) => {
      const result = { ok: true, status: 200, error: null, errorKo: null, code: null, failure: null };
      if (path === `/api/projects/${PROJECT_ID}`) {
        return { ...result, data: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' } };
      }
      if (path === '/api/status-labels') {
        return {
          ...result,
          data: {
            filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [],
            fillingDeliveryConfirmationStates: [], approvalOrganizations: []
          }
        };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders?limit=50&order=desc`) {
        return {
          ...result,
          data: {
            orders: [linkedListRow(NEW_ID, 'FSO-LINKED', linkedAt, sevenPurchaseOrderId)],
            count: 1,
            pagination: { hasMore: false, nextCursor: null }
          }
        };
      }
      if (path === `/api/projects/${PROJECT_ID}/film-supply-orders`) {
        return {
          ...result,
          data: {
            orders: [linkedListRow(NEW_ID, 'FSO-LINKED', linkedAt, sevenPurchaseOrderId)],
            count: 1,
            pagination: { hasMore: false, nextCursor: null }
          }
        };
      }
      const url = new URL(path, 'http://x');
      if (url.pathname === `/api/projects/${PROJECT_ID}/audit-history` || url.pathname === `/api/projects/${PROJECT_ID}/records`) return { ...result, data: { events: [] } };
      return { ...result, data: {} };
    });

    const workspace = await actualProjectData.loadWorkspace(PROJECT_ID);
    expect(workspace.filmOrderPage[0]).toMatchObject({
      id: NEW_ID,
      sevenPurchaseOrderId,
      detailsHidden: false,
      statusHidden: false
    });
  });
});
