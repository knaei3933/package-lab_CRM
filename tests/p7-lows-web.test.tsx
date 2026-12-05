import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it, vi } from 'vitest';

const guidePath = vi.hoisted(() => ({ current: '/p/PRJ-1/orders' }));
vi.mock('next/navigation', () => ({
  usePathname: () => guidePath.current
}));

describe('p7 remaining low fixes (web)', () => {
  it('Y1: every 404-style jump link is a 44px touch target', async () => {
    const css = readFileSync(new URL('../apps/web/src/app/p1.css', import.meta.url), 'utf8');
    expect(css).toMatch(/\.p1-link-list a \{\s*display: inline-flex;\s*min-height: 44px;/);
  });

  it('Y3: a refusal result line is focusable, while a success result is not', async () => {
    const { FormResult } = await import('../apps/web/src/components/form-feedback.js');
    const failed = renderToStaticMarkup(createElement(FormResult, {
      state: { ok: false, message: 'ファイルが再利用されています。' }
    }));
    expect(failed).toContain('tabindex="-1"');
    expect(failed).toContain('role="alert"');
    const source = readFileSync(new URL('../apps/web/src/components/form-feedback.tsx', import.meta.url), 'utf8');
    expect(source).toContain("form.querySelector<HTMLElement>('span.form-result--error[role=\"alert\"]')?.focus()");
    const succeeded = renderToStaticMarkup(createElement(FormResult, {
      state: { ok: true, message: '記録しました。' }
    }));
    expect(succeeded).not.toContain('tabindex=');
  });

  it('viewer dashboard guide no longer promises that order rows open', async () => {
    const { screenGuideFor } = await import('../apps/web/src/lib/navigation.js');
    const viewer = screenGuideFor('/dashboard', 'viewer');
    expect(viewer?.doHere).toContain('行は表示だけです');
    expect(viewer?.doHere).not.toContain('項目を押すと');
    expect(screenGuideFor('/dashboard', 'staff')?.doHere).toContain('項目を押すと');
    // p7/polish D28: the auditor has its own read-only dashboard line now (tests/p7-polish-guides.test.tsx).
    expect(screenGuideFor('/dashboard', 'auditor')?.doHere).not.toContain('項目を押すと');
    expect(screenGuideFor('/dashboard', 'auditor')?.doHere).toContain('監査のため記録・変更はできません');
  });

  it('list guides match what viewer and auditor can actually do', async () => {
    const { SCREEN_GUIDES, screenGuideFor } = await import('../apps/web/src/lib/navigation.js');
    const viewer = screenGuideFor('/orders', 'viewer');
    expect(viewer?.doHere).toContain('行は表示だけです');
    expect(viewer?.doHere).toContain('発注の画面は閲覧権限では開けません');
    expect(viewer?.doHere).not.toContain('新しい発注は');
    expect(viewer?.doHereKo).toContain('행은 표시만입니다');

    const auditor = screenGuideFor('/orders', 'auditor');
    expect(auditor?.doHere).toContain('発注の画面は開けますが');
    expect(auditor?.doHere).toContain('監査のため記録・変更はできません');
    expect(auditor?.doHereKo).toContain('감사를 위해 기록·변경은 할 수 없습니다');

    for (const href of ['/documents', '/approvals', '/maker-po']) {
      expect(screenGuideFor(href, 'viewer')?.doHere).toContain('発注の画面は閲覧権限では開けません');
      expect(screenGuideFor(href, 'auditor')?.doHere).toContain('監査のため記録・変更はできません');
    }
    expect(screenGuideFor('/deliveries', 'viewer')?.doHere).toContain('発注の画面は閲覧権限では開けません');
    // Earlier review N-1: the auditor's /deliveries guide used to fall back to the operator wording.
    const auditorDeliveries = screenGuideFor('/deliveries', 'auditor');
    expect(auditorDeliveries?.doHere).toContain('発注の画面は開けますが');
    expect(auditorDeliveries?.doHere).toContain('監査のため記録・変更はできません');
    expect(auditorDeliveries?.doHereKo).toContain('감사를 위해 기록·변경은 할 수 없습니다');

    for (const role of ['admin', 'staff'] as const) {
      expect(screenGuideFor('/orders', role)).toEqual(SCREEN_GUIDES['/orders']);
    }
  });

  it('the role-aware guide renders both its Japanese fact and Korean gloss', async () => {
    const { ScreenGuideLine } = await import('../apps/web/src/components/ScreenGuide.js');
    const { RenderedContextProvider } = await import('../apps/web/src/components/RenderedContext.js');
    const viewer = renderToStaticMarkup(createElement(
      RenderedContextProvider,
      { value: { projectId: '', showKorean: true } },
      createElement(ScreenGuideLine, { role: 'viewer' })
    ));
    expect(viewer).toContain('発注の画面は閲覧権限では開けません');
    expect(viewer).toContain('발주 화면은 열람 권한으로 열 수 없습니다');
    expect(viewer).toContain('lang="ko"');

    const staff = renderToStaticMarkup(createElement(
      RenderedContextProvider,
      { value: { projectId: '', showKorean: true } },
      createElement(ScreenGuideLine, { role: 'staff' })
    ));
    expect(staff).toContain('新しい発注は');
    expect(staff).not.toContain('발주 화면은 열람 권한으로 열 수 없습니다');
  });

  it.each(['/dashboard', '/orders', '/documents', '/approvals', '/maker-po', '/deliveries'])(
    'every role-specific %s guide carries the matching Korean fact, not only the Japanese one',
    async (path) => {
      const { screenGuideFor } = await import('../apps/web/src/lib/navigation.js');
      const viewer = screenGuideFor(path, 'viewer');
      const auditor = screenGuideFor(path, 'auditor');
      expect(viewer?.doHere).toContain('行は表示だけです');
      expect(viewer?.doHereKo).toContain('행은 표시만입니다');
      expect(viewer?.doHereKo).toContain('열람 권한');
      expect(auditor?.doHere).toContain('監査のため記録・変更はできません');
      expect(auditor?.doHereKo).toContain('감사를 위해 기록·변경은 할 수 없습니다');
    }
  );
});
