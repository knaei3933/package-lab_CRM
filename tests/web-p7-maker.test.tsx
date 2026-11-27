import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P7 maker lifecycle: the web half of the maker's rename and stop / resume (/makers). The real components and
 * server actions render with the API mocked at callApi (the API decides; tests/p7-maker.test.ts pins the server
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

describe('P7 maker lifecycle: /makers screen', () => {
  it('each maker has a rename form (name only, current name filled in, no code field) and a stop button with its confirm', () => {
    const html = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker()] }} />);
    expect(html).toContain('名前を保存する');
    expect(html).toMatch(/<input[^>]*name="name"[^>]*value="合成メーカー"|<input[^>]*value="合成メーカー"[^>]*name="name"/);
    // The 取引先コード is shown but is not an input of the rename form.
    expect(visibleText(html)).toContain('取引先コード M-1');
    expect(html.match(/name="externalCode"/g) ?? []).toHaveLength(1); // the 「メーカーを追加」 form only
    expect(html).toContain('使用停止にする');
    expect(html).toContain('このメーカーの使用を止めますか？');
    expect(visibleText(html)).toContain('終わっていない案件がなければ、使用停止にできます。');
    expect(html).toContain('name="activation" value="stop"');
    expect(html).not.toMatch(HANGUL);
  });

  it('a stopped maker shows the tag, the stopped note and a resume button (no stop button)', () => {
    const html = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker({ isActive: false })] }} />);
    expect(visibleText(html)).toContain('使用停止');
    expect(visibleText(html)).toContain('使用停止中です。新しい案件のメーカーには選べません。');
    expect(html).toContain('使用を再開する');
    expect(html).toContain('name="activation" value="restart"');
    expect(html).not.toContain('使用停止にする');
    expect(html).not.toContain('このメーカーの使用を止めますか？');
  });

  it('Korean appears only in Korean display, next to the Japanese', () => {
    const read = { kind: 'ok', makers: [maker()] } as const;
    expect(render(<MakerMasterScreen read={read} />)).not.toMatch(HANGUL);
    const ko = render(<MakerMasterScreen read={read} showKorean />, true);
    expect(ko).toContain('사용을 정지합니다');
    expect(ko).toContain('このメーカーの使用を止めますか？');
    expect(ko).toContain('이 제조사를 새 안건의 제조사로는 선택할 수 없습니다.');
    const koStopped = render(<MakerMasterScreen read={{ kind: 'ok', makers: [maker({ isActive: false })] }} showKorean />, true);
    expect(koStopped).toContain('사용을 다시 시작합니다');
  });

  it('the page passes the display language, and a non-representative gets the notice without the list', async () => {
    callApi.mockResolvedValue(ok({ makers: [maker()] }));
    const html = render(await makersPage.default());
    expect(callApi).toHaveBeenCalledWith('/api/maker-accounts');
    expect(visibleText(html)).toContain('合成メーカー');
    callApi.mockReset();
    session.user = { id: 'u-staff', role: 'staff', displayLanguage: 'ja' };
    const notice = render(await makersPage.default());
    expect(callApi).not.toHaveBeenCalled();
    expect(visibleText(notice)).toContain('この画面は代表者だけが使います。');
    expect(notice).not.toContain('名前を保存する');
  });
});

