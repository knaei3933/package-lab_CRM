import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p8/login-ci Q4: the user creation form says, before anything is sent, that a
 * login name's letter case does not count (Tanaka = tanaka), tied to the field
 * by aria-describedby; the Korean half follows the display language.
 */
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  loadSessionUser: async () => null,
  loadSession: async () => ({ kind: 'anonymous' }),
  callApi: vi.fn()
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, redirect: () => undefined, usePathname: () => '/users' }));

const actions = await import('../apps/web/src/app/users-actions.js');
const forms = await import('../apps/web/src/components/UserForms.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const render = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');

function loginNameHint(showKorean: boolean): string {
  const html = render(
    <RenderedContextProvider value={{ projectId: '', showKorean, lang: showKorean ? 'ja-ko' : 'ja' }}>
      <forms.UserCreateForm action={actions.createUserAction} />
    </RenderedContextProvider>
  );
  const input = /<input[^>]*name="username"[^>]*>/.exec(html)?.[0] ?? '';
  const describedBy = /aria-describedby="([^"]+)"/.exec(input)?.[1];
  expect(describedBy, input).toBeTruthy();
  const start = html.indexOf(`id="${describedBy}"`);
  expect(start).toBeGreaterThan(-1);
  // The hint span holds the Korean span, so read up to the label's end.
  return html.slice(start, html.indexOf('</label>', start));
}

describe('Q4: the user creation form says that letter case does not count', () => {
  it('ties a hint to the login name field that says Tanaka and tanaka are the same', () => {
    const hint = loginNameHint(true);
    expect(hint).toContain('大文字・小文字は区別しません（Tanaka と tanaka は同じです）。');
    expect(hint).toContain('대문자·소문자는 구별하지 않습니다');
  });

  it('with Korean off, the hint has no Hangul', () => {
    const hint = loginNameHint(false);
    expect(hint).toContain('大文字・小文字は区別しません');
    expect(hint).not.toMatch(/[가-힣]/);
  });
});
