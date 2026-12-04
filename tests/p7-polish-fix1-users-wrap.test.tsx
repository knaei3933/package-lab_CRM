import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7/polish fix 1, review L-1: at 768px the users list broke the 追加日 inside the
 * number (「2026/1｜1/28｜20:40」, read as January) and 「担当/者」「使用/中」. The date
 * and the time are now two unbreakable pieces, so the cell can break only
 * between them; the role and the state are one unbreakable word each.
 * The real screens at 1024px and 768px are in fix1-evidence/.
 */
const session = vi.hoisted(() => ({ user: { id: 'admin-1', role: 'admin' } as { id: string; role: string } | null }));
const callApi = vi.hoisted(() => vi.fn());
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
vi.mock('next/navigation', () => ({ notFound: () => { throw new Error('NOT_FOUND'); }, redirect: () => undefined, usePathname: () => '/users' }));

const page = await import('../apps/web/src/app/users/page.js');
const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');

const render = (node: ReactNode) => renderToStaticMarkup(node).replaceAll('<!-- -->', '');
const css = readFileSync(new URL('../apps/web/src/app/users/users.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const row = (over: Record<string, unknown> = {}) => ({
  id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c10', username: 'staff_composite_x', displayName: '合成担当', role: 'staff', isActive: true,
  createdAt: '2026-11-28T11:40:00.000Z', updatedAt: '2026-11-28T11:40:00.000Z', assignmentCount: 2, ...over
});
const cell = (html: string, label: string) => new RegExp(`<td data-label="${label}"[^>]*>(.*?)</td>`).exec(html)?.[1] ?? null;

async function listHtml(rows: unknown[], showKorean = false) {
  callApi.mockResolvedValue({ ok: true, status: 200, data: { users: rows }, error: null, code: null });
  // P-7: the Korean gloss follows the display language, so the screen is drawn inside the display context.
  return render(<RenderedContextProvider value={{ projectId: '', showKorean, lang: showKorean ? 'ja-ko' : 'ja' }}>{await page.default()}</RenderedContextProvider>);
}

describe('L-1: the users list breaks a cell only where a reader expects it', () => {
  const pieces = (year: string, day: string, time: string) =>
    `<span class="p7-users-date"><span class="p7-users-nowrap">${year}</span><wbr/><span class="p7-users-nowrap">${day}</span> <span class="p7-users-nowrap">${time}</span></span>`;

  it('追加日 (Japan time): 「2026/」「11/28」「20:40」 are unbreakable pieces, breakable only between them, in one wrapper', async () => {
    const html = await listHtml([row()]);
    expect(cell(html, '追加日')).toBe(pieces('2026/', '11/28', '20:40'));
  });

  it('追加日 across the Japan day boundary and an unreadable value', async () => {
    const html = await listHtml([row({ createdAt: '2026-01-31T15:05:00.000Z' })]);
    expect(cell(html, '追加日')).toBe(pieces('2026/', '02/01', '0:05'));
    expect(cell(await listHtml([row({ createdAt: 'not-a-date' })]), '追加日')).toBe('—');
  });

  it('役割 and 状態 are one unbreakable word each', async () => {
    const html = await listHtml([row(), row({ id: '0f6c2c3e-9a51-4b8e-8d1c-2b7f1e6a9c11', role: 'viewer', isActive: false })]);
    const roles = [...html.matchAll(/<td data-label="役割"[^>]*>(.*?)<\/td>/g)].map((m) => m[1]);
    expect(roles).toEqual(['<span class="p7-users-nowrap">担当者</span>', '<span class="p7-users-nowrap">閲覧者</span>']);
    const states = [...html.matchAll(/<td data-label="状態"[^>]*>(.*?)<\/td>/g)].map((m) => m[1]);
    expect(states).toEqual([
      '<span class="p7-users-active p7-users-nowrap">使用中</span>',
      '<span class="p7-users-inactive p7-users-nowrap">停止中</span>'
    ]);
  });

  it('the reset button label stays one word (the narrower 操作 column broke it into 「パスワード出しなお｜し」)', async () => {
    const html = await listHtml([row()], true);
    expect(html).toContain('<span class="p7-users-nowrap">パスワード出しなおし</span> <span class="p7-users-ko" lang="ko">비밀번호 재발급</span>');
    // a reader whose display shows no Korean gets the same unbreakable word and no gloss (p8/fix1 M-2)
    const japaneseOnly = await listHtml([row()]);
    expect(japaneseOnly).toContain('<span class="p7-users-nowrap">パスワード出しなおし</span>');
    expect(japaneseOnly).not.toMatch(/[\uAC00-\uD7A3]/);
  });

  it('the stylesheet keeps those pieces whole, trims the side padding only between 391px and 1100px, and keeps the D21 login-name rule', () => {
    const rule = /\.p7-users-nowrap\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/white-space:\s*nowrap/);
    expect(/\.p7-users-table tbody th\[scope="row"\]\s*\{[^}]*min-width:\s*18ch/.test(css)).toBe(true);
    const narrow = /@media \(max-width: 1100px\) \{([\s\S]*?)\}\s*\}/.exec(css)?.[1] ?? '';
    expect(narrow).toMatch(/\.p7-users-table th,\s*\.p7-users-table td\s*\{\s*padding-inline:\s*0\.375rem;/);
    // the cards (390px in fix 1, 740px since fix 2 L-A) come later in the file and set their own padding
    expect(css.indexOf('@media (max-width: 1100px)')).toBeLessThan(css.indexOf('@media (max-width: 740px)'));
  });
});
