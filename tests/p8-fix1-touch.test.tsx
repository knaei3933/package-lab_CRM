import { readFileSync } from 'node:fs';
import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

/**
 * p8/fix1 L-1: touch sizes and the phone keyboard.
 *  - the audit CSV's two date fields and its button are 44px high (they were 32px at 390px);
 *  - the order-code and project-code links of a /search result row are 44px high (18px and 24px before);
 *  - the customer phone field asks for the telephone keyboard (inputMode="tel").
 * The 390px measurement on a real page is in the REPORT; this file keeps the rule from drifting back.
 */
const session = vi.hoisted(() => ({ user: { id: 'u-admin', role: 'admin', displayName: '合成代表' } as { id: string; role: string; displayName: string } }));
vi.mock('../apps/web/src/lib/api.js', () => ({
  SESSION_COOKIE: 'kanei_mvp_session',
  PROJECT_COOKIE: 'kanei_web_project',
  apiBaseUrl: 'http://api.test',
  apiTimeoutMs: () => 1000,
  readSessionToken: async () => 'token',
  loadSessionUser: async () => session.user,
  loadSession: async () => ({ kind: 'user', user: session.user }),
  callApi: async (path: string) => ({
    ok: true, status: 200, error: null, errorKo: null, code: null, failure: null,
    data: path.startsWith('/api/partner-accounts') ? { accounts: [{ id: 'a1', name: '合成顧客A社', role: 'end_customer', externalCode: 'C-1', contactEmail: null, postalCode: null, address: null, phone: '03-1234-5678', isActive: true, projectCodes: [], openProjectCount: 0 }], history: [] } : {}
  })
}));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));
vi.mock('next/headers', () => ({ cookies: async () => ({ get: () => undefined, set: () => undefined, delete: () => undefined }), headers: async () => ({ get: () => null }) }));
vi.mock('next/navigation', () => ({ redirect: () => undefined, notFound: () => undefined, usePathname: () => '/partners', useRouter: () => ({ refresh: () => undefined }), useSearchParams: () => new URLSearchParams() }));

const css = (path: string) => readFileSync(new URL(`../apps/web/src/${path}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
/** The declarations of every rule whose selector list contains `selector` exactly. */
function declarations(file: string, selector: string): string {
  return [...css(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)]
    .filter(([, selectors]) => selectors!.split(',').map((s) => s.trim()).includes(selector))
    .map(([, , body]) => body).join(';');
}
/** `min-height` of a declaration block in px (rem = 16px). */
function minHeightPx(body: string): number {
  const match = /min-height:\s*([\d.]+)(px|rem)/.exec(body);
  if (!match) return 0;
  return Number(match[1]) * (match[2] === 'rem' ? 16 : 1);
}

describe('L-1: 44px touch targets (rules)', () => {
  it.each(["input[type='date']", 'button'].map((tail) => `.p7-csv-audit ${tail}`))('the audit CSV control %s is at least 44px high', (selector) => {
    expect(minHeightPx(declarations('app/p7-pay.css', selector))).toBeGreaterThanOrEqual(44);
  });

  it.each(['.p7-search-result tbody th a', '.p7-search-result tbody td a'])('the search result link %s is at least 44px high and a flex box (so the height applies)', (selector) => {
    const body = declarations('screens/search.css', selector);
    expect(minHeightPx(body)).toBeGreaterThanOrEqual(44);
    expect(body).toMatch(/display:\s*inline-flex/);
  });
});

describe('L-1: the customer phone field asks for the telephone keyboard', () => {
  it('the phone input of the customer form carries inputmode="tel"; the postal code stays numeric', async () => {
    const { default: PartnersPage } = await import('../apps/web/src/app/partners/page.js');
    const element = (await PartnersPage()) as ReactNode;
    const html = renderToStaticMarkup(element).replaceAll('<!-- -->', '');
    const inputs = [...html.matchAll(/<input[^>]*>/g)].map((match) => match[0]);
    const phones = inputs.filter((tag) => /name="phone"/.test(tag));
    expect(phones.length).toBeGreaterThan(0);
    for (const tag of phones) expect(tag).toMatch(/inputMode="tel"|inputmode="tel"/i);
    const postal = inputs.filter((tag) => /name="postalCode"/.test(tag));
    expect(postal.length).toBeGreaterThan(0);
    for (const tag of postal) expect(tag).toMatch(/inputMode="numeric"|inputmode="numeric"/i);
  });
});
