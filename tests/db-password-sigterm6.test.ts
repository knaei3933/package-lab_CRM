/**
 * p7/sigterm6 (p7-sigterm5-accept O-1): the password hash moved from apps/api/src/password.ts to packages/db/src/password.ts, and
 * the seed CLI no longer imports the API. The stored form must not change by one character: a hash made by the code of before
 * verifies with the code of now and the other way round, through @kanei/db and through the API's re-export. "The code of before"
 * is written out here from apps/api/src/password.ts at 013eff3 (scrypt with Node's defaults, 16-byte salt, 64-byte key,
 * `scrypt:<salt base64>:<key base64>`). Assertions compare booleans and lengths only, so no hash value reaches a test log.
 */
import { randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import * as db from '@kanei/db';
import * as api from '../apps/api/src/password.js';

const scrypt = promisify(scryptCallback);

/** apps/api/src/password.ts hashPassword at 013eff3, as it was. */
async function hashOfBefore(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64) as Buffer;
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;
}

/** apps/api/src/password.ts verifyPassword at 013eff3, as it was. */
async function verifyOfBefore(password: string, stored: string): Promise<boolean> {
  const [algorithm, encodedSalt, encodedKey] = stored.split(':');
  if (algorithm !== 'scrypt' || !encodedSalt || !encodedKey) return false;
  const salt = Buffer.from(encodedSalt, 'base64');
  const expected = Buffer.from(encodedKey, 'base64');
  const actual = await scrypt(password, salt, expected.length) as Buffer;
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

const INPUTS = ['composite-admin-pass', 'p7-sigterm6 パスワード ✓', 'x', 'a'.repeat(200)];
const STORED_SHAPE = /^scrypt:[A-Za-z0-9+/]{22}==:[A-Za-z0-9+/]{86}==$/;

describe('the password hash lives in packages/db and its stored form did not change (p7/sigterm6, accept O-1)', () => {
  it('@kanei/db exports hashPassword and verifyPassword, and the API re-exports the very same functions', () => {
    expect(typeof db.hashPassword).toBe('function');
    expect(typeof db.verifyPassword).toBe('function');
    expect(api.hashPassword === db.hashPassword, 'the API hashPassword is the one of @kanei/db').toBe(true);
    expect(api.verifyPassword === db.verifyPassword, 'the API verifyPassword is the one of @kanei/db').toBe(true);
    expect(typeof api.generateInitialPassword, 'generateInitialPassword stays in the API').toBe('function');
  });

  it.each(INPUTS.map(input => [input.length, input] as const))('input of %i characters: now → before and before → now both verify', async (_length, input) => {
    const now = await db.hashPassword(input);
    const before = await hashOfBefore(input);
    expect(now.length, 'the stored form has the length of before (7 + 24 + 1 + 88)').toBe(120);
    expect(STORED_SHAPE.test(now), 'scrypt:<16-byte salt>:<64-byte key> in base64, as before').toBe(true);
    expect(STORED_SHAPE.test(before)).toBe(true);
    expect(await verifyOfBefore(input, now), 'a hash of now verifies with the code of before').toBe(true);
    expect(await db.verifyPassword(input, before), 'a hash of before verifies with the code of now (@kanei/db)').toBe(true);
    expect(await api.verifyPassword(input, before), 'and through the API').toBe(true);
    expect(await db.verifyPassword(input, now)).toBe(true);
    expect(await verifyOfBefore(`${input}?`, now), 'another input does not verify (before)').toBe(false);
    expect(await db.verifyPassword(`${input}?`, before), 'another input does not verify (now)').toBe(false);
  });

  it('two hashes of one input differ (a fresh salt each time), as before', async () => {
    const first = await db.hashPassword('same-input');
    const second = await db.hashPassword('same-input');
    expect(first === second).toBe(false);
  });

  it('a stored value of another shape is refused, as before', async () => {
    const good = await hashOfBefore('shape-input');
    const [, salt, key] = good.split(':');
    for (const stored of ['', 'scrypt', 'scrypt::', `bcrypt:${salt}:${key}`, `scrypt:${salt}:`, `scrypt::${key}`]) {
      expect(await db.verifyPassword('shape-input', stored)).toBe(await verifyOfBefore('shape-input', stored));
      expect(await db.verifyPassword('shape-input', stored)).toBe(false);
    }
  });

  it('no source file of packages/ imports apps/ (the seed CLI took the hash from apps/api before)', async () => {
    const root = path.join(process.cwd(), 'packages');
    const offenders: string[] = [];
    for (const entry of await readdir(root, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile() || !/\.(ts|tsx|mts|js|mjs)$/.test(entry.name) || entry.parentPath.includes('node_modules')) continue;
      const file = path.join(entry.parentPath, entry.name);
      const text = await readFile(file, 'utf8');
      if (/from\s+['"][^'"]*\/apps\/|import\(\s*['"][^'"]*\/apps\//.test(text)) offenders.push(path.relative(process.cwd(), file));
    }
    expect(offenders).toEqual([]);
  });
});
