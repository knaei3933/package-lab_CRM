import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/** The stylesheet without its comments (a comma in a comment must not split a selector list). */
const css = (name: string) => readFileSync(new URL(`../apps/web/src/app/${name}`, import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

/** WCAG 2.x relative luminance / contrast of two #rrggbb colours. */
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
function token(name: string): string {
  const match = new RegExp(`--${name}:\\s*(#[0-9a-fA-F]{6})`).exec(css('globals.css'));
  if (!match) throw new Error(`token --${name} not found`);
  return match[1]!;
}
/** The declarations of the last rule whose selector list contains `selector` exactly. */
function declarations(file: string, selector: string): string {
  const rules = [...css(file).matchAll(/([^{}]+)\{([^{}]*)\}/g)];
  const found = rules.filter(([, selectors]) => selectors!.split(',').map((s) => s.trim()).includes(selector));
  return found.map(([, , body]) => body).join(';');
}

describe('D22: the Korean line inside a filled button keeps the button text colour', () => {
  it('the checker itself matches the WCAG examples', () => {
    expect(contrast('#ffffff', '#000000')).toBeCloseTo(21, 5);
    expect(contrast('#767676', '#ffffff')).toBeGreaterThanOrEqual(4.5);
    expect(contrast('#777777', '#ffffff')).toBeLessThan(4.5);
  });

  it('measures what the old rule gave: the grey gloss on red and on blue is far below 4.5:1', () => {
    const grey = token('ink-sub');
    expect(contrast(grey, token('danger'))).toBeLessThan(1.5);
    expect(contrast(grey, token('primary'))).toBeLessThan(1.5);
  });

  it.each(['.ui-button--danger .p1-ko', '.ui-button .p1-ko'])('%s inherits the button colour', (selector) => {
    expect(declarations('ui.css', selector)).toMatch(/(^|;|\s)color:\s*inherit\s*(;|$)/);
  });

  it('white text on the danger and primary fills (also when hovered) reaches WCAG AA 4.5:1', () => {
    const uiCss = css('ui.css');
    expect(declarations('ui.css', '.ui-button--danger')).toMatch(/color:\s*#fff\b/);
    const dangerHover = /\.ui-button--danger:hover[^{]*\{[^}]*background:\s*(#[0-9a-fA-F]{6})/.exec(uiCss)?.[1];
    for (const fill of [token('danger'), token('primary'), token('primary-hover'), dangerHover!]) {
      expect(contrast('#ffffff', fill), fill).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('D21: an ordinary login name is not broken in the middle at 1024px / 768px', () => {
  it('the login-name cell keeps room for an ordinary name (18ch) and still breaks a long one anywhere', () => {
    const cell = declarations('users/users.css', '.p7-users-table tbody th[scope="row"]');
    expect(cell).toMatch(/min-width:\s*18ch/);
    const shared = declarations('users/users.css', '.p7-users-table tbody th');
    expect(shared).toMatch(/overflow-wrap:\s*anywhere/);
  });

  it('the card layout (390px in D21, up to 740px since p7/polish fix 2 L-A) lets the cell shrink again', () => {
    const phone = /@media \(max-width: 740px\) \{([\s\S]*)\}\s*$/.exec(css('users/users.css'))?.[1] ?? '';
    expect(phone).toMatch(/\.p7-users-table tbody th\[scope="row"\]\s*\{[^}]*min-width:\s*0/);
  });
});
