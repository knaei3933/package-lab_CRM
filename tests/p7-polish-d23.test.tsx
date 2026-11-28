import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { PROJECT_CODE_MAX, PROJECT_NAME_MAX, isProjectRouteCode, validateProjectCreateText } from '@kanei/core';
import { parseDisplayName } from '../apps/api/src/user-routes.js';

vi.mock('next/navigation', () => ({ usePathname: () => '/users', useRouter: () => ({ refresh: () => undefined }) }));
vi.mock('next/cache', () => ({ revalidatePath: () => undefined }));

/**
 * p7/polish D23: one way to count text and one trim rule on both paths.
 * Lengths count Unicode code points (as the customer name in p5-routes.ts does),
 * and the project code is checked as typed on the screen too (as the API does).
 */
const EMOJI = '\u{1F600}';
const ASTRAL_LETTER = '\u{20BB7}'; // 𠮷, a letter outside the BMP (two UTF-16 units)

describe('D23: display names count code points (64), not UTF-16 units', () => {
  it('takes 64 emoji (128 UTF-16 units) and refuses 65', () => {
    expect(parseDisplayName(EMOJI.repeat(64))).toEqual({ ok: true, value: EMOJI.repeat(64) });
    expect(parseDisplayName(EMOJI.repeat(65))).toEqual({ ok: false });
    expect(parseDisplayName('x'.repeat(64))).toEqual({ ok: true, value: 'x'.repeat(64) });
    expect(parseDisplayName('x'.repeat(65))).toEqual({ ok: false });
    expect(parseDisplayName(`  ${EMOJI.repeat(64)}  `)).toEqual({ ok: true, value: EMOJI.repeat(64) });
  });

  it('the form lets the browser hold 64 code points of any width (HTML maxlength counts UTF-16 units)', async () => {
    const { UserCreateForm } = await import('../apps/web/src/components/UserForms.js');
    const html = renderToStaticMarkup(createElement(UserCreateForm, { action: async () => null } as never));
    const displayName = /<input[^>]*name="displayName"[^>]*>/.exec(html)?.[0] ?? '';
    expect(displayName).toMatch(/maxLength="128"/i);
  });
});

describe('D23: project code and name count code points on both paths', () => {
  it('takes a 64-letter astral code and a 200-emoji name; refuses 65 and 201', () => {
    expect(PROJECT_CODE_MAX).toBe(64);
    expect(PROJECT_NAME_MAX).toBe(200);
    expect(isProjectRouteCode(ASTRAL_LETTER.repeat(64))).toBe(true);
    expect(isProjectRouteCode(ASTRAL_LETTER.repeat(65))).toBe(false);
    expect(validateProjectCreateText({ code: 'ok', name: EMOJI.repeat(200) })).toEqual({ ok: true, input: { code: 'ok', name: EMOJI.repeat(200) } });
    expect(validateProjectCreateText({ code: 'ok', name: EMOJI.repeat(201) })).toEqual({ ok: false, code: 'PROJECT_NAME_INVALID' });
    expect(validateProjectCreateText({ code: ASTRAL_LETTER.repeat(64), name: 'n' })).toMatchObject({ ok: true });
  });

  it('the screen checks the code as typed, like the API: padding around the code is refused, the name is still trimmed', async () => {
    const lib = await import('../apps/web/src/lib/project-create.js');
    const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const form = (entries: Record<string, string>) => { const data = new FormData(); for (const [k, v] of Object.entries(entries)) data.set(k, v); return data; };
    const base = { name: ' 合成案件 ', endCustomerAccountId: uuid(1), sevenAccountId: uuid(2), makerAccountId: uuid(3) };
    for (const code of [' PRJ-1', 'PRJ-1 ', '\tPRJ-1', 'PRJ-1\n']) {
      const screen = lib.checkProjectInput(form({ ...base, code }));
      const api = validateProjectCreateText({ code, name: base.name });
      expect(api, JSON.stringify(code)).toEqual({ ok: false, code: 'PROJECT_CODE_INVALID' });
      expect(screen, JSON.stringify(code)).toEqual({ ok: false, message: lib.PROJECT_CODE_INVALID_MESSAGE, code: null });
    }
    expect(lib.checkProjectInput(form({ ...base, code: 'PRJ-1' }))).toEqual({ ok: true, input: { ...base, code: 'PRJ-1', name: '合成案件' } });
    expect(lib.checkProjectInput(form({ ...base, code: 'PRJ-1', name: EMOJI.repeat(200) })).ok).toBe(true);
  });
});
