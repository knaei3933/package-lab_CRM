/**
 * p7/decide (owner decision 2026-11-29): a quantity finer than its column's
 * scale is refused, never rounded. Every quantity column is numeric(14,3), so
 * the rule is "greater than 0, at most 3 decimal places". Trailing zeros do not
 * count (12.3450 is 12.345), and an exponent form is judged by the value it
 * writes (1e-7 has 7 places).
 *
 * Pure and dependency-free: the API routes, the web server actions and the
 * browser-side field check all read the same rule and the same sentence.
 */

/** Decimal places every quantity column (numeric(14,3)) keeps. */
export const QUANTITY_SCALE = 3;

/**
 * Largest accepted quantity: numeric(14,3) holds 11 integer digits (p7/decide L-1).
 * The former 999,999,999,999.999 (12 digits) passed the route check and then
 * failed in the database (22003 -> the generic DB_INPUT_REJECTED answer).
 */
export const QUANTITY_MAX = 99_999_999_999.999;

/** The rule in the operator's words: used inside every quantity refusal. */
export const QUANTITY_RULE_JA = `0より大きい数で、小数は${QUANTITY_SCALE}桁まで`;

/** The API's INVALID_QUANTITY sentence (and the generic screen sentence). */
export const QUANTITY_INVALID_MESSAGE_JA = `数量は${QUANTITY_RULE_JA}入力してください（例 1000 / 12.5）。`;

/** The same rule for one named field: 「納品数量は0より大きい数で、小数は3桁まで入力してください。」 */
export function quantityRuleMessage(label: string): string {
  return `${label}は${QUANTITY_RULE_JA}入力してください。`;
}

const DECIMAL_TEXT = /^-?(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;

/**
 * Decimal places of a decimal text, exactly as written (no float rounding):
 * trailing zeros do not count and an exponent moves the point. "12.3450" → 3,
 * "1e-7" → 7, "1200e-2" → 0. null when the text is not a plain or exponent
 * decimal (".5", "1,000", "abc").
 */
export function decimalTextPlaces(text: string): number | null {
  const match = DECIMAL_TEXT.exec(text);
  if (!match) return null;
  const digits = `${match[1]}${match[2] ?? ''}`;
  const significant = digits.replace(/0+$/, '');
  if (significant.length === 0) return 0;
  const fractionLength = (match[2]?.length ?? 0) - (match[3] ? Number(match[3]) : 0);
  const trailingZeros = digits.length - significant.length;
  return Math.max(0, fractionLength - trailingZeros);
}

/**
 * Number of decimal places in the shortest decimal text of a finite number,
 * including exponent forms: String(1e-7) is "1e-7", which has no "." but seven
 * decimal places. Without this, a tiny exponent-form value counts as zero places
 * and is stored as zero.
 */
export function decimalPlaces(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return decimalTextPlaces(String(value)) ?? 0;
}

/** A JSON-number quantity the columns can hold exactly: finite, > 0, ≤ max, ≤ 3 places. */
export function isAcceptedQuantity(value: number): boolean {
  return Number.isFinite(value) && value > 0 && value <= QUANTITY_MAX && decimalPlaces(value) <= QUANTITY_SCALE;
}

export type QuantityTextResult =
  | { ok: true; value: number; text: string }
  | { ok: false; reason: 'format' | 'rule' };

/**
 * A typed quantity (already trimmed / half-width): 'format' when it is not a
 * number at all, 'rule' when it is a number the rule refuses. The accepted
 * text is canonical ("12.3450" → "12.345", "1e3" → "1000").
 */
export function parseQuantityText(text: string): QuantityTextResult {
  const places = decimalTextPlaces(text);
  if (places === null) return { ok: false, reason: 'format' };
  const value = Number(text);
  if (!Number.isFinite(value) || value <= 0 || value > QUANTITY_MAX || places > QUANTITY_SCALE) {
    return { ok: false, reason: 'rule' };
  }
  const canonical = value.toFixed(QUANTITY_SCALE).replace(/\.?0+$/, '');
  return { ok: true, value, text: canonical };
}
