import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 1, review L-3: a display name of 65 or more code points went to
 * the API, which answered 422, and the screen said only 「入力内容に誤りがあります」.
 * The server action now counts the name the way the API does (one shared
 * function in @kanei/core) and names the field and its limit itself; the field
 * shows the limit before anything is sent.
 */
const session = vi.hoisted(() => ({ user: null as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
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
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', () => ({ notFound, redirect: () => undefined, usePathname: () => '/users' }));

const actions = await import('../apps/web/src/app/users-actions.js');
const forms = await import('../apps/web/src/components/UserForms.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
const { parseDisplayName } = await import('../apps/api/src/user-routes.js');
const core = await import('@kanei/core/user-input');

const render = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const form = (entries: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(entries)) data.set(key, value);
  return data;
};
const created = { ok: true, status: 201, data: { user: { id: 'u-new' }, initialPassword: ['P', 'W', '-', 'X'].join('') }, error: null, code: null };
const refusedByApi = { ok: false, status: 422, data: null, error: '入力内容に誤りがあります。', code: 'VALIDATION_FAILED' };

const EMOJI = '\u{1F600}';
const KANJI_ASTRAL = '\u{20BB7}'; // 𠮷, two UTF-16 units
const ACCENT = 'é'; // two code points

beforeEach(() => {
  callApi.mockReset();
  callApi.mockImplementation(async (path: string, init?: { body?: { displayName?: string } }) => {
    // stand-in for the API: the same rule as the real route (shared function)
    if (path === '/api/users' && !parseDisplayName(init?.body?.displayName).ok) return refusedByApi;
    return created;
  });
  notFound.mockClear();
  session.user = { id: 'admin-1', role: 'admin' };
});

const create = (displayName: string) => actions.createUserAction(null, form({ username: 'fix1_user', displayName, role: 'staff' }));

describe('L-3: the display name limit, said by the screen', () => {
  it.each([
    ['65 emoji', EMOJI.repeat(65), 65],
    ['65 ASCII letters', 'a'.repeat(65), 65],
    ['100 ASCII letters', 'a'.repeat(100), 100],
    ['65 astral kanji (130 UTF-16 units)', KANJI_ASTRAL.repeat(65), 65],
    ['33 combining pairs (66 code points)', ACCENT.repeat(33), 66]
  ])('%s: refused on the web with the field, the limit and the count; the API is not asked', async (_label, value, count) => {
    const answer = await create(value);
    expect(answer.ok).toBe(false);
    expect(answer.message).toBe(`表示名は64文字までです（いま${count}文字）。短くしてから追加してください。`);
    expect(answer.messageKo).toBe(`표시 이름은 64자까지입니다(지금 ${count}자). 줄인 뒤 추가하세요.`);
    expect(answer.code).toBe('VALIDATION_FAILED');
    expect(answer.settled).toBe(true);
    expect(callApi).not.toHaveBeenCalled();
  });

  it.each([
    ['64 emoji', EMOJI.repeat(64)],
    ['64 astral kanji (128 UTF-16 units)', KANJI_ASTRAL.repeat(64)],
    ['32 combining pairs (64 code points)', ACCENT.repeat(32)],
    ['64 letters with spaces around (trimmed first, like the API)', `  ${'a'.repeat(64)}　`]
  ])('%s: sent to the API as before', async (_label, value) => {
    const answer = await create(value);
    expect(callApi).toHaveBeenCalledTimes(1);
    expect(callApi.mock.calls[0]![1].body.displayName).toBe(value.trim());
    expect(answer.ok).toBe(true);
  });

  it('asks who is acting before it counts: a non-admin gets 404 even for a long name', async () => {
    session.user = { id: 'u', role: 'staff' };
    await expect(create(EMOJI.repeat(65))).rejects.toThrow('NOT_FOUND');
    expect(callApi).not.toHaveBeenCalled();
  });

  it('the web and the API count with the one shared function and agree on every edge', () => {
    expect(core.DISPLAY_NAME_MAX).toBe(64);
    for (const value of [EMOJI.repeat(64), EMOJI.repeat(65), KANJI_ASTRAL.repeat(64), KANJI_ASTRAL.repeat(65), ACCENT.repeat(32), `${ACCENT.repeat(32)}x`, 'a'.repeat(64), 'a'.repeat(65)]) {
      const withinOnWeb = core.displayNameLength(value) <= core.DISPLAY_NAME_MAX;
      expect(parseDisplayName(value).ok, value).toBe(withinOnWeb);
    }
    expect(core.displayNameLength(EMOJI.repeat(3))).toBe(3);
    expect(core.displayNameLength(KANJI_ASTRAL)).toBe(1);
    expect(core.displayNameLength(ACCENT)).toBe(2);
  });

  it('the add form shows the limit next to the field (ja and ko) and ties it to the input', () => {
    // P-7 (p8/fix1): the Korean half follows the display language, so the form is drawn with it on, and once with it off.
    const hintOf = (showKorean: boolean) => {
      const html = render(<RenderedContextProvider value={{ projectId: '', showKorean, lang: showKorean ? 'ja-ko' : 'ja' }}><forms.UserCreateForm action={actions.createUserAction} /></RenderedContextProvider>);
      const input = /<input[^>]*name="displayName"[^>]*>/.exec(html)?.[0] ?? '';
      const describedBy = /aria-describedby="([^"]+)"/.exec(input)?.[1];
      expect(describedBy).toBeTruthy();
      return new RegExp(`<[a-z]+ id="${describedBy}"[^>]*>(.*?)</[a-z]+>`).exec(html)?.[1] ?? '';
    };
    const hint = hintOf(true);
    expect(hint).toContain('64文字まで');
    expect(hint).toContain('64자까지');
    expect(hintOf(false)).toContain('64文字まで');
    expect(hintOf(false)).not.toContain('64자까지');
  });
});
