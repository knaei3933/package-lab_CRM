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
const dashboard = await import('../apps/web/src/lib/dashboard.js');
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

  it('fix2 N-1: a 409 for a soft-deleted セブン化学 name says so on the screen (ja and ko), not "already registered / check the list"', async () => {
    const { describeApiFailure } = await import('../apps/web/src/lib/error-dictionary.js');
    const { FormResult } = await import('../apps/web/src/components/form-feedback.js');
    // What lib/api answers for the API's 409: the dictionary text of the code (not the API's own sentence).
    const dict = describeApiFailure({ status: 409, code: 'PARTNER_ACCOUNT_DUPLICATE', apiMessage: '同じ名前のセブン化学が過去に登録され、削除されています。別の名前で登録してください' });
    const answer = (field: string) => ({
      ok: false, status: 409, data: { code: 'PARTNER_ACCOUNT_DUPLICATE', field, error: 'api text' },
      error: dict.message, errorKo: dict.messageKo, code: 'PARTNER_ACCOUNT_DUPLICATE', failure: null
    });
    callApi.mockResolvedValue(answer('name'));
    const refused = await partnerActions.createSevenAccountAction(null, form({ name: '合成セブン' }));
    expect(refused).toMatchObject({ ok: false, code: 'PARTNER_ACCOUNT_DUPLICATE', settled: true });
    expect(refused.message).toContain('削除されています');
    expect(refused.message).not.toContain('顧客');
    expect(refused.message).not.toContain('一覧で確認');
    expect(refused.messageKo).toContain('삭제되었습니다');
    const drawn = (showKorean: boolean) => renderToStaticMarkup(
      <RenderedContextProvider value={{ projectId: '', showKorean }}><FormResult state={refused} /></RenderedContextProvider>
    );
    expect(drawn(false)).toContain('削除されています');
    expect(drawn(true)).toContain('삭제되었습니다');
    // The other 409 of the same code (a used 取引先コード) keeps the dictionary text.
    callApi.mockResolvedValue(answer('externalCode'));
    const code = await partnerActions.createSevenAccountAction(null, form({ name: '合成セブン', externalCode: 'C-1' }));
    expect(code.message).toBe(dict.message);
    expect(code.messageKo).toBe(dict.messageKo);
  });

  it('the history names the registration', () => {
    expect(partnerLib.PARTNER_HISTORY_LABELS.SEVEN_ACCOUNT_CREATED).toBe('セブン化学を登録');
  });

  it('the dashboard names the registration (p7/lowfix, p7-stack2-accept1 Low-3)', () => {
    expect(dashboard.ACTION_LABELS.SEVEN_ACCOUNT_CREATED).toBe('セブン化学を登録');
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

describe('/settings/password (two steps)', () => {
  const SET_COOKIE = 'kanei_mvp_session=NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123; Path=/; HttpOnly; Expires=Sat, 28 Nov 2026 12:00:00 GMT; SameSite=Lax';
  const TICKET = 'v1.user.1.nonce.tag.signature';
  function stubFetch(status: number, body: unknown, setCookie: string[] = []) {
    const fetchSpy = vi.fn(async () => {
      const headers = new Headers({ 'content-type': 'application/json' });
      for (const cookie of setCookie) headers.append('set-cookie', cookie);
      return new Response(JSON.stringify(body), { status, headers });
    });
    vi.stubGlobal('fetch', fetchSpy);
    return fetchSpy;
  }
  const step2 = (entries: Record<string, string> = {}) => form({ confirmToken: TICKET, newPassword: 'Abcdefghijklmnopqrstuvwx', ...entries }, null);

  it('reads the API session cookie: value, Secure, Expires; nothing for a missing or malformed one', () => {
    expect(ownPasswordSessionCookie([SET_COOKIE])).toEqual({ value: 'NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123', secure: false, expires: new Date('2026-11-28T12:00:00Z') });
    expect(ownPasswordSessionCookie([`${SET_COOKIE}; Secure`])?.secure).toBe(true);
    expect(ownPasswordSessionCookie(['other=1; Path=/'])).toBeNull();
    expect(ownPasswordSessionCookie(['kanei_mvp_session=a;b; Path=/'])).toBeNull();
    expect(ownPasswordSessionCookie([])).toBeNull();
  });

  it('step 1 sends only the current password (no key) and shows the new password with its ticket, saying it is not in effect yet', async () => {
    callApi.mockResolvedValue(ok({ pendingPassword: 'Abcdefghijklmnopqrstuvwx', confirmToken: TICKET, inEffect: false }, 200));
    const result = await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'current-pass' }, null));
    expect(callApi).toHaveBeenCalledWith('/api/me/password', { method: 'POST', body: { currentPassword: 'current-pass' } });
    expect(result).toMatchObject({ ok: true, oneTimePassword: 'Abcdefghijklmnopqrstuvwx', confirmToken: TICKET, settled: true });
    expect(result.message).toContain('まだ切りかわっていません');
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('step 1 answer lost (timeout): says plainly that nothing changed; a wrong current password is shown as such', async () => {
    callApi.mockResolvedValue({ ok: false, status: 0, data: null, error: 'x', errorKo: null, code: 'API_TIMEOUT', failure: 'timeout' });
    const lost = await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'current-pass' }, null));
    expect(lost.ok).toBe(false);
    expect(lost.message).toContain('パスワードは変わっていません');
    callApi.mockResolvedValue(fail(422, 'CURRENT_PASSWORD_INCORRECT'));
    expect(await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'wrong' }, null))).toMatchObject({ ok: false, code: 'CURRENT_PASSWORD_INCORRECT' });
    callApi.mockResolvedValue(ok({ pendingPassword: 'x' }, 200));
    expect((await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'x' }, null))).ok).toBe(false);
    expect((await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: '' }, null))).ok).toBe(false);
  });

  it('step 2 sends the ticket and the typed password with the session (no Idempotency-Key), keeps the new session and never echoes the password', async () => {
    const fetchSpy = stubFetch(200, { changed: true, revokedSessionCount: 3 }, [SET_COOKIE]);
    const result = await passwordActions.confirmOwnPasswordAction(null, step2({ newPassword: ' Abcdefghijklmnopqrstuvwx ' }));
    expect(result).toMatchObject({ ok: true, settled: true });
    expect(result.oneTimePassword).toBeUndefined();
    expect(result.message).toContain('ほかの端末のログイン 2 件を切りました');
    const [url, init] = fetchSpy.mock.calls[0] as unknown as [string, RequestInit & { headers: Record<string, string> }];
    expect(url).toBe('http://api.test/api/me/password/confirm');
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ confirmToken: TICKET, newPassword: 'Abcdefghijklmnopqrstuvwx' });
    expect(init.headers.cookie).toBe('kanei_mvp_session=old-session-token');
    expect(Object.keys(init.headers).map((name) => name.toLowerCase())).not.toContain('idempotency-key');
    expect(cookieSet).toHaveBeenCalledWith('kanei_mvp_session', 'NEWtokenNEWtokenNEWtokenNEWtokenNEWtoken123', {
      path: '/', httpOnly: true, sameSite: 'lax', secure: false, expires: new Date('2026-11-28T12:00:00Z')
    });
  });

  it('step 2 refusals keep their code (mismatch, changed meanwhile, lock) and never touch the cookie; a 200 without a cookie is not success', async () => {
    stubFetch(422, { code: 'NEW_PASSWORD_MISMATCH', error: 'x' });
    const mismatch = await passwordActions.confirmOwnPasswordAction(null, step2());
    expect(mismatch).toMatchObject({ ok: false, code: 'NEW_PASSWORD_MISMATCH' });
    expect(mismatch.message).toContain('まだ変わっていません');
    stubFetch(409, { code: 'PASSWORD_CHANGE_TICKET_INVALID', error: 'x' });
    const stale = await passwordActions.confirmOwnPasswordAction(null, step2());
    expect(stale).toMatchObject({ ok: false, code: 'PASSWORD_CHANGE_TICKET_INVALID' });
    expect(stale.message).toContain('別の操作');
    expect(stale.message).not.toContain('いまのパスワードが正しくありません');
    stubFetch(429, { code: 'LOGIN_TEMPORARILY_LOCKED', retryAfterSeconds: 60 });
    expect(await passwordActions.confirmOwnPasswordAction(null, step2())).toMatchObject({ ok: false, code: 'LOGIN_TEMPORARILY_LOCKED' });
    stubFetch(200, { changed: true });
    expect((await passwordActions.confirmOwnPasswordAction(null, step2())).ok).toBe(false);
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('step 2 answer lost: says to check with the password just typed (either password is known to the person)', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }));
    const lost = await passwordActions.confirmOwnPasswordAction(null, step2());
    expect(lost).toMatchObject({ ok: false, code: 'OWN_PASSWORD_CONFIRM_UNANSWERED' });
    expect(lost.message).toContain('いま打ちこんだ新しいパスワードでログインして確かめて');
    expect(cookieSet).not.toHaveBeenCalled();
  });

  it('step 2 without the typed password, without the ticket or without a session never reaches the API', async () => {
    const fetchSpy = stubFetch(200, {});
    expect((await passwordActions.confirmOwnPasswordAction(null, step2({ newPassword: '  ' }))).ok).toBe(false);
    expect((await passwordActions.confirmOwnPasswordAction(null, step2({ confirmToken: '' }))).ok).toBe(false);
    sessionToken.value = null;
    expect(await passwordActions.confirmOwnPasswordAction(null, step2())).toMatchObject({ ok: false, code: 'SESSION_EXPIRED' });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('fix2 N-4: every sentence of both steps has its Korean, and the screen shows it to a Korean-display user (refusals through FormResult)', async () => {
    const { OwnPasswordSteps } = await import('../apps/web/src/components/OwnPasswordForm.js');
    const { describeApiFailure } = await import('../apps/web/src/lib/error-dictionary.js');
    const dict = (code: string) => describeApiFailure({ status: 422, code, apiMessage: null });
    const hangul = /[가-힣]/;
    // The actions' own sentences.
    const own: Array<Awaited<ReturnType<typeof passwordActions.prepareOwnPasswordAction>>> = [];
    own.push(await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: '' }, null)));
    callApi.mockResolvedValue({ ok: false, status: 0, data: null, error: 'x', errorKo: null, code: 'API_TIMEOUT', failure: 'timeout' });
    own.push(await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'p' }, null)));
    callApi.mockResolvedValue(ok({ pendingPassword: 'x' }, 200));
    own.push(await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'p' }, null)));
    callApi.mockResolvedValue(ok({ pendingPassword: 'Abcdefghijklmnopqrstuvwx', confirmToken: TICKET }, 200));
    const prepared = await passwordActions.prepareOwnPasswordAction(null, form({ currentPassword: 'p' }, null));
    own.push(prepared);
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2({ newPassword: ' ' })));
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2({ confirmToken: '' })));
    vi.stubGlobal('fetch', vi.fn(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }));
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2()));
    stubFetch(200, { changed: true });
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2()));
    stubFetch(200, { changed: true, revokedSessionCount: 3 }, [SET_COOKIE]);
    const switched = await passwordActions.confirmOwnPasswordAction(null, step2());
    own.push(switched);
    stubFetch(200, { changed: true }, [SET_COOKIE]);
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2()));
    sessionToken.value = null;
    own.push(await passwordActions.confirmOwnPasswordAction(null, step2()));
    for (const state of own) expect(state.messageKo, state.message).toMatch(hangul);
    expect(switched.messageKo).toContain('2건');
    // The API's refusals keep the dictionary's Korean.
    sessionToken.value = 'old-session-token';
    stubFetch(422, { code: 'NEW_PASSWORD_MISMATCH', error: 'x' });
    const mismatch = await passwordActions.confirmOwnPasswordAction(null, step2());
    expect(mismatch.messageKo).toBe(dict('NEW_PASSWORD_MISMATCH').messageKo);
    const wrong = { ok: false, message: dict('CURRENT_PASSWORD_INCORRECT').message, messageKo: dict('CURRENT_PASSWORD_INCORRECT').messageKo, code: 'CURRENT_PASSWORD_INCORRECT' };
    // The screen: Korean shown with showKorean, not without.
    const draw = (showKorean: boolean, states: { prepared: typeof prepared | null; confirmed: typeof prepared | null }) => renderToStaticMarkup(
      <RenderedContextProvider value={{ projectId: '', showKorean }}>
        <OwnPasswordSteps prepared={states.prepared} confirmed={states.confirmed} prepareAction={() => undefined} confirmAction={() => undefined} preparing={false} confirming={false} />
      </RenderedContextProvider>
    );
    const ko = (s: string | null | undefined) => String(s);
    expect(draw(true, { prepared: wrong, confirmed: null })).toContain(ko(wrong.messageKo));
    expect(draw(false, { prepared: wrong, confirmed: null })).not.toContain(ko(wrong.messageKo));
    expect(draw(true, { prepared, confirmed: null })).toContain(ko(prepared.messageKo));
    expect(draw(true, { prepared, confirmed: mismatch })).toContain(ko(mismatch.messageKo));
    expect(draw(true, { prepared, confirmed: switched })).toContain(ko(switched.messageKo));
    expect(draw(false, { prepared, confirmed: switched })).not.toContain(ko(switched.messageKo));
    // The refusal lines are the shared FormResult (alert region), as on the other forms.
    expect(draw(true, { prepared: wrong, confirmed: null })).toContain('form-result--error');
  });

  it('the screen asks for the current password (masked) and shows neither a new password nor step 2 before step 1 answers; every role gets the page', async () => {
    const out = render(<OwnPasswordForm prepare={passwordActions.prepareOwnPasswordAction} confirm={passwordActions.confirmOwnPasswordAction} />);
    expect(out).toMatch(/<input[^>]*name="currentPassword"[^>]*type="password"[^>]*autoComplete="current-password"|<input[^>]*type="password"[^>]*name="currentPassword"/i);
    expect(out).toContain('data-own-password-step="1"');
    expect(out).not.toContain('data-own-password-new');
    expect(out).not.toContain('data-own-password-step="2"');
    for (const role of ['admin', 'staff', 'viewer', 'auditor']) {
      session.user = { id: `u-${role}`, role };
      const page = render(await passwordPage.default());
      expect(page, role).toContain('パスワードの変更');
      expect(page, role).toContain('data-own-password=""');
    }
  });
});
