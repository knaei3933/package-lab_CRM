/**
 * p7/sigterm6 (p7-sigterm5-accept O-1): the password hash, moved here from apps/api/src/password.ts so the seed CLI of this package
 * does not import the API (packages/db → apps/api). The API's password.ts re-exports these two, so its callers did not change. The
 * code is the one of before, character for character: scrypt (Node's defaults N=16384, r=8, p=1), a 16-byte random salt, a 64-byte
 * key, stored as `scrypt:<salt base64>:<key base64>`. Only node:crypto is used (no package dependency was added).
 * p7/sigterm7: verifyPassword below was made strict (see its comment); hashPassword is still the one of before.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);
const KEY_LENGTH = 64;

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, KEY_LENGTH) as Buffer;
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;
}

/**
 * p7/sigterm7 (p7-sigterm6-accept O-A): only the exact shape hashPassword writes is taken — the prefix `scrypt`, three parts, a
 * salt of 16 bytes and a key of 64 bytes, each in the canonical base64 that Buffer#toString('base64') gives back. Anything else
 * is false (never an exception). The key is always derived at 64 bytes, never at the length of the stored value: before, a key
 * part that decoded to 0 bytes (`=`, `!!`) verified with any password, and a key cut short verified with the right one, because
 * scrypt's first bytes do not depend on the length asked for. hashPassword above is unchanged, so every stored value it wrote
 * (120 characters) verifies as before. The old `actual.length === expected.length` (always true, accept O-B) is gone: both are
 * 64 bytes here.
 */
const SALT_LENGTH = 16;

function decodeExact(encoded: string, length: number): Buffer | null {
  const bytes = Buffer.from(encoded, 'base64');
  return bytes.length === length && bytes.toString('base64') === encoded ? bytes : null;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  const [algorithm, encodedSalt, encodedKey] = parts;
  if (parts.length !== 3 || algorithm !== 'scrypt' || encodedSalt === undefined || encodedKey === undefined) return false;
  const salt = decodeExact(encodedSalt, SALT_LENGTH);
  const expected = decodeExact(encodedKey, KEY_LENGTH);
  if (!salt || !expected) return false;
  const actual = await scrypt(password, salt, KEY_LENGTH) as Buffer;
  return timingSafeEqual(actual, expected);
}

/**
 * p8/lows-signals (p7-sigterm8-accept L-A): true exactly when verifyPassword above would derive a key for `stored` — the same
 * checks before its scrypt, in the same order (prefix `scrypt`, three parts, a 16-byte salt and a 64-byte key in canonical
 * base64) — and false otherwise (never an exception). The login uses it so that an active account whose stored value has
 * another shape (verifyPassword answers false for it before any scrypt, so its answer came fast) is checked against the
 * timing filler with one full scrypt, as an unknown, stopped or deleted name is, and can never sign in. It reads the shape
 * only: verifyPassword and hashPassword are unchanged.
 */
export function isStoredPasswordHash(stored: string): boolean {
  if (typeof stored !== 'string') return false;
  const parts = stored.split(':');
  const [algorithm, encodedSalt, encodedKey] = parts;
  if (parts.length !== 3 || algorithm !== 'scrypt' || encodedSalt === undefined || encodedKey === undefined) return false;
  return decodeExact(encodedSalt, SALT_LENGTH) !== null && decodeExact(encodedKey, KEY_LENGTH) !== null;
}
