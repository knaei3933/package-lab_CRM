import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/seven, the web half: the セブン化学 registration on /partners (only while none exists), the link from
 * /projects/new, and /settings/password (the own-password change keeps the person signed in on the API's
 * fresh session). The API is mocked at callApi / fetch; tests/p7-seven-server.test.ts pins the server.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
const cookieSet = vi.hoisted(() => vi.fn());
const sessionToken = vi.hoisted(() => ({ value: 'old-session-token' as string | null }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => sessionToken.value,
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: cookieSet, delete: () => undefined }),
  headers: async () => new Headers()
}));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/partners',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const partners = await import('../apps/web/src/components/PartnerContacts.js');
const partnerActions = await import('../apps/web/src/app/partners/actions.js');
const partnerLib = await import('../apps/web/src/lib/partner-contacts.js');
const { ProjectCreateScreen } = await import('../apps/web/src/components/ProjectCreate.js');
const { IDEMPOTENCY_FIELD } = await import('../apps/web/src/lib/project-context.js');
const passwordActions = await import('../apps/web/src/app/password-actions.js');
const { ownPasswordSessionCookie } = await import('../apps/web/src/lib/own-password.js');
const { OwnPasswordForm } = await import('../apps/web/src/components/OwnPasswordForm.js');
const passwordPage = await import('../apps/web/src/app/settings/password/page.js');

const KEY = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02';
const ID = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10';
const render = (node: ReactNode) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: '', showKorean: false }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const ok = (data: unknown, status = 201) => ({ ok: true, status, data, error: null, errorKo: null, code: null, failure: null });
const fail = (status: number, code: string) => ({ ok: false, status, data: { code }, error: `dictionary text for ${code}`, errorKo: null, code, failure: null });
function form(entries: Record<string, string>, key: string | null = KEY): FormData {
  const data = new FormData();
  if (key) data.set(IDEMPOTENCY_FIELD, key);
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}
const account = (over: Record<string, unknown> = {}) => ({
  id: ID, name: '合成顧客', role: 'end_customer', externalCode: null, contactEmail: null, postalCode: null, address: null,
  phone: null, isActive: true, projectCodes: [], openProjectCount: 0, ...over
});
const screen = (accounts: Array<Record<string, unknown>>) => render(
  <partners.PartnerContactsScreen read={{ kind: 'ok', accounts: accounts.map((row) => partnerLib.partnerAccountOf(row)!) }} history={{ kind: 'ok', events: [] }} />
);

beforeEach(() => {
  callApi.mockReset();
  revalidatePath.mockReset();
  cookieSet.mockReset();
  sessionToken.value = 'old-session-token';
  session.user = { id: 'u-admin', role: 'admin' };
});
afterEach(() => { vi.unstubAllGlobals(); });

