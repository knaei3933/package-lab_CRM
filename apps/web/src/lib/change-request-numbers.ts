/**
 * UI batch F + p7/decide L-4: the three numbers of a controlled change request
 * (影響数量・影響金額・実費). The server action (app/actions.ts) and the browser
 * field check (components/fields.tsx → form-feedback) read the same rule and
 * the same sentences, so a refusal shows before anything is sent. The checks
 * mirror the API (server-batch-f1 R1-9, f2 numeric limits; p7/decide: all three
 * are 0 or more). Pure and client-safe.
 */
import { QUANTITY_MAX } from '@kanei/core/decimal-input';
import type { ActionState } from './types';

export type ChangeNumberKey = 'impactQuantity' | 'impactAmount' | 'actualCost';

export interface ChangeNumberRule {
  key: ChangeNumberKey;
  scale: number;
  maximum: number;
  nonNegative: boolean;
  missing: ActionState;
  invalid: ActionState;
  tooLarge: ActionState;
}

export const CHANGE_NUMBER_RULES: readonly ChangeNumberRule[] = [
  {
    key: 'impactQuantity',
    scale: 3,
    // p7-decide-accept2 Low-3: the one shared quantity limit (@kanei/core decimal-input).
    maximum: QUANTITY_MAX,
    nonNegative: true,
    missing: { ok: false, message: '影響数量を入力してください（影響がなければ0）。' },
    invalid: { ok: false, message: '影響数量は0以上の数で、小数点以下3桁まで入力してください。' },
    tooLarge: { ok: false, message: '影響数量が上限（99,999,999,999.999）を超えています。' }
  },
  {
    key: 'impactAmount',
    scale: 2,
    maximum: 999_999_999_999.99,
    // p7/decide (owner decision 2026-11-29): 0 or more, like the other two (the API repeats it).
    nonNegative: true,
    missing: { ok: false, message: '影響金額を入力してください（影響がなければ0）。' },
    invalid: { ok: false, message: '影響金額は0以上の数で、小数点以下2桁まで入力してください。' },
    tooLarge: { ok: false, message: '影響金額が上限（999,999,999,999.99）を超えています。' }
  },
  {
    key: 'actualCost',
    scale: 2,
    maximum: 999_999_999_999.99,
    nonNegative: true,
    missing: { ok: false, message: '実費を入力してください（実費がなければ0）。' },
    invalid: { ok: false, message: '実費は0以上の数で、小数点以下2桁まで入力してください。' },
    tooLarge: { ok: false, message: '実費が上限（999,999,999,999.99）を超えています。' }
  }
];

export function changeNumberRule(key: ChangeNumberKey): ChangeNumberRule {
  return CHANGE_NUMBER_RULES.find((rule) => rule.key === key)!;
}

/** Half-width digits, no separators: 「１，２００」 → 「1200」. */
export function normalizedNumberText(raw: string): string {
  return raw
    .replace(/[０-９]/g, (digit) => String.fromCharCode(digit.charCodeAt(0) - 0xfee0))
    .replace(/[．]/g, '.')
    .replace(/[－−]/g, '-')
    .replace(/[,，\s]/g, '');
}

/** One typed change-request number under its rule: the number to send, or the refusal. */
export function readChangeNumberText(typed: string, rule: ChangeNumberRule): number | ActionState {
  const raw = normalizedNumberText(typed.trim());
  if (raw.length === 0) return rule.missing;
  if (!/^-?\d+(\.\d+)?$/.test(raw)) return rule.invalid;
  const value = Number(raw);
  if (!Number.isFinite(value) || (rule.nonNegative && value < 0)) return rule.invalid;
  if (Math.abs(value) > rule.maximum) return rule.tooLarge;
  // The digits as typed (review L4: String(1e-7) has no point to count), and as
  // the API counts them on the number actually sent.
  const typedDecimals = raw.split('.')[1]?.replace(/0+$/, '').length ?? 0;
  const sentText = String(value);
  const sentDecimals = Number.isInteger(value) ? 0 : (sentText.split('.')[1]?.length ?? 0);
  if (typedDecimals > rule.scale || sentDecimals > rule.scale || /e/i.test(sentText)) return rule.invalid;
  return value;
}

/**
 * The browser-side check: which refusal a typed value would get ('' when it is
 * accepted, or empty — an empty field is left to `required`).
 */
export function changeNumberIssue(typed: string, key: ChangeNumberKey): '' | 'invalid' | 'tooLarge' {
  if (typed.trim().length === 0) return '';
  const rule = changeNumberRule(key);
  const read = readChangeNumberText(typed, rule);
  if (typeof read === 'number') return '';
  return read === rule.tooLarge ? 'tooLarge' : 'invalid';
}
