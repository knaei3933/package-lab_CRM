import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p8/small Q6 (G3 (a)): the web half of the maker's postal code / address / telephone (/makers). The real components and
 * server actions render with the API mocked at callApi (the API decides; tests/p8-small-maker-profile.test.ts pins the server
 * on a real DB).
 */
const session = vi.hoisted(() => ({
  user: null as { id: string; role: string; displayName?: string | null } | null,
  projects: [] as Array<{ id: string; code: string; name: string; status: string }>
}));
const callApi = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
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
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
  headers: async () => ({ get: () => null })
}));
vi.mock('next/navigation', () => ({
  redirect: () => undefined,
  usePathname: () => '/p/PRJ-1/o/FSO-1',
  useRouter: () => ({ refresh: () => undefined, replace: () => undefined }),
  useSearchParams: () => new URLSearchParams()
}));

const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { MakerMasterScreen } = await import('../apps/web/src/components/MakerMaster.js');
const { IDEMPOTENCY_FIELD, RENDERED_PROJECT_FIELD } = await import('../apps/web/src/lib/project-context.js');
const makerActions = await import('../apps/web/src/app/makers/actions.js');
const makersPage = await import('../apps/web/src/app/makers/page.js');
const auditHistory = await import('../apps/web/src/lib/audit-history.js');
const dashboard = await import('../apps/web/src/lib/dashboard.js');
const { ERROR_DICTIONARY } = await import('../apps/web/src/lib/error-dictionary-data.js');

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const KEY = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02';
const ID = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10';
const render = (node: ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: 'project-a', showKorean, ...(showKorean ? { lang: 'ko' } : {}) }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const ok = (data: unknown = { id: ID }, status = 200) => ({ ok: true, status, data, error: null, errorKo: null, code: null, failure: null });
const fail = (status: number, code: string, error = `dictionary text for ${code}`) => ({
  ok: false, status, data: { code }, error, errorKo: null, code, failure: null
});
function form(entries: Record<string, string>, key: string | null = KEY): FormData {
  const data = new FormData();
  data.set(RENDERED_PROJECT_FIELD, 'project-a');
  if (key) data.set(IDEMPOTENCY_FIELD, key);
  for (const [name, value] of Object.entries(entries)) data.set(name, value);
  return data;
}
const maker = (over: Record<string, unknown> = {}) => ({
  id: ID, name: '合成メーカー', externalCode: 'M-1', isActive: true, recipientAddresses: [], ...over
});

beforeEach(() => {
  callApi.mockReset();
  revalidatePath.mockReset();
  session.user = { id: 'u-admin', role: 'admin', displayLanguage: 'ja' };
});

describe('p8/small Q6: /makers screen', () => {
  it('a maker with a profile shows 〒, address and telephone, and its form is filled in with them', () => {
    const html = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker({ postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678' })] }} />);
    const text = visibleText(html);
    expect(text).toContain('住所: 〒100-0005 東京都千代田区丸の内1-2-3 ／ 電話: 03-1234-5678');
    expect(html).toContain('data-profile="set"');
    expect(html).toContain('住所・電話を保存する');
    expect(html).toMatch(/<input[^>]*name="postalCode"[^>]*value="100-0005"|<input[^>]*value="100-0005"[^>]*name="postalCode"/);
    expect(html).toMatch(/<input[^>]*name="phone"[^>]*value="03-1234-5678"|<input[^>]*value="03-1234-5678"[^>]*name="phone"/);
    expect(text).toContain('前の値は監査履歴に残ります。');
  });

  it('a maker without one says 未登録; a partial one says which part is missing', () => {
    expect(visibleText(render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker()] }} />))).toContain('住所・電話: 未登録');
    const partial = visibleText(render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker({ phone: '06-1111-2222' })] }} />));
    expect(partial).toContain('住所: （未登録） ／ 電話: 06-1111-2222');
  });

  it('the address is text, never markup', () => {
    const html = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker({ address: '<script>alert(1)</script>' })] }} />);
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
  });

  it('「メーカーを追加」 asks for the three optional fields too (one input each per form: add + the maker\'s own)', () => {
    const html = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker()] }} />);
    for (const name of ['postalCode', 'address', 'phone']) expect(html.match(new RegExp(`name="${name}"`, 'g')) ?? [], name).toHaveLength(2);
    const empty = render(<MakerMasterScreen read={{ kind: 'ok', makers: [] }} />);
    for (const name of ['postalCode', 'address', 'phone']) expect(empty.match(new RegExp(`name="${name}"`, 'g')) ?? [], name).toHaveLength(1);
  });

  it('Japanese display has no Hangul; Korean display adds the Korean hint next to the Japanese', () => {
    const read = { kind: 'ok', makers: [maker({ postalCode: '100-0005' })] } as const;
    expect(render(<MakerMasterScreen read={read} />)).not.toMatch(HANGUL);
    const ko = render(<MakerMasterScreen read={read} showKorean />, true);
    expect(ko).toContain('이전 값은 감사 이력에 남습니다.');
    expect(ko).toContain('前の値は監査履歴に残ります。');
  });

  it('a non-representative still gets the notice only (no profile, no form)', async () => {
    session.user = { id: 'u-staff', role: 'staff', displayLanguage: 'ja' };
    const notice = render(await makersPage.default());
    expect(callApi).not.toHaveBeenCalled();
    expect(notice).not.toContain('住所・電話を保存する');
    expect(notice).not.toContain('name="postalCode"');
  });
});

