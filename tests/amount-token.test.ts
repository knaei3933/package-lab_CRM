/**
 * p7/lowfix: tests/helpers/amount-token.ts, without random values. The answer below has the shape of the
 * auditor's audit-history answer that failed once in tests/p2-server.test.ts (its uuid held `480000`);
 * the ids and the digest are fixed so that each one holds an amount's digits.
 */
import { describe, expect, it } from 'vitest';
import { amountToken, amountsOrPatterns } from './helpers/amount-token.js';

const UUID_WITH_AMOUNT = '01a224cf-e7c6-7426-a867-2dd480000ad2';
const UUID_STARTING_WITH_AMOUNT = '480000ab-0000-7000-8000-000000000001';
const UUID_ENDING_WITH_AMOUNT = '01a224cf-0000-7000-8000-ffffff480000';
const UUID_WITH_OTHER_AMOUNT = '01a224cf-9876-7654-a987-6543210f9876';
const DIGEST_WITH_AMOUNT = `${'a'.repeat(20)}480000${'b'.repeat(18)}987654${'c'.repeat(20)}`;

const auditorAnswer = JSON.stringify({
  projectId: '01a224cf-d9de-7cff-b255-807d70b671ae',
  count: 3,
  events: [
    { id: UUID_WITH_AMOUNT, action: 'SEVEN_PO_CREATED', entityType: 'seven_purchase_order', entityId: UUID_STARTING_WITH_AMOUNT, requestMetadata: { operation: 'seven_po:verify' } },
    { id: UUID_ENDING_WITH_AMOUNT, action: 'MAKER_PO_CREATED', entityType: 'maker_purchase_order', entityId: UUID_WITH_OTHER_AMOUNT, afterState: { status: 'draft' } },
    { id: '01a224cf-0000-7000-8000-000000000002', action: 'DOCUMENT_UPLOADED', entityType: 'document', entityId: DIGEST_WITH_AMOUNT }
  ]
});

describe('amountToken ignores ids and digests (fixed values, no randomness)', () => {
  it('the fixed answer really holds the digits: the old `not.toContain` form fails on it', () => {
    expect(() => expect(auditorAnswer).not.toContain('480000')).toThrow();
    expect(() => expect(auditorAnswer).not.toContain('987654')).toThrow();
    expect(() => expect(auditorAnswer).not.toMatch(/480000|totalAmount/)).toThrow();
  });

  it('the new form passes on the same answer', () => {
    expect(auditorAnswer).not.toMatch(amountToken('480000'));
    expect(auditorAnswer).not.toMatch(amountToken('987654'));
    expect(auditorAnswer).not.toMatch(amountsOrPatterns(['480000', '987654'], /totalAmount/, /snapshotSha256/));
    // p7-lowfix-accept2 L-B: upper-case hex (`A-F`) touches the amount too (mutant H10, `HEX` without `A-F`).
    expect(auditorAnswer.replace(DIGEST_WITH_AMOUNT, DIGEST_WITH_AMOUNT.toUpperCase())).toContain(DIGEST_WITH_AMOUNT.toUpperCase());
    expect(auditorAnswer.replace(DIGEST_WITH_AMOUNT, DIGEST_WITH_AMOUNT.toUpperCase())).not.toMatch(amountToken('480000'));
  });

  // p7-stack3-accept Low-2: upper-case hex on one side only (mutant H10b, `HEX` without `A`, survived the line above,
  // as the `B` on the other side still touched the amount). Each of `A`-`F`, before and after, on its own.
  it('upper-case hex on one side only still touches the amount (p7-stack3-accept Low-2)', () => {
    expect('ABCDEF480000').not.toMatch(amountToken('480000'));
    expect('480000ABCDEF').not.toMatch(amountToken('480000'));
    for (const letter of ['A', 'B', 'C', 'D', 'E', 'F']) {
      expect(`${letter}480000`, `${letter} before`).not.toMatch(amountToken('480000'));
      expect(`480000${letter}`, `${letter} after`).not.toMatch(amountToken('480000'));
      expect(`-${letter}480000-`, `${letter} before, plain text around`).not.toMatch(amountToken('480000'));
    }
  });
});

