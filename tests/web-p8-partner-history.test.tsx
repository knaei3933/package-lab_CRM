import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p8/lows-ui B9 / B30 (p7-int REMAINING_B): the 「最近の取引先の変更」 history on /partners.
 * - B9: one row reads as one line — the time, then its text right next to it. The shared recipient grid
 *   (`minmax(0, 1fr) auto`) put the text into a far-right column; the history list now has its own columns.
 * - B30: each history name has its Korean gloss, shown only when the display shows Korean (P-7).
 * Only the history part of the screen is touched (the account list and its paging belong to another lane).
 */
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 10_000,
  readSessionToken: async () => 'token',
  readSelectedProjectId: async () => null,
  loadSessionUser: async () => null,
  loadSession: async () => ({ kind: 'anonymous' }),
  callApi: async () => ({ ok: true, status: 200, data: {}, error: null, errorKo: null, code: null, failure: null })
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({
  cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }),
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
const partnerLib = await import('../apps/web/src/lib/partner-contacts.js');

const HANGUL = /[ᄀ-ᇿ㄰-㆏가-힯]/;
const render = (node: ReactNode, showKorean = false) => renderToStaticMarkup(
  <RenderedContextProvider value={{ projectId: '', showKorean }}>{node}</RenderedContextProvider>
).replaceAll('<!-- -->', '');
const event = (action: string, over: Record<string, unknown> = {}) => ({
  id: `ev-${action}`, action, accountId: 'acc-1', accountName: '合成顧客', actorDisplayName: '合成代表',
  occurredAt: '2026-11-25T02:21:25Z', before: null, after: { postalCode: '1000005' }, ...over
});
const screen = (events: ReturnType<typeof event>[], showKorean = false) => render(
  <partners.PartnerContactsScreen read={{ kind: 'ok', accounts: [] }} history={{ kind: 'ok', events }} showKorean={showKorean} />,
  showKorean
);
/** The <li> of one history row. */
const rowOf = (html: string, action: string) => {
  const start = html.indexOf(`<li data-history-action="${action}"`);
  expect(start, action).toBeGreaterThanOrEqual(0);
  return html.slice(start, html.indexOf('</li>', start) + 5);
};

describe('B9: a history row is the time, then the text beside it', () => {
  it('the row holds exactly two parts: the time and one body that carries the name, the change and the actor', () => {
    const row = rowOf(screen([event('PARTNER_ACCOUNT_CREATED')]), 'PARTNER_ACCOUNT_CREATED');
    expect(row).toMatch(/^<li data-history-action="PARTNER_ACCOUNT_CREATED"><time class="p8-history-time" dateTime="2026-11-25T02:21:25Z">[^<]+<\/time><span class="p8-history-body">/);
    expect(row).toMatch(/<span class="p8-history-body">合成顧客: 顧客を登録（合成代表）<span class="p1-muted-inline"> — 郵便番号: 1000005<\/span><\/span><\/li>$/);
  });

  it('the history list has its own columns (time, then the rest) and stacks on a narrow screen', () => {
    const html = screen([event('PARTNER_ACCOUNT_CREATED')]);
    expect(html).toContain('<ul class="p2-recipient-list p8-history-list">');
    const css = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../apps/web/src/app/p2-makers.css'), 'utf8');
    const wide = /\.p2-recipient-list\.p8-history-list > li \{([^}]*)\}/.exec(css);
    expect(wide?.[1]).toContain('grid-template-columns: auto minmax(0, 1fr);');
    const narrow = /@media \(max-width: 640px\) \{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
    expect(narrow).toMatch(/\.p2-recipient-list\.p8-history-list > li \{ grid-template-columns: minmax\(0, 1fr\);/);
  });
});

describe('B30: the history names have their Korean gloss, on a Korean display only', () => {
  it('every history name has a Korean gloss', () => {
    expect(Object.keys(partnerLib.PARTNER_HISTORY_LABELS_KO).sort()).toEqual(Object.keys(partnerLib.PARTNER_HISTORY_LABELS).sort());
    for (const text of Object.values(partnerLib.PARTNER_HISTORY_LABELS_KO)) expect(text).toMatch(HANGUL);
  });

  it('a Japanese-only display has no Hangul; a Korean display adds the gloss after the Japanese name', () => {
    const events = Object.keys(partnerLib.PARTNER_HISTORY_LABELS).map((action) => event(action));
    const ja = screen(events);
    expect(ja).not.toMatch(HANGUL);
    const ko = screen(events, true);
    for (const [action, text] of Object.entries(partnerLib.PARTNER_HISTORY_LABELS_KO)) {
      expect(rowOf(ko, action), action).toContain(`${partnerLib.PARTNER_HISTORY_LABELS[action]}<span class="p1-ko" lang="ko">${text}</span>`);
    }
  });

  it('an unknown action keeps 「記録」 and no gloss', () => {
    const row = rowOf(screen([event('SOMETHING_NEW')], true), 'SOMETHING_NEW');
    expect(row).toContain('合成顧客: 記録（合成代表）');
    expect(row).not.toContain('lang="ko"');
  });
});
