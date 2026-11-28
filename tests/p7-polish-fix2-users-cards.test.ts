import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

/**
 * p7/polish fix 2, review L-A: the users list's narrowest table form is 645px wide
 * (fix 1 made the role, state and date pieces unbreakable), so between 391px and
 * 733px the list ran past its card (710–733px newly so). The list now turns into
 * cards up to 740px; from 741px the table fits (measured: fix2-logs/live-*.log).
 * 768px and wider keep the table and the fix-1 padding exactly as before.
 */
const css = readFileSync(new URL('../apps/web/src/app/users/users.css', import.meta.url), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
const block = (query: string): string | null => {
  const start = css.indexOf(`@media ${query} {`);
  if (start < 0) return null;
  let depth = 0;
  for (let i = css.indexOf('{', start); i < css.length; i += 1) {
    if (css[i] === '{') depth += 1;
    if (css[i] === '}') depth -= 1;
    if (depth === 0) return css.slice(start, i + 1);
  }
  return null;
};

describe('L-A: the users list is cards up to 740px, a table from 741px', () => {
  it('the card layout (thead hidden, rows as grids, the list box not scrolling) is under max-width 740px', () => {
    const cards = block('(max-width: 740px)');
    expect(cards).not.toBeNull();
    expect(cards).toMatch(/\.p7-users-table-wrap\s*\{\s*overflow:\s*visible;\s*\}/);
    expect(cards).toMatch(/\.p7-users-table thead\s*\{[^}]*position:\s*absolute;/);
    expect(cards).toMatch(/\.p7-users-table tr\s*\{\s*display:\s*grid;/);
    expect(cards).toMatch(/\.p7-users-table td\s*\{\s*display:\s*grid;\s*grid-template-columns:\s*6\.5em minmax\(0, 1fr\);/);
  });

  it('no other width switches the list to cards (the old 390px query is gone, nothing above 740px)', () => {
    const queries = [...css.matchAll(/@media \(max-width: (\d+)px\)/g)].map((match) => Number(match[1]));
    expect(queries).toEqual([1100, 740]);
  });

  it('the cards come after the 1100px padding rule, so their own padding wins up to 740px', () => {
    expect(css.indexOf('@media (max-width: 1100px)')).toBeGreaterThanOrEqual(0);
    expect(css.indexOf('@media (max-width: 1100px)')).toBeLessThan(css.indexOf('@media (max-width: 740px)'));
  });
});
