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

  it('fix 2 (H-1): a well-formed foreign Host is never the redirect target — the server\'s own origin is used', async () => {
    vi.stubGlobal('fetch', me('staff'));
    for (const host of ['attacker.example:9443', 'attacker.example', 'localhost.attacker.example', 'p8pg.localhost.attacker.example:3152', '10.0.0.5:3152', 'crm.example.jp.attacker.example']) {
      const response = await middleware(request('/partners?q=x', { host }));
      expect(response.status, host).toBe(307);
      expect(new URL(response.headers.get('location')!).host, host).toBe('localhost:3152');
    }
  });

  it('fix 2 (H-1): a host listed in WEB_ALLOWED_ORIGINS gets that origin (its own scheme); local development hosts are kept', async () => {
    vi.stubGlobal('fetch', me('auditor'));
    vi.stubEnv('WEB_ALLOWED_ORIGINS', ' https://crm.example.jp , not a url, https://second.example.jp:8443');
    try {
      expect((await middleware(request('/partners?q=x', { host: 'crm.example.jp' }))).headers.get('location')).toBe('https://crm.example.jp/partners');
      expect((await middleware(request('/partners?q=x', { host: 'Second.Example.JP:8443' }))).headers.get('location')).toBe('https://second.example.jp:8443/partners');
      expect((await middleware(request('/partners?q=x', { host: 'crm.example.jp:9443' }))).headers.get('location')).toBe('http://localhost:3152/partners');
    } finally {
      vi.unstubAllEnvs();
    }
    for (const [host, expected] of [['localhost:3152', 'http://localhost:3152/partners'], ['127.0.0.1:3152', 'http://127.0.0.1:3152/partners'], ['[::1]:3152', 'http://[::1]:3152/partners'], ['p8pg.localhost:3152', 'http://p8pg.localhost:3152/partners']] as const) {
      expect((await middleware(request('/partners?q=x', { host }))).headers.get('location'), host).toBe(expected);
    }
  });

  it('fix 2 (H-1): with WEB_ALLOWED_ORIGINS unset, only local hosts are kept (redirectBaseFor)', async () => {
    const { redirectBaseFor } = await import('../apps/web/src/lib/partners-query-guard.js');
    const server = new URL('http://localhost:3152/partners?q=x');
    expect(redirectBaseFor('attacker.example:9443', server, {})).toBe('http://localhost:3152');
    expect(redirectBaseFor(null, server, {})).toBe('http://localhost:3152');
    expect(redirectBaseFor('p8pg.localhost:3152', server, {})).toBe('http://p8pg.localhost:3152');
    expect(redirectBaseFor('crm.example.jp', server, { WEB_ALLOWED_ORIGINS: 'javascript:alert(1)' })).toBe('http://localhost:3152');
  });

  it('fix 3 (H-2): in production only WEB_ALLOWED_ORIGINS is kept — no local host becomes the Location; in development the local hosts stay', async () => {
    const { redirectBaseFor } = await import('../apps/web/src/lib/partners-query-guard.js');
    const server = new URL('http://10.0.0.9:3000/partners?q=x');
    const production = { NODE_ENV: 'production', WEB_ALLOWED_ORIGINS: 'https://crm.example.jp' };
    for (const host of ['evil.localhost:9443', 'localhost:3152', '127.0.0.1:3152', '[::1]:3152', 'p8pg.localhost:3152', 'attacker.example:9443']) {
      expect(redirectBaseFor(host, server, production), host).toBe('http://10.0.0.9:3000');
      expect(redirectBaseFor(host, server, { NODE_ENV: 'production' }), `${host} unset`).toBe('http://10.0.0.9:3000');
    }
    expect(redirectBaseFor('crm.example.jp', server, production)).toBe('https://crm.example.jp');
    const development = { NODE_ENV: 'development', WEB_ALLOWED_ORIGINS: 'https://crm.example.jp' };
    expect(redirectBaseFor('evil.localhost:9443', server, development)).toBe('http://evil.localhost:9443');
    expect(redirectBaseFor('localhost:3152', server, development)).toBe('http://localhost:3152');
    expect(redirectBaseFor('crm.example.jp', server, development)).toBe('https://crm.example.jp');
    expect(redirectBaseFor('attacker.example:9443', server, development)).toBe('http://10.0.0.9:3000');
  });

  it('fix 3 (H-2): the middleware itself, with NODE_ENV=production, sends a *.localhost Host to the server\'s own origin', async () => {
    vi.stubGlobal('fetch', me('staff'));
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const response = await middleware(request('/partners?q=x', { host: 'evil.localhost:9443' }));
      expect(response.headers.get('location')).toBe('http://localhost:3152/partners');
      const own = await middleware(request('/partners?q=x', { host: 'p8pg.localhost:3152' }));
      expect(own.headers.get('location')).toBe('http://localhost:3152/partners');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('the representative passes through (no redirect), as does a non-/partners page', async () => {
    vi.stubGlobal('fetch', me('admin'));
    expect((await middleware(request('/partners?q=x'))).headers.get('location')).toBeNull();
    vi.stubGlobal('fetch', me('staff'));
    expect((await middleware(request('/search?q=x'))).headers.get('location')).toBeNull();
  });
});
