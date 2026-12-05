import type { ReactNode } from 'react';
import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p8/partners-paging, the web half (the API is pinned on a real DB by tests/p8-partners-paging.test.ts):
 * - G6 /partners: the URL's q / sort / page → one API page; search form, count and page links; another
 *   role reads nothing (not even its own typed search echoed back);
 * - G7 the 顧客を追加する form carries the contact e-mail and sends one request;
 * - G8 /p/{案件}/history: 50 rows a page, 「次のページ（古い記録）」 carries the API's cursor; no state or amount;
 * - B8 the /partners fields are 44px.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string; displayLanguage?: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
// Like Next's: redirect() throws (NEXT_REDIRECT), so nothing after it renders.
const redirect = vi.hoisted(() => vi.fn((url: string) => { throw Object.assign(new Error('NEXT_REDIRECT'), { digest: `NEXT_REDIRECT;replace;${url};307;`, url }); }));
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
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => ({ get: () => null })
}));
vi.mock('next/navigation', () => ({
  redirect,
  usePathname: () => '/partners',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { IDEMPOTENCY_FIELD, RENDERED_PROJECT_FIELD } = await import('../apps/web/src/lib/project-context.js');
const partnersPage = await import('../apps/web/src/app/partners/page.js');
const partnerLib = await import('../apps/web/src/lib/partner-contacts.js');
const partnerActions = await import('../apps/web/src/app/partners/actions.js');
const { AuditHistoryScreen } = await import('../apps/web/src/screens/AuditHistoryScreen.js');
const auditPage = await import('../apps/web/src/lib/audit-page.js');

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const render = (node: ReactNode) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: null, showKorean: false }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const decode = (html: string) => html.replaceAll('&amp;', '&');
const ok = (data: unknown) => ({ ok: true, status: 200, data, error: null, errorKo: null, code: null, failure: null });
const ADDRESS = '秘密町ADDR9';
const account = (n: number, over: Record<string, unknown> = {}) => ({
  id: `0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c${String(n).padStart(2, '0')}`, name: `合成顧客${n}`, role: 'end_customer', externalCode: `C-${n}`,
  contactEmail: null, postalCode: '987-6543', address: ADDRESS, phone: '03-8765-4321', isActive: true, projectCodes: [], openProjectCount: 0, ...over
});
const page = (accounts: unknown[], pagination: Record<string, unknown>, sevenRegistered = true) => ok({ accounts, pagination, sevenRegistered });
const routeTo = (answers: { list?: unknown; history?: unknown }) => callApi.mockImplementation(async (path: string) => (
  String(path).startsWith('/api/partner-accounts/history') ? (answers.history ?? ok({ events: [] })) : answers.list
));

beforeEach(() => {
  callApi.mockReset();
  session.user = { id: 'u-admin', role: 'admin', displayLanguage: 'ja' };
});

describe('G6 /partners — search, order and pages from the URL', () => {
  const facts = (over: Record<string, unknown>) => ({ limit: 20, total: 0, hasMore: false, hasPrevious: false, nextCursor: null, previousCursor: null, ...over });

  it('sends the URL\'s q / sort / cursor to the API as one page of 20 (stopped rows included) and draws the count and 最初へ / 前へ / 次へ', async () => {
    routeTo({ list: page([account(21), account(22)], facts({ total: 22, hasPrevious: true, previousCursor: 'PREV_c-1' })) });
    const html = render(await partnersPage.default({ searchParams: Promise.resolve({ q: ' 合成 ', sort: 'code', cursor: 'NEXT_c-1' }) }));
    expect(callApi).toHaveBeenCalledWith(`/api/partner-accounts?includeInactive=true&sort=code&limit=20&q=${encodeURIComponent('合成')}&cursor=NEXT_c-1`);
    const shown = text(html);
    expect(shown).toContain('「 合成 」に合う取引先 22 件（このページに 2 件）');
    expect(html).toContain('role="search"');
    const search = /<input[^>]*type="search"[^>]*>/.exec(html)?.[0] ?? '';
    for (const attribute of ['name="q"', 'value="合成"', 'maxLength="100"', 'aria-describedby="partner-q-hint"']) expect(search, attribute).toContain(attribute);
    expect(html).toContain('<option value="code" selected="">取引先コードの順</option>');
    expect(decode(html)).toContain(`href="/partners?q=${encodeURIComponent('合成')}&sort=code&cursor=PREV_c-1" rel="prev"`);
    expect(decode(html)).toContain(`href="/partners?q=${encodeURIComponent('合成')}&sort=code">最初へ`);
    expect(html).toMatch(/aria-disabled="true">次へ</);
    expect(shown).toContain('住所・郵便番号・電話では探せません。');
    expect(HANGUL.test(html)).toBe(false);
  });

  it('the first page links 次へ with the API\'s cursor; 最初へ and 前へ are off; the defaults stay out of the URL', async () => {
    routeTo({ list: page(Array.from({ length: 20 }, (_, n) => account(n + 1)), facts({ total: 45, hasMore: true, nextCursor: 'eyJ2IjoxfQ' })) });
    const html = decode(render(await partnersPage.default({ searchParams: Promise.resolve({}) })));
    expect(callApi).toHaveBeenCalledWith('/api/partner-accounts?includeInactive=true&sort=name&limit=20');
    expect(html).toContain('href="/partners?cursor=eyJ2IjoxfQ" rel="next">次へ');
    expect(html).toMatch(/aria-disabled="true">最初へ</);
    expect(html).toMatch(/aria-disabled="true">前へ</);
    expect(text(html)).toContain('取引先 45 件（このページに 20 件）');
  });

  it('an old ?page= link is ignored (first page, the API never sees page); a cursor the API refuses shows the first page and says so', async () => {
    routeTo({ list: page([account(1)], facts({ total: 1 })) });
    await partnersPage.default({ searchParams: Promise.resolve({ page: '3' }) });
    expect(callApi).toHaveBeenCalledWith('/api/partner-accounts?includeInactive=true&sort=name&limit=20');
    callApi.mockReset();
    callApi.mockImplementation(async (path: string) => {
      if (String(path).startsWith('/api/partner-accounts/history')) return ok({ events: [] });
      if (String(path).includes('cursor=')) return { ok: false, status: 400, data: null, error: 'x', errorKo: null, code: 'INVALID_CURSOR', failure: null };
      return page([account(1)], facts({ total: 1 }));
    });
    const html = render(await partnersPage.default({ searchParams: Promise.resolve({ cursor: 'edited' }) }));
    expect(text(html)).toContain('ページの指定を読み取れなかったので、最初のページを表示しています。');
    expect(html).toContain('合成顧客1');
  });

  it('a search with no match says so and offers the whole list; the セブン化学 panel follows the API, not the page', async () => {
    routeTo({ list: page([], facts({ total: 0 }), false) });
    const html = render(await partnersPage.default({ searchParams: Promise.resolve({ q: 'NOTHING' }) }));
    expect(text(html)).toContain('この条件に合う取引先はありません。');
    expect(html).toContain('data-partner-new="seven"');
    routeTo({ list: page([account(1)], facts({ total: 1 }), true) });
    expect(render(await partnersPage.default({ searchParams: Promise.resolve({}) }))).not.toContain('data-partner-new="seven"');
  });

  it('M-1: another role opening /partners with any query is redirected to the bare /partners — no list read, the query never reaches the notice', async () => {
    for (const role of ['staff', 'viewer', 'auditor']) {
      session.user = { id: `u-${role}`, role };
      for (const params of [{ q: ADDRESS }, { sort: 'code' }, { cursor: 'abc' }, { page: '2' }, { anything: '' }, { q: ADDRESS, sort: 'code', page: '2' }]) {
        redirect.mockClear();
        await expect(partnersPage.default({ searchParams: Promise.resolve(params) }), `${role} ${JSON.stringify(params)}`).rejects.toThrow('NEXT_REDIRECT');
        expect(redirect).toHaveBeenCalledTimes(1);
        expect(redirect).toHaveBeenCalledWith('/partners');
      }
      // Without a query: the notice, no redirect, no list read.
      redirect.mockClear();
      const html = render(await partnersPage.default({ searchParams: Promise.resolve({}) }));
      expect(redirect).not.toHaveBeenCalled();
      expect(text(html), role).toContain('この画面は代表者だけが使います。');
      expect(html).not.toContain('role="search"');
    }
    expect(callApi).not.toHaveBeenCalled();
  });

  it('M-1: the representative with a query is not redirected', async () => {
    routeTo({ list: page([account(1)], facts({ total: 1 })) });
    redirect.mockClear();
    await partnersPage.default({ searchParams: Promise.resolve({ q: '合成', sort: 'code' }) });
    expect(redirect).not.toHaveBeenCalled();
  });

  it('reads the URL defensively: control characters dropped, 100 characters at most, unknown order, page ignored, only the API\'s cursor shape', () => {
    expect(partnerLib.partnerListRequestOf({ q: ' a\u0000b‎  c ', sort: 'address', page: '0' })).toEqual({ q: 'ab c', sort: 'name', cursor: null });
    expect(partnerLib.partnerListRequestOf({ q: ['x', 'y'], sort: ['updated'], cursor: ['abc_-1', 'z'] })).toEqual({ q: 'x', sort: 'updated', cursor: 'abc_-1' });
    expect(partnerLib.partnerListRequestOf({ q: 'あ'.repeat(150) })).toEqual({ q: 'あ'.repeat(100), sort: 'name', cursor: null });
    expect(partnerLib.partnerListRequestOf({ cursor: '"><script>' }).cursor).toBeNull();
    expect(partnerLib.partnerListRequestOf({ cursor: 'a'.repeat(2001) }).cursor).toBeNull();
    expect(partnerLib.partnerListHref({ q: 'a&b', sort: 'name', cursor: null })).toBe('/partners?q=a%26b');
  });

  it('an older API answer without page facts is read as one page (and the セブン化学 panel from its rows); a non-API next cursor is not linked', async () => {
    routeTo({ list: ok({ accounts: [account(1)] }) });
    const read = await partnerLib.loadPartnerAccountsPage({ q: '', sort: 'name', cursor: null });
    expect(read).toMatchObject({ kind: 'ok', page: { total: 1, hasMore: false, hasPrevious: false, sevenRegistered: false } });
    routeTo({ list: page([account(1)], facts({ total: 30, hasMore: true, nextCursor: 'javascript:alert(1)' })) });
    const html = render(await partnersPage.default({ searchParams: Promise.resolve({}) }));
    expect(html).not.toContain('href="/partners?cursor=javascript');
    expect(html).not.toMatch(/href="[^"]*javascript/);
    expect(html).not.toContain('rel="next"');
  });
});

describe('G7 顧客を追加する with the contact e-mail', () => {
  const form = (entries: Record<string, string>) => {
    const data = new FormData();
    data.set(RENDERED_PROJECT_FIELD, '');
    data.set(IDEMPOTENCY_FIELD, '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02');
    for (const [name, value] of Object.entries(entries)) data.set(name, value);
    return data;
  };

  it('the form has the optional contact e-mail field', async () => {
    routeTo({ list: page([], { page: 1, limit: 20, total: 0, pageCount: 1, hasMore: false }) });
    const html = render(await partnersPage.default({ searchParams: Promise.resolve({}) }));
    const panel = html.split('data-partner-new="customer"')[1]!.split('</section>')[0]!;
    expect(panel).toMatch(/<input type="email"[^>]*name="contactEmail"/);
    expect(text(panel)).toContain('連絡先メールアドレス（任意）');
  });

  it('sends the customer and its e-mail in one request with the form key; without an e-mail the request is today\'s', async () => {
    callApi.mockResolvedValue(ok({ id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c99' }));
    const both = await partnerActions.createPartnerAccountAction(null, form({ name: '合成顧客', contactEmail: 'Approvals@Customer.Example.JP' }));
    expect(both.ok).toBe(true);
    expect(both.message).toContain('approvals@customer.example.jp');
    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi.mock.calls[0]![0]).toBe('/api/partner-accounts');
    expect(callApi.mock.calls[0]![1]).toMatchObject({ method: 'POST', idempotencyKey: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02', body: { name: '合成顧客', contactEmail: 'Approvals@Customer.Example.JP' } });
    callApi.mockClear();
    await partnerActions.createPartnerAccountAction(null, form({ name: '合成顧客2', contactEmail: '' }));
    expect(Object.hasOwn(callApi.mock.calls[0]![1].body, 'contactEmail')).toBe(false);
  });

  it('a malformed e-mail is refused before the API (and says the customer was not registered either)', async () => {
    const refused = await partnerActions.createPartnerAccountAction(null, form({ name: '合成顧客', contactEmail: 'not-an-email' }));
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('顧客も登録していません');
    expect(callApi).not.toHaveBeenCalled();
  });
});

describe('B8 /partners fields are 44px', () => {
  it('the stylesheet lifts every /partners input and select to 44px over the inline 40px, and the page carries the scope', async () => {
    const css = readFileSync(new URL('../apps/web/src/app/p2-makers.css', import.meta.url), 'utf8');
    const rule = /\.p8-partners input:not\(\[type='hidden'\]\),\s*\.p8-partners select\s*\{([^}]*)\}/.exec(css);
    expect(rule?.[1]).toMatch(/min-height:\s*44px\s*!important/);
    expect(rule?.[1]).toMatch(/font-size:\s*16px\s*!important/);
    expect(/\.p8-partners-link\s*\{[^}]*min-height:\s*44px/.test(css)).toBe(true);
    expect(/\.p8-audit-link\s*\{[^}]*min-height:\s*44px/.test(css)).toBe(true);
    routeTo({ list: page([account(1)], { page: 1, limit: 20, total: 1, pageCount: 1, hasMore: false }) });
    expect(render(await partnersPage.default({ searchParams: Promise.resolve({}) }))).toContain('class="p1-home p2-makers p8-partners"');
  });
});

describe('G8 /p/{案件}/history — the whole audit history a page at a time', () => {
  const PROJECT = '01a21130-0000-7000-8000-0000000000a1';
  const event = (n: number, over: Record<string, unknown> = {}) => ({
    id: `01a21130-0000-7000-8000-0000000001${String(n).padStart(2, '0')}`, action: 'FILM_SUPPLY_ORDER_CREATED', entityType: 'film_supply_order', entityId: 'x',
    occurredAt: '2026-11-25T01:02:03.000Z', actor: { id: 'u', displayName: '合成担当', role: 'staff' },
    beforeState: null, afterState: { code: `FSO-${n}`, totalAmount: '480000', unitPrice: '12.5' }, requestMetadata: null, ...over
  });
  const screen = async (cursor?: string) => render(await AuditHistoryScreen({ projectId: PROJECT, projectCode: 'PRJ', searchParams: Promise.resolve(cursor === undefined ? {} : { cursor }) }));

  it('reads 50 rows newest first and links the next page with the API\'s cursor; no state value or amount is drawn', async () => {
    callApi.mockResolvedValue(ok({ events: [event(1), event(2)], pagination: { hasMore: true, nextCursor: 'eyJ2IjoxfQ' } }));
    const html = await screen();
    expect(callApi).toHaveBeenCalledWith(`/api/projects/${PROJECT}/audit-history?order=desc&limit=50`);
    expect(decode(html)).toMatch(/<a [^>]*href="\/p\/PRJ\/history\?cursor=eyJ2IjoxfQ"[^>]*>次のページ/);
    expect(html).toContain('rel="next"');
    expect(text(html)).toContain('次のページ（古い記録）');
    expect(text(html)).toContain('FSO-1');
    expect(html).not.toContain('480000');
    expect(html).not.toContain('12.5');
    expect(html).not.toContain('最新の記録に戻る');
    expect(HANGUL.test(html)).toBe(false);
  });

  it('a later page sends the cursor, offers the way back to the newest rows, and says when the oldest row is reached', async () => {
    callApi.mockResolvedValue(ok({ events: [event(3)], pagination: { hasMore: false, nextCursor: null } }));
    const html = await screen('abc_-123');
    expect(callApi).toHaveBeenCalledWith(`/api/projects/${PROJECT}/audit-history?order=desc&limit=50&cursor=abc_-123`);
    expect(text(html)).toContain('最新の記録に戻る');
    expect(text(html)).toContain('これがいちばん古い記録です。');
    expect(html).not.toContain('rel="next"');
  });

  it('a cursor that is not the API\'s shape is never sent; the API\'s INVALID_CURSOR reads the same', async () => {
    const bad = await screen('!!bad!!"><script>');
    expect(callApi).not.toHaveBeenCalled();
    expect(text(bad)).toContain('ページの指定を読み取れませんでした。');
    expect(bad).not.toContain('<script>');
    callApi.mockResolvedValue({ ok: false, status: 400, data: null, error: 'x', errorKo: null, code: 'INVALID_CURSOR', failure: null });
    expect(text(await screen('abc'))).toContain('ページの指定を読み取れませんでした。');
    expect(auditPage.auditCursorOf(['a', 'b'])).toBe('invalid');
    expect(auditPage.auditCursorOf('')).toBeNull();
    expect(auditPage.auditCursorOf('x'.repeat(401))).toBe('invalid');
  });

  it('a next cursor of another shape from the API is not turned into a link', async () => {
    callApi.mockResolvedValue(ok({ events: [event(1)], pagination: { hasMore: true, nextCursor: 'javascript:alert(1)' } }));
    const html = await screen();
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('rel="next"');
  });
});