describe('amountToken still catches the amount as a value', () => {
  const leaks = [
    ['a JSON string', JSON.stringify({ id: UUID_WITH_AMOUNT, afterState: { totalAmount: '480000' } })],
    ['a JSON number', JSON.stringify({ id: UUID_WITH_AMOUNT, afterState: { totalAmount: 480000 } })],
    ['a decimal string', JSON.stringify({ afterState: { totalAmount: '480000.00' } })],
    ['next to a currency sign', '<td>¥480000</td>'],
    ['next to a unit', '<td>480000円</td>'],
    ['inside a sentence', '金額 480000 を確認してください'],
    ['at the very start and end of the text', '480000'],
    // p7-lowfix-accept1 M-1: the shapes the first boundary ([0-9A-Za-z_]) missed (mutants A3, A4, A5, A7).
    ['after a line break in a note (JSON `\\n`)', JSON.stringify({ afterState: { note: '請求額:\n480000円' } })],
    ['after a tab in a note (JSON `\\t`)', JSON.stringify({ afterState: { note: '\t480000' } })],
    ['glued to a non-hex currency code', JSON.stringify({ afterState: { note: 'JPY480000' } })],
    ['after `_` in a file name', JSON.stringify({ afterState: { fileName: '見積_480000円.pdf' } })],
    // p7-lowfix-accept1 L-3: a negative amount (mutant H3, `-` counted as touching).
    ['a negative JSON number', JSON.stringify({ d: -480000 })]
  ] as const;

  it.each(leaks)('%s', (_shape, text) => {
    expect(text).toMatch(amountToken('480000'));
    expect(() => expect(text).not.toMatch(amountToken('480000'))).toThrow();
  });

  it('a formatted amount is matched literally (the comma is not a wildcard), the dot too', () => {
    expect('合計 480,000 円').toMatch(amountToken('480,000'));
    expect('480a000').not.toMatch(amountToken('480,000'));
    expect('300x000').not.toMatch(amountToken('300.000'));
    expect('300.000').toMatch(amountToken('300.000'));
  });

  it('known blind spots (written down, not caught): the amount touching a hex character', () => {
    // After the JSON escapes \b, \f and \u00XX, and glued to a word that ends or starts in a-f.
    // p7-lowfix-accept2 L-A: %-encoded text (a URL, `filename*`) — every `%XX` ends in a hex character.
    for (const text of [JSON.stringify({ note: '\b480000' }), JSON.stringify({ note: '\f480000' }), JSON.stringify({ note: '\u0001480000' }), 'quote480000.pdf', 'Fee480000', '480000e', '%E7%A9%8D480000']) {
      expect(text, text).not.toMatch(amountToken('480000'));
    }
  });

  it('%-encoded text (a URL, `filename*`) is checked after decodeURIComponent, where the amount is caught', () => {
    const encoded = '%E7%A9%8D480000'; // encodeURIComponent('積480000')
    expect(encoded).not.toMatch(amountToken('480000'));
    expect(decodeURIComponent(encoded)).toBe('積480000');
    expect(decodeURIComponent(encoded)).toMatch(amountToken('480000'));
  });

  it('a longer number is another amount, not this one', () => {
    expect('"4800000"').not.toMatch(amountToken('480000'));
    expect('"1480000"').not.toMatch(amountToken('480000'));
  });

  it('amountsOrPatterns keeps the plain patterns as they are', () => {
    const pattern = amountsOrPatterns(['480000'], /totalAmount/, /JPY|円/);
    expect('{"totalAmount":null}').toMatch(pattern);
    expect('JPY').toMatch(pattern);
    expect('{"price":"480000"}').toMatch(pattern);
    expect(JSON.stringify({ id: UUID_WITH_AMOUNT })).not.toMatch(pattern);
  });

  it('refuses what is not an amount, and an amount long enough to be a whole uuid group', () => {
    expect(() => amountToken('abc')).toThrow('not an amount');
    expect(() => amountToken('')).toThrow('not an amount');
    expect(() => amountToken('12345678')).toThrow('whole uuid group');
    expect(() => amountToken('1234567')).not.toThrow();
  });
});
