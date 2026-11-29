import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

/**
 * p7-decide-accept2 Low-3: the change request's impact quantity has no maximum of its own; the API route
 * (apps/api/src/app.ts) and the screen rule (apps/web/src/lib/change-request-numbers.ts) both read
 * `QUANTITY_MAX` from @kanei/core. The value is the same as the old literal, so the screen rule is pinned by
 * behaviour (a moved shared limit moves the screen's 上限), and both files are pinned by their source: no
 * quantity-limit literal left, and the shared constant imported. Accepting 0 is unchanged (not pinned here,
 * see tests/web-p7-decide.test.tsx).
 */
const MOVED_LIMIT = 5;
vi.mock('@kanei/core/decimal-input', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@kanei/core/decimal-input')>()),
  QUANTITY_MAX: MOVED_LIMIT
}));

const { changeNumberIssue, changeNumberRule } = await import('../apps/web/src/lib/change-request-numbers.js');

// The old literal, in either spelling (with or without `_` separators).
const QUANTITY_LITERAL = /99_?999_?999_?999\.999/;

describe('p7-decide-accept2 Low-3: the impact quantity maximum is QUANTITY_MAX', () => {
  it('the screen rule follows the shared limit (moved to 5 here): 6 is over it, 5 and 0 are not', () => {
    expect(changeNumberRule('impactQuantity').maximum).toBe(MOVED_LIMIT);
    expect(changeNumberIssue('6', 'impactQuantity')).toBe('tooLarge');
    expect(changeNumberIssue('5', 'impactQuantity')).toBe('');
    expect(changeNumberIssue('0', 'impactQuantity')).toBe('');
    // The two amounts keep their own maximum.
    expect(changeNumberIssue('6', 'impactAmount')).toBe('');
  });

  it.each([
    ['apps/api/src/app.ts', /key === 'impactQuantity' \? QUANTITY_MAX : 999_999_999_999\.99/],
    ['apps/web/src/lib/change-request-numbers.ts', /maximum: QUANTITY_MAX,/]
  ])('%s reads QUANTITY_MAX and holds no quantity-limit literal', (file, use) => {
    const source = readFileSync(path.resolve(file), 'utf8');
    expect(source).not.toMatch(QUANTITY_LITERAL);
    expect(source).toMatch(use);
    expect(source).toMatch(/^\s*QUANTITY_MAX,$|import \{ QUANTITY_MAX \} from '@kanei\/core\/decimal-input';/m);
  });
});
