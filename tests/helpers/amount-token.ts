/**
 * p7/lowfix (p7-lowfix REPORT.md 「ほかに見つけた物」2): "this answer does not carry the amount" checks.
 *
 * A plain `not.toContain('480000')` on an API answer fails at random: the answer is full of uuids
 * (`01a224cf-e7c6-7426-a867-2dd480000ad2` was seen) and sha256 digests, and their hex digits can hold the
 * amount's digits. Every hex run of an id or digest is at least 8 characters long, so the amount inside
 * one always has a hex character (`0-9`, `a-f`, `A-F`) next to it. `amountToken` matches the amount only
 * when no hex character touches it, so it ignores ids and digests.
 *
 * p7-lowfix-accept1 M-1: only hex characters count as "touching" — not every letter, digit or `_`. A real
 * leak can sit right after a JSON escape (`\n480000`, `\t480000` for a line break or tab in a note), after
 * `_` (`見積_480000円.pdf`), or glued to a non-hex letter (`JPY480000`); all of those are caught. Known
 * blind spots (the amount touching a hex character): after the JSON escapes `\b`, `\f` and `\u00XX`, glued
 * to a word that ends or starts in a-f (`quote480000`, `Fee480000`, `480000e`), and inside a longer
 * number (`4800000` — another amount, rightly not matched).
 *
 * p7-lowfix-accept2 L-A: %-encoded text (a URL, an `href`, a `content-disposition` `filename*=UTF-8''…`) is
 * a blind spot too: every `%XX` ends in a hex character, so an amount right after an encoded character
 * (`見積480000` → `%E7%A9%8D480000`, `¥` → `%C2%A5`, a space → `%20`) is never matched. Check such text
 * after `decodeURIComponent`, not as it is.
 */
const HEX = '[0-9A-Fa-f]';

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The amount (taken literally) as a token of its own: no hex character directly before or after it. */
export function amountToken(amount: string): RegExp {
  if (!/^[0-9][0-9,.]*[0-9]$/.test(amount)) throw new Error(`amountToken: not an amount: ${JSON.stringify(amount)}`);
  // A uuid's 8-character group (`"12345678-…`) is a hex run with no hex character on one side: an
  // amount of 8 plain digits or more could be a whole group, so such an amount needs another check.
  if (/^[0-9]+$/.test(amount) && amount.length >= 8) throw new Error(`amountToken: ${amount} can be a whole uuid group`);
  return new RegExp(`(?<!${HEX})${escapeRegExp(amount)}(?!${HEX})`);
}

/** One pattern for several literal amounts and any extra plain patterns (e.g. `totalAmount`, `¥`). */
export function amountsOrPatterns(amounts: readonly string[], ...patterns: readonly RegExp[]): RegExp {
  return new RegExp([...amounts.map((amount) => amountToken(amount).source), ...patterns.map((pattern) => pattern.source)].join('|'));
}
