import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * p7/seven fix1 (p7-seven-accept1 M-1): the own-password change in two steps, with no migration and
 * no new secret.
 *
 * Step 1 (POST /api/me/password) checks the current password and makes the new one, but writes
 * nothing: it answers the new password together with a short-lived confirmation ticket. Step 2
 * (POST /api/me/password/confirm) switches only when the person types the new password back. If the
 * answer of step 1 never arrives, nothing has changed; if the answer of step 2 never arrives, the
 * person still knows the new password (they just typed it).
 *
 * The ticket links the two steps without storing anything: it is MACed (HMAC-SHA256) with the
 * person's CURRENT password hash as the key. That value is a secret the server already holds (it
 * never leaves the database and the API), so
 * - only the server can make or check a ticket (no environment variable, no new secret);
 * - a ticket stops verifying the moment the password changes — by this path, a reset or a parallel
 *   change — so it is single-use without a table, and a stale one is refused, not applied;
 * - neither the new password nor any hash is in the ticket: it carries a tag of the new password
 *   (HMAC with the same key), which only the server can compare with what the person types.
 */
export const OWN_PASSWORD_TICKET_TTL_MS = 10 * 60 * 1000;
const VERSION = 'v1';
const DOMAIN = 'kanei-own-password-v1';

const mac = (key: string, ...parts: string[]) => createHmac('sha256', key).update([DOMAIN, ...parts].join('\0'), 'utf8').digest('base64url');

function passwordTag(currentHash: string, userId: string, nonce: string, password: string): string {
  return mac(currentHash, 'password', userId, nonce, password);
}

function ticketMac(currentHash: string, userId: string, expiresAtMs: string, nonce: string, tag: string): string {
  return mac(currentHash, 'ticket', userId, expiresAtMs, nonce, tag);
}

function sameText(left: string, right: string): boolean {
  const a = Buffer.from(left, 'utf8');
  const b = Buffer.from(right, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

export function issueOwnPasswordTicket(input: { userId: string; currentHash: string; newPassword: string; now: Date; ttlMs?: number }): { ticket: string; expiresAt: Date } {
  const expiresAt = new Date(input.now.getTime() + (input.ttlMs ?? OWN_PASSWORD_TICKET_TTL_MS));
  const expiresAtMs = String(expiresAt.getTime());
  const nonce = randomBytes(16).toString('base64url');
  const tag = passwordTag(input.currentHash, input.userId, nonce, input.newPassword);
  const signature = ticketMac(input.currentHash, input.userId, expiresAtMs, nonce, tag);
  return { ticket: [VERSION, input.userId, expiresAtMs, nonce, tag, signature].join('.'), expiresAt };
}

export type OwnPasswordTicketCheck =
  | { ok: true }
  /** not this shape, or another person's ticket */
  | { ok: false; reason: 'malformed' }
  /** the MAC does not verify with the hash stored NOW: the password changed since step 1 (or a forged ticket) */
  | { ok: false; reason: 'stale' }
  | { ok: false; reason: 'expired' }
  /** a genuine, fresh ticket, but the typed password is not the one it was made for */
  | { ok: false; reason: 'mismatch' };

/**
 * Checks a ticket against the hash stored now (read under the row lock) and the typed password.
 * The order matters: stale / forged and expired are decided before the typed password is compared.
 */
export function checkOwnPasswordTicket(ticket: string, input: { userId: string; currentHash: string; typedPassword: string; now: Date }): OwnPasswordTicketCheck {
  const parts = ticket.split('.');
  if (parts.length !== 6) return { ok: false, reason: 'malformed' };
  const [version, userId, expiresAtMs, nonce, tag, signature] = parts as [string, string, string, string, string, string];
  if (version !== VERSION || userId !== input.userId || !/^[0-9]{1,15}$/.test(expiresAtMs)
    || !/^[A-Za-z0-9_-]{16,64}$/.test(nonce) || !/^[A-Za-z0-9_-]{43}$/.test(tag) || !/^[A-Za-z0-9_-]{43}$/.test(signature)) {
    return { ok: false, reason: 'malformed' };
  }
  if (!sameText(signature, ticketMac(input.currentHash, userId, expiresAtMs, nonce, tag))) return { ok: false, reason: 'stale' };
  if (Number(expiresAtMs) <= input.now.getTime()) return { ok: false, reason: 'expired' };
  if (!sameText(tag, passwordTag(input.currentHash, userId, nonce, input.typedPassword))) return { ok: false, reason: 'mismatch' };
  return { ok: true };
}
