/**
 * p7/lowfix (p7-lowfix REPORT.md 「ほかに見つけた物」2): "this answer does not carry the amount" checks.
 *
 * A plain `not.toContain('480000')` on an API answer fails at random: the answer is full of uuids
 * (`01a224cf-e7c6-7426-a867-2dd480000ad2` was seen) and sha256 digests, and their hex digits can hold the
 * amount's digits. The amount as a value is never glued to letters or digits on both sides — it stands
 * as a JSON string or number (`"480000"`, `:480000,`), or next to a currency sign or unit (`¥480000`,
 * `480000円`) — while every hex run of an id or digest is at least 8 characters long, so the amount
 * inside one always has a letter, a digit or `_` next to it. `amountToken` matches the amount only as
 * its own token, so it ignores ids and digests and still catches the amount as a value.
 */
const WORD = '[0-9A-Za-z_]';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The amount (taken literally) as a token of its own: not part of a longer run of letters, digits or `_`. */
export function amountToken(amount: string): RegExp {
  if (!/^[0-9][0-9,.]*[0-9]$/.test(amount)) throw new Error(`amountToken: not an amount: ${JSON.stringify(amount)}`);
  // A uuid's 8-character group (`"12345678-…`) is a hex run with no word character on one side: an
  // amount of 8 plain digits or more could be a whole group, so such an amount needs another check.
  if (/^[0-9]+$/.test(amount) && amount.length >= 8) throw new Error(`amountToken: ${amount} can be a whole uuid group`);
  return new RegExp(`(?<!${WORD})${escapeRegExp(amount)}(?!${WORD})`);
}

/** One pattern for several literal amounts and any extra plain patterns (e.g. `totalAmount`, `¥`). */
export function amountsOrPatterns(amounts: readonly string[], ...patterns: readonly RegExp[]): RegExp {
  return new RegExp([...amounts.map((amount) => amountToken(amount).source), ...patterns.map((pattern) => pattern.source)].join('|'));
}
