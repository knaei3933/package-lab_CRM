import { describe, expect, it } from 'vitest';
import { apiSearchQuery, parseSearchParams, SEARCH_MAX_QUERY_LENGTH, searchHref } from '../apps/web/src/lib/order-search.js';

/** p7/polish D18: the web reads q in the same Unicode form (NFKC) the API searches in. */
describe('D18 (web): the search screen normalizes q like the API', () => {
  it('turns full-width and decomposed spellings into the NFKC text it sends and links', () => {
    const parsed = parseSearchParams({ q: ' ＡＢＣ-Café ' }, 'staff', []);
    expect(parsed.filters.q).toBe('ABC-Café');
    expect(parsed.errors).toEqual([]);
    expect(new URLSearchParams(apiSearchQuery(parsed.filters, null)).get('q')).toBe('ABC-Café');
    expect(new URLSearchParams(searchHref(parsed.filters).split('?')[1]).get('q')).toBe('ABC-Café');
  });

  it('counts the normalized text against the 100-character limit, as the API does', () => {
    expect(SEARCH_MAX_QUERY_LENGTH).toBe(100);
    expect(parseSearchParams({ q: '㍿'.repeat(25) }, 'staff', []).errors).toEqual([]);
    expect(parseSearchParams({ q: '㍿'.repeat(26) }, 'staff', []).errors).toEqual([`コードは${SEARCH_MAX_QUERY_LENGTH}文字までです。`]);
  });

  it('keeps a full-width percent sign as the character the API escapes', () => {
    expect(parseSearchParams({ q: '10％' }, 'admin', []).filters.q).toBe('10%');
  });
});