describe('/partners: セブン化学 registration', () => {
  it('while no セブン化学 exists, the representative sees the registration (anchor for /projects/new) with the customer fields', () => {
    const out = screen([account()]);
    expect(out).toContain('data-partner-new="seven"');
    expect(out).toContain(`id="${partners.SEVEN_NEW_ANCHOR}"`);
    expect(out).toContain('セブン化学を登録する');
    for (const name of ['name', 'externalCode', 'postalCode', 'address', 'phone']) {
      expect(out.split('data-partner-new="seven"')[1]!.split('data-partner-new="customer"')[0]).toContain(`name="${name}"`);
    }
  });

  it('once a セブン化学 exists — active or stopped — the registration is gone', () => {
    expect(screen([account(), account({ id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c11', role: 'seven', name: '合成セブン' })])).not.toContain('data-partner-new="seven"');
    expect(screen([account({ role: 'seven', isActive: false })])).not.toContain('data-partner-new="seven"');
    expect(screen([account({ role: 'seven' })])).toContain('data-partner-new="customer"');
  });

  it('the action refuses bad values before the API, sends the fields with the form key, and refreshes /partners and /projects/new', async () => {
    for (const entries of [{ name: '' }, { name: 'あ'.repeat(201) }, { name: 'x', externalCode: 'c'.repeat(65) }, { name: 'x', postalCode: '12-345' }, { name: 'x', phone: 'abc' }]) {
      expect((await partnerActions.createSevenAccountAction(null, form(entries))).ok, JSON.stringify(entries)).toBe(false);
    }
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, name: '合成セブン' }));
    const created = await partnerActions.createSevenAccountAction(null, form({ name: '合成セブン', externalCode: '', postalCode: '100-0005', address: '', phone: '' }));
    expect(created).toMatchObject({ ok: true, changedId: ID });
    expect(callApi).toHaveBeenLastCalledWith('/api/partner-accounts/seven', {
      method: 'POST', body: { name: '合成セブン', externalCode: null, postalCode: '100-0005', address: null, phone: null }, idempotencyKey: KEY
    });
    expect(revalidatePath).toHaveBeenCalledWith('/partners');
    expect(revalidatePath).toHaveBeenCalledWith('/projects/new');
  });

  it('a second registration answered 409 SEVEN_ACCOUNT_EXISTS is shown and refreshes the list (the panel then disappears)', async () => {
    callApi.mockResolvedValue(fail(409, 'SEVEN_ACCOUNT_EXISTS'));
    const refused = await partnerActions.createSevenAccountAction(null, form({ name: '合成セブン' }));
    expect(refused).toMatchObject({ ok: false, code: 'SEVEN_ACCOUNT_EXISTS', message: 'dictionary text for SEVEN_ACCOUNT_EXISTS' });
    expect(revalidatePath).toHaveBeenCalledWith('/partners');
  });

  it('the history names the registration', () => {
    expect(partnerLib.PARTNER_HISTORY_LABELS.SEVEN_ACCOUNT_CREATED).toBe('セブン化学を登録');
  });
});

describe('/projects/new without セブン化学', () => {
  it('links to the registration anchor on /partners and draws no form', () => {
    const A = '0193a000-0000-7000-8000-000000000001';
    const C = '0193a000-0000-7000-8000-000000000003';
    const out = render(<ProjectCreateScreen read={{ kind: 'ok', choices: { customers: [{ value: A, label: '顧客' }], sevens: [], makers: [{ value: C, label: 'メーカー' }] } }} />);
    expect(out).toContain(`href="/partners#${partners.SEVEN_NEW_ANCHOR}"`);
    expect(out).toContain('セブン化学を登録');
    expect(out).not.toContain('name="code"');
  });
});

describe('/settings/password', () => {
  const SET_COOKIE = 'kanei_mvp_session=NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123; Path=/; HttpOnly; Expires=Sat, 28 Nov 2026 12:00:00 GMT; SameSite=Lax';
  function stubFetch(status: number, body: unknown, setCookie: string[] = []) {
    const fetchSpy = vi.fn(async () => {
      const headers = new Headers({ 'content-type': 'application/json' });
      for (const cookie of setCookie) headers.append('set-cookie', cookie);
      return new Response(JSON.stringify(body), { status, headers });
    });
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }

  it('reads the API session cookie: value, Secure, Expires; nothing for a missing or malformed one', () => {
    expect(ownPasswordSessionCookie([SET_COOKIE])).toEqual({ value: 'NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123', secure: false, expires: new Date('2026-11-28T12:00:00Z') });
    expect(ownPasswordSessionCookie([`${SET_COOKIE}; Secure`])?.secure).toBe(true);
    expect(ownPasswordSessionCookie(['other=1; Path=/'])).toBeNull();
    expect(ownPasswordSessionCookie(['kanei_mvp_session=a;b; Path=/'])).toBeNull();
    expect(ownPasswordSessionCookie([])).toBeNull();
  });

  it('sends only the current password with the session (no Idempotency-Key), keeps the new session and returns the password once', async () => {
    const fetchSpy = stubFetch(200, { oneTimePassword: 'Abcdefghijklmnopqrstuvwx', revokedSessionCount: 3 }, [SET_COOKIE]);
    const result = await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: 'current-pass' }));
    expect(result).toMatchObject({ ok: true, oneTimePassword: 'Abcdefghijklmnopqrstuvwx', settled: true });
    expect(result.message).toContain('ほかの端末のログイン 2 件を切りました');
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('http://api.test/api/me/password');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ currentPassword: 'current-pass' });
    expect(init.headers.cookie).toBe('kanei_mvp_session=old-session-token');
    expect(Object.keys(init.headers).map((name) => name.toLowerCase())).not.toContain('idempotency-key');
    expect(cookieSet).toHaveBeenCalledWith('kanei_mvp_session', 'NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123', {
      path: '/', httpOnly: true, sameSite: 'lax', secure: false, expires: new Date('2026-11-28T12:00:00Z')
    });
  });

  it('a wrong current password is shown, and the session cookie is not touched', async () => {
    stubFetch(422, { code: 'CURRENT_PASSWORD_INCORRECT', error: 'x' });
    const result = await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: 'wrong' }));
    expect(result).toMatchObject({ ok: false, code: 'CURRENT_PASSWORD_INCORRECT' });
    expect(result.message).toContain('いまのパスワードが正しくありません');
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('the lock answer (429) keeps its code; a 200 without a session cookie is not reported as success', async () => {
    stubFetch(429, { code: 'LOGIN_TEMPORARILY_LOCKED', retryAfterSeconds: 60 });
    expect(await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: 'x' }))).toMatchObject({ ok: false, code: 'LOGIN_TEMPORARILY_LOCKED' });
    stubFetch(200, { oneTimePassword: 'Abcdefghijklmnopqrstuvwx' });
    expect((await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: 'x' }))).ok).toBe(false);
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('an empty field or no session never reaches the API', async () => {
    const fetchSpy = stubFetch(200, {});
    expect((await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: '' }))).ok).toBe(false);
    sessionToken.value = null;
    expect(await passwordActions.changeOwnPasswordAction(null, form({ currentPassword: 'x' }))).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('the screen asks for the current password (masked, current-password) and shows no password before the answer', async () => {
    const out = render(<OwnPasswordForm action={passwordActions.changeOwnPasswordAction} />);
    expect(out).toMatch(/<input[^>]*name="currentPassword"[^>]*type="password"[^>]*autoComplete="current-password"|<input[^>]*type="password"[^>]*name="currentPassword"/i);
    expect(out).not.toContain('data-own-password-new');
    for (const role of ['admin', 'staff', 'viewer', 'auditor']) {
      session.user = { id: `u-${role}`, role };
      const page = render(await passwordPage.default());
      expect(page, role).toContain('パスワードの変更');
      expect(page, role).toContain('data-own-password=""');
    }
  });
});