const { makerOf, recipientChoicesFrom } = await import('../apps/web/src/lib/maker-master.js');
describe('p8/small Q6: reading the master', () => {
  it('makerOf keeps the three fields as strings and reads anything else (missing, empty, a number) as null', () => {
    expect(makerOf(maker({ postalCode: '100-0005', address: '住所', phone: '03-1234-5678' }))).toMatchObject({ postalCode: '100-0005', address: '住所', phone: '03-1234-5678' });
    expect(makerOf(maker())).toMatchObject({ postalCode: null, address: null, phone: null });
    expect(makerOf(maker({ postalCode: '', address: 7, phone: null }))).toMatchObject({ postalCode: null, address: null, phone: null });
  });
  it('the project recipient choices are unchanged by the new fields', () => {
    const choices = recipientChoicesFrom({ maker: maker({ address: '住所', recipientAddresses: [{ id: ID, email: 'o@maker.example', label: null, isDefault: true, isActive: true }] }) });
    expect(choices).toMatchObject({ kind: 'list', makerName: '合成メーカー' });
  });
});

describe('p8/small Q6: server actions', () => {
  it('profile: refuses a bad id or a bad field before the API; sends all three, a blank one as null; says "no change" as such', async () => {
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: 'x', postalCode: '' }))).ok).toBe(false);
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: ID, postalCode: '12-345' }))).message).toContain('郵便番号は 7 桁');
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: ID, phone: 'abc' }))).message).toContain('電話番号は数字とハイフン');
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: ID, address: 'あ'.repeat(301) }))).message).toContain('住所は 300 文字まで');
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    const saved = await makerActions.updateMakerProfileAction(null, form({ accountId: ID, postalCode: ' 100-0005 ', address: '', phone: '03-1234-5678' }));
    expect(saved).toMatchObject({ ok: true, changedId: ID });
    expect(saved.message).toContain('保存しました');
    expect(callApi).toHaveBeenLastCalledWith(`/api/maker-accounts/${ID}/profile`, {
      method: 'PATCH', body: { postalCode: '100-0005', address: null, phone: '03-1234-5678' }, idempotencyKey: KEY
    });
    expect(revalidatePath).toHaveBeenCalledWith('/makers');
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: ID }))).message).toContain('変更はありません');
  });

  it('profile: an API refusal comes back in the dictionary words (403 CEO_ONLY, 422 PARTNER_PROFILE_INVALID)', async () => {
    callApi.mockResolvedValue(fail(403, 'CEO_ONLY'));
    const refused = await makerActions.updateMakerProfileAction(null, form({ accountId: ID, phone: '03-1234-5678' }));
    expect(refused.ok).toBe(false);
    expect(refused.message).toBe('dictionary text for CEO_ONLY');
    callApi.mockResolvedValue(fail(422, 'PARTNER_PROFILE_INVALID'));
    expect((await makerActions.updateMakerProfileAction(null, form({ accountId: ID, phone: '03-1234-5678' }))).ok).toBe(false);
    expect(ERROR_DICTIONARY.PARTNER_PROFILE_INVALID?.ja).toBeTruthy();
  });

  it('create: sends only the fields given, refuses a bad one before the API', async () => {
    expect((await makerActions.createMakerAccountAction(null, form({ name: '合成', phone: '12' }))).ok).toBe(false);
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID }, 201));
    await makerActions.createMakerAccountAction(null, form({ name: '合成', postalCode: '100-0005', address: '', phone: '' }));
    expect(callApi).toHaveBeenLastCalledWith('/api/maker-accounts', expect.objectContaining({ method: 'POST', body: { name: '合成', postalCode: '100-0005' } }));
    await makerActions.createMakerAccountAction(null, form({ name: '合成', externalCode: 'M-9' }));
    expect(callApi).toHaveBeenLastCalledWith('/api/maker-accounts', expect.objectContaining({ body: { name: '合成', externalCode: 'M-9' } }));
  });

  it('the history words name the new audit action', () => {
    expect(dashboard.ACTION_LABELS.MAKER_ACCOUNT_PROFILE_UPDATED).toBe('メーカーの住所・電話を変更');
    expect(auditHistory.AUDIT_ACTION_LABELS.MAKER_ACCOUNT_PROFILE_UPDATED).toBe('メーカーの住所・電話を変更');
  });
});

describe('p8/small Q7: the history word for the automatic activation', () => {
  it('PROJECT_ACTIVATED (the first order made the project 「有効」) has its own words in the activity list', () => {
    expect(dashboard.ACTION_LABELS.PROJECT_ACTIVATED).toBe('最初の発注で案件を有効に');
  });
});