describe('P7 maker lifecycle: server actions', () => {
  it('rename: sends only the name (never the code), refuses a bad id or name before the API, says "no change" as such', async () => {
    expect((await makerActions.updateMakerIdentityAction(null, form({ accountId: 'x', name: 'x' }))).ok).toBe(false);
    for (const name of ['', 'あ'.repeat(201)]) {
      expect((await makerActions.updateMakerIdentityAction(null, form({ accountId: ID, name }))).ok, name.length.toString()).toBe(false);
    }
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    const saved = await makerActions.updateMakerIdentityAction(null, form({ accountId: ID, name: '🌷'.repeat(200), externalCode: 'IGNORED' }));
    expect(saved).toMatchObject({ ok: true, changedId: ID });
    expect(callApi).toHaveBeenLastCalledWith(`/api/maker-accounts/${ID}/identity`, { method: 'PATCH', body: { name: '🌷'.repeat(200) }, idempotencyKey: KEY });
    expect(revalidatePath).toHaveBeenCalledWith('/makers');
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await makerActions.updateMakerIdentityAction(null, form({ accountId: ID, name: 'same' }))).message).toContain('変更はありません');
  });

  it('rename: the API\'s refusal (409 duplicate, 403, 404) is shown, not swallowed', async () => {
    for (const [status, code] of [[409, 'MAKER_ACCOUNT_DUPLICATE'], [403, 'CEO_ONLY'], [404, 'MAKER_ACCOUNT_NOT_FOUND']] as const) {
      callApi.mockResolvedValue(fail(status, code));
      const refused = await makerActions.updateMakerIdentityAction(null, form({ accountId: ID, name: '同名' }));
      expect(refused.ok, code).toBe(false);
      expect(refused.message, code).toContain(code);
    }
  });

  it('activation: sends stop / restart, handles "no change" and the open-project refusal as an API refusal', async () => {
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    expect(await makerActions.updateMakerActivationAction(null, form({ accountId: ID, activation: 'stop' }))).toMatchObject({ ok: true });
    expect(callApi).toHaveBeenLastCalledWith(`/api/maker-accounts/${ID}/activation`, { method: 'PATCH', body: { isActive: false }, idempotencyKey: KEY });
    expect(await makerActions.updateMakerActivationAction(null, form({ accountId: ID, activation: 'restart' }))).toMatchObject({ ok: true });
    expect(callApi).toHaveBeenLastCalledWith(`/api/maker-accounts/${ID}/activation`, { method: 'PATCH', body: { isActive: true }, idempotencyKey: KEY });
    expect(revalidatePath).toHaveBeenCalledWith('/makers');
    callApi.mockClear();
    expect((await makerActions.updateMakerActivationAction(null, form({ accountId: ID, activation: 'x' }))).ok).toBe(false);
    expect((await makerActions.updateMakerActivationAction(null, form({ accountId: 'x', activation: 'stop' }))).ok).toBe(false);
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await makerActions.updateMakerActivationAction(null, form({ accountId: ID, activation: 'stop' }))).message).toContain('変更はありません');
    callApi.mockResolvedValue(fail(409, 'MAKER_HAS_OPEN_PROJECTS', '終わっていない案件があるため、このメーカーを使用停止にできません。'));
    const refused = await makerActions.updateMakerActivationAction(null, form({ accountId: ID, activation: 'stop' }));
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('終わっていない案件');
  });
});

describe('P7 maker lifecycle: wording', () => {
  it('the audit history and the dashboard name the two new actions', () => {
    expect(auditHistory.AUDIT_ACTION_LABELS.MAKER_ACCOUNT_IDENTITY_UPDATED).toBe('メーカーの名前を変更');
    expect(auditHistory.AUDIT_ACTION_LABELS.MAKER_ACCOUNT_ACTIVATION_UPDATED).toBe('メーカーの使用停止・再開');
    expect(dashboard.ACTION_LABELS.MAKER_ACCOUNT_IDENTITY_UPDATED).toBe('メーカーの名前を変更');
    expect(dashboard.ACTION_LABELS.MAKER_ACCOUNT_ACTIVATION_UPDATED).toBe('メーカーの使用停止・再開');
  });

  it('the dictionary has both new codes, in Japanese and Korean, in the operator\'s words', () => {
    for (const code of ['MAKER_ACCOUNT_DUPLICATE', 'MAKER_HAS_OPEN_PROJECTS']) {
      const entry = (ERROR_DICTIONARY as Record<string, { ja: string; ko: string }>)[code];
      expect(entry, code).toBeDefined();
      expect(entry!.ja).toMatch(/メーカー/);
      expect(entry!.ko).toMatch(HANGUL);
    }
  });
});
