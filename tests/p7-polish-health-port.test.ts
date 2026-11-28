import { afterEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish D12: the web /api/health answers the port it listens on. `next start -p N`
 * stores N in process.env.PORT before any route runs; WEB_PORT is what the package
 * script and the Dockerfile pass to `-p`. The answer keeps its shape
 * ({ status, app, port }) that the compose check and the cutover runbook read.
 */
afterEach(() => {
  vi.unstubAllEnvs();
});

async function answer() {
  const route = await import('../apps/web/src/app/api/health/route.js');
  const response = route.GET();
  return { status: response.status, body: await response.json() as Record<string, unknown>, route };
}

describe('D12: web /api/health port', () => {
  it('answers the port Next is listening on (PORT), with the same three fields', async () => {
    vi.stubEnv('PORT', '3611');
    vi.stubEnv('WEB_PORT', '3080');
    const { status, body } = await answer();
    expect(status).toBe(200);
    expect(body).toEqual({ status: 'ok', app: 'web', port: 3611 });
  });

  it('falls back to WEB_PORT, then to 3080 (the package script default)', async () => {
    vi.stubEnv('PORT', undefined);
    vi.stubEnv('WEB_PORT', '3615');
    expect((await answer()).body).toEqual({ status: 'ok', app: 'web', port: 3615 });
    vi.stubEnv('WEB_PORT', undefined);
    expect((await answer()).body).toEqual({ status: 'ok', app: 'web', port: 3080 });
  });

  it('never answers a value that is not a TCP port', async () => {
    for (const bad of ['', 'abc', '0', '-1', '65536', '3611x', '1e3', ' 3611', '3611.5']) {
      vi.stubEnv('PORT', bad);
      vi.stubEnv('WEB_PORT', undefined);
      expect((await answer()).body, JSON.stringify(bad)).toEqual({ status: 'ok', app: 'web', port: 3080 });
    }
    vi.stubEnv('PORT', '65535');
    expect((await answer()).body.port).toBe(65535);
  });

  it('is read per request, not frozen at build time', async () => {
    const { route } = await answer();
    expect((route as { dynamic?: unknown }).dynamic).toBe('force-dynamic');
  });
});
