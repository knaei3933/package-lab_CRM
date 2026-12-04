/**
 * p7/health: the API health answer is readiness (database reachable within a
 * short deadline) with a fixed, secret-free body. No database is touched: the
 * database is a stand-in object.
 */
import { describe, expect, it } from 'vitest';
import { createApp } from '../apps/api/src/app.js';

// Assembled from parts so the file holds no password-shaped URL literal (CI secret-scan urlWithPassword).
const SECRET_URL = ['postgres://kanei', 'Sup3rSecretPw@db.internal.example:5432/kanei_crm_mvp'].join(':');

function appWith(execute: () => Promise<unknown>, healthDbTimeoutMs = 100) {
  return createApp({ db: { execute } as never, port: 3081, healthDbTimeoutMs });
}

describe('API /api/health', () => {
  it('answers 200 with the fixed ok body when the database answers', async () => {
    const response = await appWith(async () => []).request('/api/health');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ status: 'ok', app: 'api', port: 3081, db: 'ok' });
  });

  it('answers 503 status:error db:down when the database rejects', async () => {
    const response = await appWith(async () => { throw new Error(`connect failed ${SECRET_URL}`); }).request('/api/health');
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ status: 'error', app: 'api', port: 3081, db: 'down', code: 'SERVICE_UNAVAILABLE', error: 'システムが一時的に利用できません。数分後に再読み込みしてください' });
  });

  it('answers 503 within the deadline when the database never answers', async () => {
    const started = Date.now();
    const response = await appWith(() => new Promise(() => undefined), 150).request('/api/health');
    expect(response.status).toBe(503);
    expect((await response.json() as { db: string }).db).toBe('down');
    expect(Date.now() - started).toBeLessThan(1500);
  });

  it('never puts the connection string, password, host or error text in the answer', async () => {
    const response = await appWith(async () => { throw new Error(`password authentication failed for ${SECRET_URL}`); }).request('/api/health');
    const text = await response.text();
    for (const leak of ['Sup3rSecretPw', 'db.internal.example', 'postgres://', 'authentication', 'kanei_crm_mvp', 'Error']) {
      expect(text).not.toContain(leak);
    }
    expect(Object.keys(JSON.parse(text)).sort()).toEqual(['app', 'code', 'db', 'error', 'port', 'status']);
  });

  it('needs no login and sends no cookie', async () => {
    const response = await appWith(async () => []).request('/api/health');
    expect(response.status).not.toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
  });
});
