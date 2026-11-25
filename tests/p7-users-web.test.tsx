import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * P7 users web: /users is representative-only, the directory is only read for
 * that role, server actions forward narrowly and never attach an Idempotency-Key
 * to a password-returning action. API behavior is separately covered on real DB.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
const revalidatePath = vi.hoisted(() => vi.fn());
const notFound = vi.hoisted(() => vi.fn(() => { throw new Error('NOT_FOUND'); }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  loadSessionUser: async () => session.user,
  loadSession: async () => (session.user ? { kind: 'user', user: session.user } : { kind: 'anonymous' }),
  callApi: (...args: unknown[]) => callApi(...args)
}));
vi.mock('next/cache', () => ({ revalidatePath }));
vi.mock('next/navigation', () => ({ notFound, redirect: () => undefined, usePathname: () => '/users' }));

const navigation = await import('../apps/web/src/lib/navigation.js');
const page = await import('../apps/web/src/app/users/page.js');
const actions = await import('../apps/web/src/app/users-actions.js');
const forms = await import('../apps/web/src/components/UserForms.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const render = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const visible = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
const ok = (data: unknown = null) => ({ ok: true, status: 200, data, error: null, errorKo: null, code: null, failure: null });
const row = {
  id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10',
  username: 'target@example.com',
  displayName: '合成担当',
  role: 'staff',
  isActive: true,
  createdAt: '2026-11-25T00:00:00.000Z',
  updatedAt: '2026-11-25T00:00:00.000Z',
  assignmentCount: 2
};
const createOnce = ['ONE-TIME-PASSWORD', '-VALUE'].join('');
const resetOnce = ['RESET', '-ONCE'].join('');
const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};

beforeEach(() => {
  callApi.mockReset();
  revalidatePath.mockReset();
  notFound.mockClear();
  session.user = { id: 'admin-1', role: 'admin' };
});

