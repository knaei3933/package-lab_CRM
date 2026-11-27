import { cloneElement, isValidElement } from 'react';
import type { ReactElement, ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P7 csv (web): the relay passes the API's file through untouched with only the session cookie
 * going up, a refusal comes back to the order list as a notice, and the order list shows the
 * ledger button to every role but the audit-record form only to the representative.
 */
const session = vi.hoisted(() => ({ user: { id: 'u', role: 'admin', displayName: '合成' } as { id: string; role: string; displayName?: string | null } | null, token: 'tok-csv' as string | null }));
const loadWorkspaceMock = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => session.token,
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: async () => ({ ok: true, status: 200, data: { projects: [], tasks: [] }, error: null })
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

const originalFetch = globalThis.fetch;
const PROJECT_ID = '01a21130-0000-7000-8000-000000000001';
const BOM_CSV = '﻿a,b\r\n1,2\r\n';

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

async function renderScreen(role: string, exportNotice: string | null = null): Promise<string> {
  session.user = { id: 'u', role, displayName: '合成' };
  loadWorkspaceMock.mockResolvedValue({
    error: null,
    project: { id: PROJECT_ID, code: 'PRJ', name: '合成案件', route: 'F1', status: 'ACTIVE' },
    labels: { filmSupplyOrderStates: [], makerPurchaseOrderStatuses: [], commissionReadinessStates: [], fillingDeliveryConfirmationStates: [], approvalOrganizations: [] },
    filmOrders: [], filmOrderPage: [], filmOrderPagination: { hasMore: false, nextCursor: null }, filmOrderPageError: null,
    fillingOrders: [], sevenPurchaseOrders: [], documents: [], revisions: [], approvalEvents: [],
    deliveries: [], readiness: null, documentVersionsWithheld: false, revisionsWithheld: 0, makerPaperCleanup: {}
  });
  const tree = await OrdersScreen({ projectId: PROJECT_ID, projectCode: 'PRJ', exportNotice } as never);
  return renderToStaticMarkup(
    <RenderedContextProvider value={{ projectId: PROJECT_ID, showKorean: true, lang: 'ja-ko' }}>{tree}</RenderedContextProvider>
  ).replaceAll('<!-- -->', '');
}

describe('web csv: the order list buttons', () => {
  it.each(['admin', 'staff', 'viewer', 'auditor'])('%s sees the ledger link to the same-origin relay (plain link, no prefetch)', async (role) => {
    const html = await renderScreen(role);
    expect(html).toContain(`href="/api/exports/film-supply-orders?projectId=${PROJECT_ID}&amp;code=PRJ"`);
  });

  it('shows the audit-record form to the representative only', async () => {
    const admin = await renderScreen('admin');
    expect(admin).toContain('action="/api/exports/audit-events"');
    expect(admin).toContain(`name="projectId" value="${PROJECT_ID}"`);
    for (const role of ['staff', 'viewer', 'auditor']) {
      const html = await renderScreen(role);
      expect(html).not.toContain('/api/exports/audit-events');
      expect(html).not.toContain('監査記録をCSV');
    }
  });

  it('item 6: says on the screen that one export lasts at most 15 minutes', async () => {
    for (const role of ['admin', 'staff']) expect(await renderScreen(role)).toContain('最長 15 分で打ち切られます');
  });

  it('Low-6: shows two different notices for an export of your own that is still running and for a busy system', async () => {
    const own = await renderScreen('admin', 'busy_own');
    const busy = await renderScreen('admin', 'busy');
    expect(own).toContain('すでに書き出し中です');
    expect(busy).toContain('混み合っています');
    expect(own).not.toContain('混み合っています');
    expect(busy).not.toContain('すでに書き出し中です');
  });

  it('shows the refusal notice written by the relay and ignores anything else', async () => {
    expect(await renderScreen('admin', 'too_large')).toContain('上限をこえています');
    expect(await renderScreen('admin', '<b>x</b>')).not.toContain('<b>x</b>');
  });
});

describe('web csv: the relay', () => {
  const calls: Array<{ url: string; headers: Record<string, string>; redirect: RequestRedirect | undefined }> = [];
  async function relay(kind: string, query: string, upstream: () => Response, headers: Record<string, string> = {}) {
    calls.length = 0;
    // stubGlobal + unstubAllGlobals (afterEach below): a replaced fetch must never outlive this file
    // (the suite runs every file in one process; a leaked stub broke web-ui-batch-f-login-parity).
    vi.stubGlobal('fetch', (async (url: string, request: RequestInit) => {
      calls.push({ url: String(url), headers: { ...(request.headers as Record<string, string>) }, redirect: request.redirect });
      return upstream();
    }) as typeof fetch);
    const { GET } = await import('../apps/web/src/app/api/exports/[kind]/route.js');
    return GET(new Request(`http://web/api/exports/${kind}?${query}`, { headers: { 'sec-fetch-site': 'same-origin', ...headers } }), { params: Promise.resolve({ kind }) });
  }
  const base = `projectId=${PROJECT_ID}&code=PRJ`;

  beforeEach(() => { session.token = 'tok-csv'; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('passes the file through with BOM bytes intact, the API file name, no-store, and only the session cookie going up', async () => {
    const response = await relay('film-supply-orders', `${base}&status=DRAFT&evil=1`, () => new Response(BOM_CSV, {
      status: 200,
      headers: { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="film-supply-orders_PRJ_20261127.csv"' }
    }));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="film-supply-orders_PRJ_20261127.csv"');
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('content-type')).toBe('text/csv; charset=utf-8');
    expect(new TextDecoder('utf-8', { ignoreBOM: true }).decode(await response.arrayBuffer())).toBe(BOM_CSV);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(`http://api.test/api/projects/${PROJECT_ID}/exports/film-supply-orders.csv?status=DRAFT`);
    expect(calls[0]!.headers).toEqual({ cookie: 'kanei_mvp_session=tok-csv' });
  });

  it('turns every refusal into a redirect to the order list with a reason, never a raw JSON page', async () => {
    const tooLarge = await relay('audit-events', base, () => Response.json({ code: 'EXPORT_TOO_LARGE', limit: 5, rowCount: 6 }, { status: 422 }));
    expect(tooLarge.status).toBe(303);
    expect(tooLarge.headers.get('location')).toBe('/p/PRJ/orders?export=too_large');
    const forbidden = await relay('audit-events', base, () => Response.json({ code: 'FORBIDDEN' }, { status: 403 }));
    expect(forbidden.headers.get('location')).toBe('/p/PRJ/orders?export=forbidden');
    const own = await relay('audit-events', base, () => Response.json({ code: 'EXPORT_ALREADY_RUNNING' }, { status: 429 }));
    expect(own.headers.get('location')).toBe('/p/PRJ/orders?export=busy_own');
    const crowded = await relay('audit-events', base, () => Response.json({ code: 'TOO_MANY_REQUESTS' }, { status: 429 }));
    expect(crowded.headers.get('location')).toBe('/p/PRJ/orders?export=busy');
    const down = await relay('audit-events', base, () => { throw new Error('down'); });
    expect(down.headers.get('location')).toBe('/p/PRJ/orders?export=unavailable');
  });

  it('does not call the API for a cross-site request, a missing session, an unknown kind or a bad project', async () => {
    const crossSite = await relay('audit-events', base, () => new Response('x'), { 'sec-fetch-site': 'cross-site' });
    expect(crossSite.headers.get('location')).toContain('export=invalid');
    session.token = null;
    const anonymous = await relay('audit-events', base, () => new Response('x'));
    expect(anonymous.headers.get('location')).toContain('export=login');
    session.token = 'tok-csv';
    const unknown = await relay('users', base, () => new Response('x'));
    expect(unknown.headers.get('location')).toContain('export=invalid');
    const badProject = await relay('audit-events', 'projectId=../x&code=PRJ', () => new Response('x'));
    expect(badProject.headers.get('location')).toContain('export=invalid');
    expect(calls).toHaveLength(0);
  });

  it('W2: never follows an upstream redirect (the session cookie must not travel on)', async () => {
    await relay('film-supply-orders', base, () => new Response(BOM_CSV, { status: 200, headers: { 'content-disposition': 'attachment; filename="a.csv"' } }));
    expect(calls[0]!.redirect).toBe('manual');
  });

  it('W1: a file that is not marked as an attachment by the API is made one', async () => {
    const response = await relay('film-supply-orders', base, () => new Response(BOM_CSV, { status: 200, headers: { 'content-disposition': 'inline' } }));
    expect(response.headers.get('content-disposition')).toBe('attachment; filename="export.csv"');
    const missing = await relay('film-supply-orders', base, () => new Response(BOM_CSV, { status: 200 }));
    expect(missing.headers.get('content-disposition')).toBe('attachment; filename="export.csv"');
  });

  it('L-3: same-site and header-less requests are decided by Origin, then Referer; same-origin and typed addresses pass', async () => {
    const ok = () => new Response(BOM_CSV, { status: 200, headers: { 'content-disposition': 'attachment; filename="a.csv"' } });
    const refused = async (headers: Record<string, string>) => {
      const response = await relay('audit-events', base, ok, headers);
      return response.status === 303 && calls.length === 0;
    };
    expect((await relay('audit-events', base, ok, { 'sec-fetch-site': 'same-site', origin: 'http://web' })).status).toBe(200);
    expect((await relay('audit-events', base, ok, { 'sec-fetch-site': 'none' })).status).toBe(200);
    expect(await refused({ 'sec-fetch-site': 'same-site' })).toBe(true);
    expect(await refused({ 'sec-fetch-site': 'same-site', origin: 'http://evil.example' })).toBe(true);
    // a request without Sec-Fetch-Site (older browser)
    const bare = async (headers: Record<string, string>) => {
      calls.length = 0;
      vi.stubGlobal('fetch', (async () => ok()) as typeof fetch);
      const { GET } = await import('../apps/web/src/app/api/exports/[kind]/route.js');
      return GET(new Request(`http://web/api/exports/audit-events?${base}`, { headers }), { params: Promise.resolve({ kind: 'audit-events' }) });
    };
    expect((await bare({ referer: 'http://web/p/PRJ/orders' })).status).toBe(200);
    expect((await bare({ origin: 'http://web' })).status).toBe(200);
    expect((await bare({ origin: 'http://evil.example', referer: 'http://web/' })).status).toBe(303);
    expect((await bare({})).status).toBe(303);
  });

  it('M-1: leaves the real fetch behind (a leaked stub broke web-ui-batch-f-login-parity)', () => {
    expect(globalThis.fetch).toBe(originalFetch);
  });
});
