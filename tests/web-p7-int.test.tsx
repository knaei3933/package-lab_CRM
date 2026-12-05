import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P7: the web half of 顧客の作成と住所・郵便番号・電話 (/partners). The real components and server actions
 * render with the API mocked at callApi (the API decides; tests/p7-int.test.ts pins the server on a real DB).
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
const { ConfirmDialog } = await import('../apps/web/src/components/ConfirmDialog.js');
const { PartnerContactsScreen } = await import('../apps/web/src/components/PartnerContacts.js');
const { IDEMPOTENCY_FIELD, RENDERED_PROJECT_FIELD } = await import('../apps/web/src/lib/project-context.js');
const partners = await import('../apps/web/src/components/PartnerContacts.js');
const partnerLib = await import('../apps/web/src/lib/partner-contacts.js');
const partnerActions = await import('../apps/web/src/app/partners/actions.js');
const partnersPage = await import('../apps/web/src/app/partners/page.js');
const auditHistory = await import('../apps/web/src/lib/audit-history.js');

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const KEY = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c02';
const render = (node: ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: 'project-a', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const visibleText = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const submitLabels = (html: string) => [...html.matchAll(/<button type="submit"[^>]*>([\s\S]*?)<\/button>/g)]
  .map((match) => match[1]!.replace(/<span class="visually-hidden">[\s\S]*?<\/span>/g, '').replace(/<[^>]+>/g, '').trim());
const ok = (data: unknown = { id: 'row-1' }, status = 200) => ({ ok: true, status, data, error: null, errorKo: null, code: null, failure: null });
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

const ID = '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10';
const account = (over: Record<string, unknown> = {}) => ({
  id: ID, name: '合成顧客', role: 'end_customer', externalCode: 'C-1', contactEmail: null, postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3',
  phone: '03-1234-5678', isActive: true, projectCodes: [], openProjectCount: 0, updatedAt: '2026-11-25T00:00:00Z', ...over
});

beforeEach(() => {
  callApi.mockReset();
  revalidatePath.mockReset();
  session.user = { id: 'u-admin', role: 'admin', displayLanguage: 'ja' };
});

describe('P7 /partners screen', () => {
  it('the representative gets an add form (name, code, postal code, address, phone) and per customer the profile, its edit form and the recent history; no Korean leaks into the ja-only render', async () => {
    callApi.mockImplementation(async (url: string) => url.startsWith('/api/partner-accounts/history')
      ? ok({ events: [{ id: 'e1', action: 'PARTNER_PROFILE_UPDATED', accountId: ID, accountName: '合成顧客', actorDisplayName: '合成代表', occurredAt: '2026-11-25T01:00:00Z',
          beforeState: { phone: '03-0000-0000' }, afterState: { phone: '03-1234-5678' } },
          { id: 'e2', action: 'PARTNER_IDENTITY_UPDATED', accountId: ID, accountName: '合成顧客', actorDisplayName: '合成代表', occurredAt: '2026-11-25T02:00:00Z',
          beforeState: { name: '旧名', externalCode: 'OLD' }, afterState: { name: '合成顧客', externalCode: 'C-1' } },
          { id: 'e0', action: 'PARTNER_ACCOUNT_CREATED', accountId: ID, accountName: '合成顧客', actorDisplayName: '合成代表', occurredAt: '2026-11-25T00:00:00Z', beforeState: null, afterState: { name: '合成顧客', postalCode: '100-0005' } }] })
      : ok({ accounts: [account(), account({ id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c11', name: '合成空', postalCode: null, address: null, phone: null })] }));
    const html = render(await partnersPage.default());
    const text = visibleText(html);
    expect(text).toContain('顧客を追加する');
    expect(text).toContain('〒100-0005 東京都千代田区丸の内1-2-3');
    expect(text).toContain('電話: 03-1234-5678');
    expect(text).toContain('住所・電話: 未登録');
    expect(text).toContain('住所・電話などを変更');
    expect(text).toContain('電話: 03-0000-0000 → 03-1234-5678');
    expect(text).toContain('名前: 旧名 → 合成顧客');
    expect(text).toContain('取引先コード: OLD → C-1');
    expect(text).toContain('顧客を登録');
    expect(text).toContain('終わっていない案件がなければ、使用停止にできます。');
    expect(text).toContain('名前・取引先コードを変更');
    expect(html).toContain('名前・コードを保存する');
    expect(html).toContain('使用停止にする');
    for (const name of ['name', 'externalCode', 'postalCode', 'address', 'phone']) expect(html, name).toContain(`name="${name}"`);
    expect(html).toContain('value="100-0005"');
    // p7/seven: this list has no セブン化学, so its registration comes first.
    expect(submitLabels(html)).toEqual([
      'セブン化学を登録する', '顧客を登録する', '表示する', '連絡先を登録する', '住所・電話を保存する', '名前・コードを保存する', '使用停止にする',
      '連絡先を登録する', '住所・電話を保存する', '名前・コードを保存する', '使用停止にする'
    ]);
    expect(HANGUL.test(html)).toBe(false);
  });

  it('a non-representative gets the notice and neither list nor history is asked for (no address can reach the markup)', async () => {
    for (const role of ['staff', 'viewer', 'auditor']) {
      session.user = { id: `u-${role}`, role };
      const html = render(await partnersPage.default());
      expect(visibleText(html), role).toContain('この画面は代表者だけが使います。');
      expect(html).not.toContain('name="address"');
    }
    expect(callApi).not.toHaveBeenCalled();
  });

  it('a stopped customer is present for /partners with the tag and restart action, while the default selectable read omits it', async () => {
    callApi.mockResolvedValue(ok({ accounts: [account({ isActive: false, openProjectCount: 1 })] }));
    const html = render(await partnersPage.default());
    // p8 G6: /partners reads one page (stopped rows included), ordered and cut by the API.
    expect(callApi).toHaveBeenCalledWith('/api/partner-accounts?includeInactive=true&sort=name&page=1&limit=20');
    expect(visibleText(html)).toContain('使用停止');
    expect(visibleText(html)).not.toContain('終わっていない案件が1件あるため、使用停止にはできません。');
    expect(visibleText(html)).toContain('使用停止中です。新しい案件の顧客には選べません。');
    expect(html).toContain('使用を再開する');
    expect(partnerLib.partnerAccountOf(account({ isActive: false, openProjectCount: 1 }))).toMatchObject({ isActive: false, openProjectCount: 1 });
    expect(html).not.toContain('name="address" data-partner-lifecycle');
  });

  it('the stop dialog uses operator wording; Korean mode localizes its buttons with the existing form props', async () => {
    const read = { kind: 'ok', accounts: [account()] } as const;
    const jaHtml = render(<PartnerContactsScreen read={read} />);
    expect(jaHtml).toContain('開いている案件がある顧客は、使用停止にできません。');
    expect(jaHtml).not.toContain('APIが停止をことわります');
    expect(jaHtml).toContain('使用停止にする');
    expect(HANGUL.test(jaHtml)).toBe(false);

    const koHtml = render(
      <RenderedContextProvider value={{ projectId: 'project-a', showKorean: true, lang: 'ko' }}>
        <PartnerContactsScreen read={read} showKorean />
      </RenderedContextProvider>
    );
    expect(koHtml).toContain('사용을 정지합니다');
    expect(koHtml).toContain('開いている案件がある顧客は、使用停止にできません。');
    expect(koHtml).not.toContain('APIが停止をことわります');
    const koStoppedHtml = render(
      <RenderedContextProvider value={{ projectId: 'project-a', showKorean: true, lang: 'ko' }}>
        <PartnerContactsScreen read={{ kind: 'ok', accounts: [account({ isActive: false })] } as const} showKorean />
      </RenderedContextProvider>
    );
    expect(koStoppedHtml).toContain('사용을 다시 시작합니다');
  });

  it('the stop dialog adds Korean body and dialog buttons only in Korean display, without duplicating the confirm label', async () => {
    const read = { kind: 'ok', accounts: [account()] } as const;
    const jaHtml = render(<PartnerContactsScreen read={read} />);
    expect(jaHtml).toContain('この顧客の使用を止めますか？');
    expect(jaHtml).toContain('開いている案件がある顧客は、使用停止にできません。');
    expect(jaHtml).toContain('>キャンセル</button>');
    expect(jaHtml).not.toMatch(HANGUL);

    const koHtml = render(
      <RenderedContextProvider value={{ projectId: 'project-a', showKorean: true, lang: 'ko' }}>
        <PartnerContactsScreen read={read} showKorean />
      </RenderedContextProvider>
    );
    const koreanBody = '이 고객을 새 안건의 고객으로는 선택할 수 없습니다. 기존 안건·이력·서류는 삭제하지 않습니다. 열려 있는 안건이 있는 고객은 사용을 정지할 수 없습니다.';
    expect(koHtml).toContain(koreanBody);
    expect(koHtml).toContain('この顧客の使用を止めますか？');
    expect(koHtml).toContain('사용을 정지합니다');
    expect(koHtml.split('사용을 정지합니다').length - 1).toBe(2);
    expect(koHtml.split('취소').length - 1).toBe(1);

    // Without the Korean props the dialog is byte-for-byte the pre-change optional-prop DOM.
    const commonDialogProps = {
      open: false,
      title: 'この顧客の使用を止めますか？',
      body: '合成顧客 を新しい案件の顧客には選べなくします。既存の案件・履歴・書類は消しません。開いている案件がある顧客は、使用停止にできません。',
      summary: [],
      confirmLabel: '使用停止にする',
      onConfirm: () => undefined,
      onCancel: () => undefined
    };
    const legacyDialog = render(<RenderedContextProvider value={{ projectId: 'project-a', showKorean: false }}><ConfirmDialog {...commonDialogProps} /></RenderedContextProvider>);
    const optionalKoreanDialog = render(
      <RenderedContextProvider value={{ projectId: 'project-a', showKorean: false }}>
        <ConfirmDialog {...commonDialogProps} bodyKo={undefined} confirmLabelKo={undefined} cancelLabelKo={undefined} />
      </RenderedContextProvider>
    );
    expect(optionalKoreanDialog).toBe(legacyDialog);
    expect(optionalKoreanDialog).not.toMatch(HANGUL);
  });

  it('a 403 from the list is the same notice (the API stays the gate); a failed history load shows a line, not an error page', async () => {
    callApi.mockResolvedValue({ ok: false, status: 403, data: { code: 'CEO_ONLY' }, error: 'x', code: 'CEO_ONLY', failure: null });
    expect(visibleText(render(await partnersPage.default()))).toContain('この画面は代表者だけが使います。');
    callApi.mockImplementation(async (url: string) => (url.startsWith('/api/partner-accounts/history') ? fail(500, 'X') : ok({ accounts: [account()] })));
    expect(visibleText(render(await partnersPage.default()))).toContain('履歴を読み込めませんでした。');
  });

  it('the account reader keeps the three fields and drops anything else typed wrong', () => {
    expect(partnerLib.partnerAccountOf(account())).toMatchObject({ postalCode: '100-0005', address: '東京都千代田区丸の内1-2-3', phone: '03-1234-5678' });
    expect(partnerLib.partnerAccountOf(account({ postalCode: 5, address: '', phone: null }))).toMatchObject({ postalCode: null, address: null, phone: null });
  });
});

describe('P7 actions', () => {
  it('create: refuses an empty / long name, a bad postal code and a bad phone before the API; a good form POSTs the normalised-by-API body with the form key and refreshes the list', async () => {
    for (const entries of [{ name: '' }, { name: 'あ'.repeat(201) }, { name: 'X', postalCode: '123' }, { name: 'X', phone: 'abc' }, { name: 'X', address: 'a'.repeat(301) }, { name: 'X', address: '🌷'.repeat(301) }, { name: 'X', externalCode: 'c'.repeat(65) }]) {
      expect((await partnerActions.createPartnerAccountAction(null, form(entries))).ok, JSON.stringify(entries)).toBe(false);
    }
    expect(callApi).not.toHaveBeenCalled();
    // The Web counts code points like the API: 200 emoji (400 UTF-16 units) and 300 emoji pass the local check.
    callApi.mockResolvedValue(ok({ id: ID, name: '新顧客' }, 201));
    const result = await partnerActions.createPartnerAccountAction(null, form({ name: '🌷'.repeat(200), externalCode: '', postalCode: '１００−０００５', address: '🌷'.repeat(300), phone: '03-1234-5678' }));
    expect(result).toMatchObject({ ok: true, changedId: ID });
    expect(callApi).toHaveBeenLastCalledWith('/api/partner-accounts', { method: 'POST', body: { name: '🌷'.repeat(200), externalCode: null, postalCode: '１００−０００５', address: '🌷'.repeat(300), phone: '03-1234-5678' }, idempotencyKey: KEY });
    const newline = await partnerActions.updatePartnerProfileAction(null, form({ accountId: ID, postalCode: '', phone: '', address: '東京都\n千代田区\t丸の内' }));
    expect(newline.ok).toBe(true);
    expect(revalidatePath).toHaveBeenCalledWith('/partners');
  });

  it('create: the API\'s refusal (409 duplicate, 403) is shown, not swallowed', async () => {
    callApi.mockResolvedValue(fail(409, 'PARTNER_ACCOUNT_DUPLICATE'));
    const dup = await partnerActions.createPartnerAccountAction(null, form({ name: '同名' }));
    expect(dup.ok).toBe(false);
    callApi.mockResolvedValue(fail(403, 'CEO_ONLY'));
    expect((await partnerActions.createPartnerAccountAction(null, form({ name: '同名' }))).ok).toBe(false);
  });

  it('edit: a blank field clears (null), a bad value or id is refused before the API, "no change" is said as such', async () => {
    expect((await partnerActions.updatePartnerProfileAction(null, form({ accountId: 'x', phone: '03-1234-5678' }))).ok).toBe(false);
    expect((await partnerActions.updatePartnerProfileAction(null, form({ accountId: ID, postalCode: '12' }))).ok).toBe(false);
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    const saved = await partnerActions.updatePartnerProfileAction(null, form({ accountId: ID, postalCode: '', address: '', phone: '03-1234-5678' }));
    expect(saved.ok).toBe(true);
    expect(callApi).toHaveBeenLastCalledWith(`/api/partner-accounts/${ID}/profile`, { method: 'PATCH', body: { postalCode: null, address: null, phone: '03-1234-5678' }, idempotencyKey: KEY });
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await partnerActions.updatePartnerProfileAction(null, form({ accountId: ID, phone: '03-1234-5678' }))).message).toContain('変更はありません');
  });

  it('identity: saves name and code, clears a blank code, refuses bad values locally, and shows no change / API refusal', async () => {
    expect((await partnerActions.updatePartnerIdentityAction(null, form({ accountId: 'x', name: 'x', externalCode: '' }))).ok).toBe(false);
    for (const entries of [{ name: '', externalCode: '' }, { name: 'あ'.repeat(201), externalCode: '' }, { name: 'x', externalCode: 'c'.repeat(65) }]) {
      expect((await partnerActions.updatePartnerIdentityAction(null, form({ accountId: ID, ...entries }))).ok, JSON.stringify(entries)).toBe(false);
    }
    expect(callApi).not.toHaveBeenCalled();
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    const saved = await partnerActions.updatePartnerIdentityAction(null, form({ accountId: ID, name: '🌷'.repeat(200), externalCode: ' NEW ' }));
    expect(saved).toMatchObject({ ok: true, changedId: ID });
    expect(callApi).toHaveBeenLastCalledWith(`/api/partner-accounts/${ID}/identity`, { method: 'PATCH', body: { name: '🌷'.repeat(200), externalCode: 'NEW' }, idempotencyKey: KEY });
    expect(revalidatePath).toHaveBeenCalledWith('/partners');
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await partnerActions.updatePartnerIdentityAction(null, form({ accountId: ID, name: 'same', externalCode: 'same' }))).message).toContain('変更はありません');
    callApi.mockResolvedValue(fail(409, 'PARTNER_ACCOUNT_DUPLICATE'));
    expect((await partnerActions.updatePartnerIdentityAction(null, form({ accountId: ID, name: 'same', externalCode: '' }))).ok).toBe(false);
  });

  it('activation: sends stop / restart, handles no change and the open-project refusal as an API refusal', async () => {
    callApi.mockResolvedValue(ok({ id: ID, changed: true }));
    const stop = await partnerActions.updatePartnerActivationAction(null, form({ accountId: ID, activation: 'stop' }));
    expect(stop).toMatchObject({ ok: true });
    expect(callApi).toHaveBeenLastCalledWith(`/api/partner-accounts/${ID}/activation`, { method: 'PATCH', body: { isActive: false }, idempotencyKey: KEY });
    const restart = await partnerActions.updatePartnerActivationAction(null, form({ accountId: ID, activation: 'restart' }));
    expect(restart).toMatchObject({ ok: true });
    expect(callApi).toHaveBeenLastCalledWith(`/api/partner-accounts/${ID}/activation`, { method: 'PATCH', body: { isActive: true }, idempotencyKey: KEY });
    expect((await partnerActions.updatePartnerActivationAction(null, form({ accountId: ID, activation: 'x' }))).ok).toBe(false);
    callApi.mockResolvedValue(ok({ id: ID, changed: false }));
    expect((await partnerActions.updatePartnerActivationAction(null, form({ accountId: ID, activation: 'stop' }))).message).toContain('変更はありません');
    callApi.mockResolvedValue(fail(409, 'PARTNER_HAS_OPEN_PROJECTS', '終わっていない案件があるため、この顧客を使用停止にできません。'));
    const refused = await partnerActions.updatePartnerActivationAction(null, form({ accountId: ID, activation: 'stop' }));
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain('終わっていない案件');
  });
});

describe('P7 audit wording', () => {
  it('the project history names the profile change for the representative', () => {
    expect(auditHistory.AUDIT_ACTION_LABELS.PARTNER_PROFILE_UPDATED).toBe('取引先の住所・電話を変更');
    expect(auditHistory.AUDIT_ACTION_LABELS.PARTNER_IDENTITY_UPDATED).toBe('取引先の名前・コードを変更');
    expect(auditHistory.AUDIT_ACTION_LABELS.PARTNER_ACTIVATION_UPDATED).toBe('取引先の使用停止・再開');
  });
});
