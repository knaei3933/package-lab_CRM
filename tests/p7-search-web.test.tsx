import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/search web: the search screen's display, input checks and role-shaped columns.
 * The API's own scoping is proven on a real database in p7-search.test.ts; here the
 * API is a recorded double (callApi), so no global is replaced.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/navigation', () => ({ notFound: () => undefined, redirect: () => undefined, usePathname: () => '/search' }));

const navigation = await import('../apps/web/src/lib/navigation.js');
const { standardTerm } = await import('../apps/web/src/lib/terms.js');
const lib = await import('../apps/web/src/lib/order-search.js');
const { SearchScreen } = await import('../apps/web/src/screens/SearchScreen.js');

const render = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const visible = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, errorKo: null, code: null, failure: null });
const fail = (status: number, code = 'X') => ({ ok: false, status, data: null, error: '検索できません', errorKo: null, code, failure: null });

const STATES = ['DRAFT', 'ON_HOLD', 'CANCELLED'].map((key) => ({ key, label: `ラベル${key}` }));
const CUSTOMER = { id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10', name: '合成顧客A社', role: 'end_customer', externalCode: null, contactEmail: null, postalCode: null, address: null, phone: null, isActive: true, projectCodes: [], openProjectCount: 0 };
const row = (n: number, extra: Record<string, unknown> = {}) => ({
  id: `0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c${String(n).padStart(2, '0')}`,
  code: `FSO-S-${String(n).padStart(3, '0')}`,
  status: 'DRAFT',
  createdAt: '2026-11-01T00:00:00.000Z',
  projectId: '1f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10',
  projectCode: 'S.ALPHA',
  projectName: '合成案件',
  projectStatus: 'ACTIVE',
  ...extra
});

let searchAnswer: unknown;
function serve(answer: unknown) {
  searchAnswer = answer;
  callApi.mockImplementation(async (path: string) => {
    if (path.startsWith('/api/status-labels')) return ok({ filmSupplyOrderStates: STATES });
    if (path.startsWith('/api/partner-accounts')) return ok({ accounts: [CUSTOMER] });
    if (path.startsWith('/api/order-search')) return searchAnswer;
    throw new Error(`unexpected ${path}`);
  });
}
const searchCalls = () => callApi.mock.calls.map((call) => String(call[0])).filter((path) => path.startsWith('/api/order-search'));
const draw = async (role: string, params: Record<string, string> = {}) => {
  session.user = { id: 'u', role };
  return render(await SearchScreen({ params }));
};

beforeEach(() => {
  callApi.mockReset();
  session.user = null;
});

describe('/search screen', () => {
  it('shows the representative the filters including customer, the table with a customer column, and the next page', async () => {
    serve(ok({ orders: [row(1, { customerId: CUSTOMER.id, customerName: CUSTOMER.name }), row(2, { customerName: CUSTOMER.name })], pagination: { hasMore: true, nextCursor: 'abc_-123' } }));
    const html = await draw('admin', { q: 'ALPHA', status: 'DRAFT' });
    expect(html).toContain('name="customerId"');
    expect(html).toContain('合成顧客A社');
    expect(html).toContain('>顧客</th>');
    expect(html).toContain('href="/p/S.ALPHA/o/FSO-S-001"');
    expect(html).toContain('href="/p/S.ALPHA"');
    expect(html).toContain(standardTerm('filmSupplyOrderStates', 'DRAFT')!.ja);
    expect(html).toContain('rel="next"');
    expect(html).toContain('href="/search?q=ALPHA&amp;status=DRAFT&amp;cursor=abc_-123"');
    expect(searchCalls()).toEqual(['/api/order-search?q=ALPHA&status=DRAFT&limit=50']);
  });

  for (const role of ['staff', 'auditor'] as const) {
    it(`shows the ${role} no customer filter or column, even if an answer carried a customer name`, async () => {
      serve(ok({ orders: [row(1, { customerName: '漏れた顧客名', customerId: CUSTOMER.id })], pagination: { hasMore: false, nextCursor: null } }));
      const html = await draw(role);
      expect(html).not.toContain('name="customerId"');
      expect(html).not.toContain('>顧客</th>');
      expect(html).not.toContain('漏れた顧客名');
      expect(callApi.mock.calls.map((call) => String(call[0]))).not.toContain('/api/partner-accounts');
      expect(html).toContain('href="/p/S.ALPHA/o/FSO-S-001"');
    });
  }

  it('gives the viewer the project link but no link to the order screen it cannot open', async () => {
    serve(ok({ orders: [row(1)], pagination: { hasMore: false, nextCursor: null } }));
    const html = await draw('viewer');
    expect(html).toContain('FSO-S-001');
    expect(html).not.toContain('/o/FSO-S-001');
    expect(html).toContain('href="/p/S.ALPHA"');
    expect(html).not.toContain('rel="next"');
  });

  it('says so for zero hits, and tells a filtered zero from an empty system', async () => {
    serve(ok({ orders: [], pagination: { hasMore: false, nextCursor: null } }));
    expect(visible(await draw('admin', { q: 'NOPE' }))).toContain('条件に合う発注はありません');
    expect(visible(await draw('admin'))).toContain('発注はまだありません');
    expect(visible(await draw('staff'))).toContain('担当している案件に、発注はまだありません');
    expect(visible(await draw('admin', { q: 'x', cursor: 'abc' }))).toContain('これより先の発注はありません');
  });

  it('refuses wrong input on the screen and never calls the search', async () => {
    serve(ok({ orders: [], pagination: { hasMore: false, nextCursor: null } }));
    const bad: Array<[string, Record<string, string>, string]> = [
      ['reversed period', { from: '2026-11-02', to: '2026-11-01' }, '終わりより前'],
      ['impossible day', { from: '2026-02-30' }, '実在する日付'],
      ['five-digit year', { to: '10000-01-01' }, '実在する日付'],
      ['unknown state', { status: 'NOPE' }, '状態の指定が正しくありません'],
      ['long code', { q: 'x'.repeat(101) }, '100文字まで'],
      ['bad customer', { customerId: 'nope' }, '顧客の指定が正しくありません'],
      ['bad cursor', { cursor: '***' }, '続きの指定が正しくありません']
    ];
    for (const [name, params, message] of bad) {
      const html = await draw('admin', params);
      expect(html, name).toContain('role="alert"');
      expect(visible(html), name).toContain(message);
    }
    expect(searchCalls()).toEqual([]);
  });

  it('does not send a customer filter for a role that may not use it', async () => {
    serve(ok({ orders: [], pagination: { hasMore: false, nextCursor: null } }));
    const html = await draw('staff', { customerId: CUSTOMER.id });
    expect(visible(html)).toContain('顧客での絞りこみは代表者だけ');
    expect(searchCalls()).toEqual([]);
  });

  it('reports a failed read as a failure, not as zero hits', async () => {
    serve(fail(500));
    const html = visible(await draw('admin', { q: 'A' }));
    expect(html).toContain('検索結果を読み取れませんでした');
    expect(html).not.toContain('条件に合う発注はありません');
  });

  it('tells a refused cursor to search again, not to wait', async () => {
    serve(fail(400, 'INVALID_CURSOR'));
    const html = await draw('admin', { q: 'S', cursor: 'abc_-1' });
    const text = visible(html);
    expect(text).toContain('続きの指定が正しくありません');
    expect(text).toContain('検索をやりなおしてください');
    expect(text).not.toContain('少し待ってから');
    expect(html).toContain('href="/search?q=S"');
    expect(text).not.toContain('条件に合う発注はありません');
    // any other failure keeps the wait-and-retry sentence
    serve(fail(500));
    expect(visible(await draw('admin', { q: 'S' }))).toContain('少し待ってから、もう一度検索してください');
  });

  it('marks the rows of a stopped (ARCHIVED) project 使用停止, and only those', async () => {
    serve(ok({ orders: [row(1, { projectCode: 'S.OLD', projectStatus: 'ARCHIVED' }), row(2)], pagination: { hasMore: false, nextCursor: null } }));
    for (const role of ['admin', 'staff', 'viewer', 'auditor']) {
      const html = await draw(role);
      expect(html.match(/使用停止/g) ?? [], role).toHaveLength(1);
      const archivedCell = html.slice(html.indexOf('S.OLD'), html.indexOf('FSO-S-002'));
      expect(archivedCell, role).toContain('使用停止');
      expect(html.slice(html.indexOf('FSO-S-002')), role).not.toContain('使用停止');
    }
  });

  it('shows the last page with a way back to the first', async () => {
    serve(ok({ orders: [row(9)], pagination: { hasMore: false, nextCursor: null } }));
    const html = await draw('admin', { q: 'S', cursor: 'abc_-1' });
    expect(html).not.toContain('rel="next"');
    expect(html).toContain('href="/search?q=S"');
    expect(searchCalls()).toEqual(['/api/order-search?q=S&cursor=abc_-1&limit=50']);
  });
});

describe('search input helpers', () => {
  const statuses = ['DRAFT', 'ON_HOLD'];
  it('reads the address bar the way the API does', () => {
    expect(lib.parseSearchParams({ q: '  ab  ', from: '2026-11-01' }, 'staff', statuses).filters).toMatchObject({ q: 'ab', from: '2026-11-01' });
    expect(lib.parseSearchParams({ customerId: CUSTOMER.id }, 'admin', statuses).errors).toEqual([]);
    expect(lib.parseSearchParams({ customerId: CUSTOMER.id }, 'viewer', statuses).errors).toHaveLength(1);
    expect(lib.parseSearchParams({ q: ['a', 'b'] }, 'admin', statuses).filters.q).toBe('a');
    expect(lib.parseSearchParams({}, 'admin', statuses).active).toBe(false);
    expect(lib.isRealDay('9999-12-31')).toBe(true);
    expect(lib.isRealDay('10000-01-01')).toBe(false);
    expect(lib.isRealDay('1900-02-29')).toBe(false);
    expect(lib.isRealDay('2000-02-29')).toBe(true);
  });

  it('builds addresses that carry only the set filters', () => {
    expect(lib.searchHref(lib.EMPTY_FILTERS)).toBe('/search');
    expect(lib.searchHref({ ...lib.EMPTY_FILTERS, q: 'a b%' }, 'c1')).toBe('/search?q=a+b%25&cursor=c1');
  });

  it('drops malformed rows from an answer', () => {
    expect(lib.searchRowOf(null)).toBeNull();
    expect(lib.searchRowOf({ id: 'x' })).toBeNull();
    expect(lib.searchRowOf(row(1))?.code).toBe('FSO-S-001');
  });
});

describe('menu', () => {
  it('puts 発注の検索 in every role’s menu', () => {
    for (const role of ['admin', 'staff', 'viewer', 'auditor']) expect(navigation.navHrefsForRole(role)).toContain('/search');
    expect(navigation.SCREEN_GUIDES['/search']).toBeDefined();
  });
});