describe('/users screen and actions', () => {
  it('shows the representative the add form and all lifecycle controls; the password input is absent before an action', async () => {
    callApi.mockResolvedValue(ok({ users: [row] }));
    const html = render(await page.default());
    expect(html).toContain('利用者の管理');
    expect(html).toContain('name="username"');
    expect(html).toContain('target@example.com');
    expect(html).toContain('パスワード出しなおし');
    expect(html).toContain('役割を変える');
    expect(html).not.toContain('p7-users-password-value');
    expect(callApi).toHaveBeenCalledWith('/api/users');
  });

  it('gives a non-admin neither menu entry, directory data, nor server-action execution', async () => {
    expect(navigation.navHrefsForRole('admin')).toContain('/users');
    for (const role of ['staff', 'viewer', 'auditor'] as const) {
      expect(navigation.navHrefsForRole(role)).not.toContain('/users');
      session.user = { id: 'u', role };
      await expect(actions.createUserAction(null, form({ username: 'x', displayName: 'x', role: 'staff' }))).rejects.toThrow('NOT_FOUND');
      expect(notFound).toHaveBeenCalledTimes(1);
      expect(callApi).not.toHaveBeenCalled();
      notFound.mockClear();
    }
    session.user = { id: 'u', role: 'staff' };
    await expect(page.default()).rejects.toThrow('NOT_FOUND');
    expect(callApi).not.toHaveBeenCalled();
  });

  it('create forwards only username/displayName/role, no Idempotency-Key, and returns the one-time password to this form state', async () => {
    callApi.mockResolvedValue(ok({ user: { id: row.id }, initialPassword: createOnce }));
    const state = await actions.createUserAction(null, form({ username: ' new@example.com ', displayName: ' 新さん ', role: 'viewer', role2: 'admin', passwordHash: 'bad' }));
    expect(state).toMatchObject({ ok: true, oneTimePassword: createOnce });
    const [url, options] = callApi.mock.calls.at(-1)!;
    expect(url).toBe('/api/users');
    expect(options.method).toBe('POST');
    expect(options.body).toEqual({ username: 'new@example.com', displayName: '新さん', role: 'viewer' });
    expect(options.idempotencyKey).toBeUndefined();
    expect(revalidatePath).toHaveBeenCalledWith('/users');
    const initial = render(<forms.UserCreateForm action={actions.createUserAction} />);
    expect(initial).not.toContain('はじめのパスワード');
    expect(initial).not.toContain(createOnce);
    expect(render(<forms.PasswordOnce password={createOnce} />)).toContain('はじめのパスワード');
  });

  it('password reset uses an encoded UUID and no idempotency key; lifecycle actions target the exact user', async () => {
    callApi.mockResolvedValue(ok({ user: { id: row.id }, oneTimePassword: resetOnce }));
    const reset = await actions.resetPasswordAction(null, form({ userId: row.id }));
    expect(reset).toMatchObject({ ok: true, oneTimePassword: resetOnce });
    expect(callApi).toHaveBeenLastCalledWith(`/api/users/${row.id}/password-reset`, { method: 'POST' });
    callApi.mockResolvedValue(ok({ user: { id: row.id } }));
    await actions.deactivateUserAction(null, form({ userId: row.id }));
    expect(callApi).toHaveBeenLastCalledWith(`/api/users/${row.id}/deactivate`, { method: 'POST' });
    await actions.resumeUserAction(null, form({ userId: row.id }));
    expect(callApi).toHaveBeenLastCalledWith(`/api/users/${row.id}/resume`, { method: 'POST' });
    await actions.changeRoleAction(null, form({ userId: row.id, role: 'auditor' }));
    expect(callApi).toHaveBeenLastCalledWith(`/api/users/${row.id}/role`, { method: 'PATCH', body: { role: 'auditor' } });
    expect(revalidatePath).toHaveBeenCalledTimes(4);
  });

  it('renders destructive controls with accessible names and 44px CSS contract in its stylesheet', async () => {
    const html = render(
      <>
        <forms.UserResetForm userId={row.id} displayName={row.displayName} action={actions.resetPasswordAction} />
        <forms.UserStateForm userId={row.id} displayName={row.displayName} action={actions.deactivateUserAction} suspend />
        <forms.UserRoleForm userId={row.id} displayName={row.displayName} currentRole="staff" action={actions.changeRoleAction} />
      </>
    );
    expect(html).toContain('aria-label="合成担当 のパスワードを出しなおす"');
    expect(html).toContain('合成担当 を停止しますか？');
    const css = await (await import('node:fs/promises')).readFile(new URL('../apps/web/src/app/users/users.css', import.meta.url), 'utf8');
    expect(css).toContain('min-height: 44px');
    expect(css).toContain('overflow-wrap: anywhere');
    expect(css).toContain('word-break: break-word');
  });

  it('warns in Japanese and Korean that changing a role to auditor requires a new login', () => {
    const staff = forms.roleChangeConfirmText('合成担当', 'staff');
    const auditor = forms.roleChangeConfirmText('合成担当', 'auditor');
    expect(staff.body).toContain('すぐ新しい役割で判断されます');
    expect(staff.body).not.toContain('ログインしなおし');
    expect(auditor.body).toContain('監査（auditor）に変えると、その人はログインしなおしになります');
    expect(auditor.bodyKo).toContain('감사(auditor)로 바꾸면 그 사용자는 다시 로그인해야 합니다');
  });

  it('uses the shared ConfirmDialog, not window.confirm, for password reset with Japanese and Korean copy', async () => {
    const html = render(
      <RenderedContextProvider value={{ projectId: '', showKorean: true, lang: 'ja-ko' }}>
        <forms.UserResetForm userId={row.id} displayName={row.displayName} action={actions.resetPasswordAction} />
      </RenderedContextProvider>
    );
    expect(html).toContain('dialog');
    expect(html).toContain('パスワードを出しなおしますか？');
    expect(html).toContain('현재 로그인은 모두 종료됩니다');
    expect(html).toContain('出しなおす');
    expect(html).toContain('재발급');
    expect(html).not.toContain('window.confirm');
    const source = await (await import('node:fs/promises')).readFile(new URL('../apps/web/src/components/UserForms.tsx', import.meta.url), 'utf8');
    expect(source).not.toContain('window.confirm');
  });
});
