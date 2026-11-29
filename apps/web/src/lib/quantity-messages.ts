/**
 * p7/decide: the quantity refusals of the server actions, one sentence per
 * field. The same text is put on the field (data-quantity-message) so the
 * browser check shows it before the send. Pure and client-safe.
 */
import { quantityRuleMessage } from '@kanei/core/decimal-input';

/** 「明細2の数量は0より大きい数で、小数は3桁まで入力してください。」 (new orders: both forms). */
export function lineQuantityMessage(lineNumber: number): string {
  return quantityRuleMessage(`明細${lineNumber}の数量`);
}

/** Step 12: one delivered quantity per line of the order. */
export function lineDeliveredQuantityMessage(lineNumber: number): string {
  return quantityRuleMessage(`明細${lineNumber}の納品数量`);
}

/** The single-delivery form (/deliveries). */
export const DELIVERED_QUANTITY_MESSAGE = quantityRuleMessage('納品数量');
