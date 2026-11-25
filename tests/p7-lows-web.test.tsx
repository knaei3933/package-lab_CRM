import { readFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { createElement } from 'react';
import { describe, expect, it } from 'vitest';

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
    expect(screenGuideFor('/dashboard', 'auditor')?.doHere).toContain('項目を押すと');
  });
});
