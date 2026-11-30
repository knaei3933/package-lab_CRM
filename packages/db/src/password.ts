/**
 * p7/sigterm6 (p7-sigterm5-accept O-1): the password hash, moved here from apps/api/src/password.ts so the seed CLI of this package
 * does not import the API (packages/db → apps/api). The API's password.ts re-exports these two, so its callers did not change. The
 * code is the one of before, character for character: scrypt (Node's defaults N=16384, r=8, p=1), a 16-byte random salt, a 64-byte
 * key, stored as `scrypt:<salt base64>:<key base64>`. Only node:crypto is used (no package dependency was added).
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

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algorithm, encodedSalt, encodedKey] = stored.split(':');
  if (algorithm !== 'scrypt' || !encodedSalt || !encodedKey) return false;
  const salt = Buffer.from(encodedSalt, 'base64');
  const expected = Buffer.from(encodedKey, 'base64');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
