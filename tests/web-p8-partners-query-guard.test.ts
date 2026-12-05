import { afterEach, describe, expect, it, vi } from 'vitest';
const { NextRequest } = await import('next/server.js');

/**
 * p8/partners-paging fix 1 (review M-1): the middleware decides, before Next renders anything, that /partners keeps
 * a query only for the representative. A page-level redirect is too late (Next has already written the request URL
 * into the HTML router state and the Flight payload it sends with the 307 — seen on the real server, logs
 * 29-redirect-check.log). /api/me is mocked at fetch; everything else is the real middleware and guard.
 */
const { partnersQueryRedirect } = await import('../apps/web/src/lib/partners-query-guard.js');
const { middleware } = await import('../apps/web/src/middleware.js');

const ADDRESS = '丸の内9-9-9';
const request = (path: string, { cookie = 'tok', host = 'p8pg.localhost:3152' }: { cookie?: string | null; host?: string } = {}) => new NextRequest(
  new URL(path, 'http://localhost:3152'),
  { headers: { host, ...(cookie ? { cookie: `kanei_mvp_session=${cookie}` } : {}) } }
);
const me = (role: string | null, status = 200) => vi.fn(async () => new Response(role ? JSON.stringify({ id: 'u', role }) : '{}', { status }));

afterEach(() => { vi.unstubAllGlobals(); });

describe('partnersQueryRedirect (M-1)', () => {
  it.each(['staff', 'viewer', 'auditor'])('%s with any query on /partners goes to the bare /partners', async (role) => {
    for (const query of [`?q=${encodeURIComponent(ADDRESS)}`, '?sort=code', '?cursor=abc', '?page=2', '?anything', `?q=${encodeURIComponent(ADDRESS)}&_rsc=1`]) {
      const fetchImpl = me(role);
      expect(await partnersQueryRedirect(request(`/partners${query}`), { apiBaseUrl: 'http://api.test', fetchImpl }), query).toBe('/partners');
      expect(fetchImpl).toHaveBeenCalledWith('http://api.test/api/me', expect.objectContaining({ headers: { cookie: 'kanei_mvp_session=tok' } }));
    }
  });

  it('the representative keeps the query', async () => {
    expect(await partnersQueryRedirect(request(`/partners?q=${encodeURIComponent('合成')}&sort=code&cursor=abc`), { fetchImpl: me('admin') })).toBeNull();
  });

  it('fails closed: no session (no /api/me call), an expired session, an API error or an unreachable API drop the query', async () => {
    const none = me('admin');
    expect(await partnersQueryRedirect(request('/partners?q=x', { cookie: null }), { fetchImpl: none })).toBe('/partners');
    expect(none).not.toHaveBeenCalled();
    expect(await partnersQueryRedirect(request('/partners?q=x'), { fetchImpl: me(null, 401) })).toBe('/partners');
    expect(await partnersQueryRedirect(request('/partners?q=x'), { fetchImpl: me('admin', 503) })).toBe('/partners');
    expect(await partnersQueryRedirect(request('/partners?q=x'), { fetchImpl: vi.fn(async () => { throw new Error('ECONNREFUSED'); }) })).toBe('/partners');
    expect(await partnersQueryRedirect(request('/partners?q=x'), { fetchImpl: vi.fn(async () => new Response('not json', { status: 200 })) })).toBe('/partners');
  });

  it('leaves alone: /partners without a query, Next\'s own _rsc key alone, and every other path (no /api/me call)', async () => {
    const fetchImpl = me('staff');
    for (const path of ['/partners', '/partners?_rsc=abc', '/makers?q=x', '/partnersx?q=x', '/p/PRJ/history?cursor=x', '/search?q=x']) {
      expect(await partnersQueryRedirect(request(path), { fetchImpl }), path).toBeNull();
    }
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(await partnersQueryRedirect(request('/partners/?q=x'), { fetchImpl: me('viewer') })).toBe('/partners');
  });
});

describe('middleware (M-1): the 307 itself carries no query and stays on the browser\'s host', () => {
  it('staff: 307 to http://<the request host>/partners, an empty body, private no-store', async () => {
    vi.stubGlobal('fetch', me('staff'));
    const response = await middleware(request(`/partners?q=${encodeURIComponent(ADDRESS)}&sort=code&page=2`));
    expect(response.status).toBe(307);
    expect(response.headers.get('location')).toBe('http://p8pg.localhost:3152/partners');
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    const body = await response.text();
    expect(body).not.toContain(ADDRESS);
    expect(body).not.toContain(encodeURIComponent(ADDRESS));
  });

  it('a Host header that is not a plain host[:port] is not echoed into Location', async () => {
    vi.stubGlobal('fetch', me('viewer'));
    const response = await middleware(request('/partners?q=x', { host: 'evil.example/@x' }));
    expect(response.headers.get('location')).toBe('http://localhost:3152/partners');
  });

  it('the representative passes through (no redirect), as does a non-/partners page', async () => {
    vi.stubGlobal('fetch', me('admin'));
    expect((await middleware(request('/partners?q=x'))).headers.get('location')).toBeNull();
    vi.stubGlobal('fetch', me('staff'));
    expect((await middleware(request('/search?q=x'))).headers.get('location')).toBeNull();
  });
});
