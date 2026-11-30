/**
 * p7/sigterm7 (p7-sigterm6-accept O-A): verifyPassword accepts only the exact shape hashPassword writes —
 * `scrypt:<16-byte salt, canonical base64>:<64-byte key, canonical base64>`, three parts — and derives a 64-byte key always,
 * never the length of the stored value. Before this, a stored key part that decoded to 0 bytes (`=`, `!!`) verified with any
 * password, and a key cut short (32 or 63 bytes) verified with the right one, because scrypt's output prefix does not depend on
 * its length. Every assertion compares booleans or lengths only, and each failure message names the case, never a stored value,
 * so no hash value reaches a test log.
 */
import { randomBytes, scrypt as scryptCallback } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from '@kanei/db';
import * as api from '../apps/api/src/password.js';

const scrypt = promisify(scryptCallback);
const PASSWORD = 'p7-sigterm7 正しいパスワード';

/** packages/db/src/password.ts hashPassword at 52a92d5, as it was (the stored form of every user row written so far). */
async function hashOf52a92d5(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scrypt(password, salt, 64) as Buffer;
  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;
}

/** A stored value split into its raw salt and key bytes, so the malformed cases below are made from a real hash of PASSWORD. */
async function realParts() {
  const stored = await hashOf52a92d5(PASSWORD);
  const [, encodedSalt = '', encodedKey = ''] = stored.split(':');
  return { stored, encodedSalt, encodedKey, salt: Buffer.from(encodedSalt, 'base64'), key: Buffer.from(encodedKey, 'base64') };
}

/** The key for PASSWORD under `salt`, `length` bytes long (scrypt's first bytes do not depend on the length asked for). */
async function keyOf(salt: Buffer, length: number): Promise<Buffer> {
  return await scrypt(PASSWORD, salt, length) as Buffer;
}

type Parts = Awaited<ReturnType<typeof realParts>>;
type Case = readonly [name: string, build: (parts: Parts) => Promise<string> | string];

const b64 = (bytes: Buffer) => bytes.toString('base64');

/** Every one of these is refused with the right password: none is the shape hashPassword writes. */
const MALFORMED: Case[] = [
  // the key part
  ['key of 0 bytes (`=`)', ({ encodedSalt }) => `scrypt:${encodedSalt}:=`],
  ['key of 0 bytes (`!!`)', ({ encodedSalt }) => `scrypt:${encodedSalt}:!!`],
  ['key part empty', ({ encodedSalt }) => `scrypt:${encodedSalt}:`],
  ['key of 32 bytes (the right key cut short)', async ({ encodedSalt, salt }) => `scrypt:${encodedSalt}:${b64(await keyOf(salt, 32))}`],
  ['key of 63 bytes (the right key cut short)', async ({ encodedSalt, salt }) => `scrypt:${encodedSalt}:${b64(await keyOf(salt, 63))}`],
  ['key of 65 bytes (the right key made longer)', async ({ encodedSalt, salt }) => `scrypt:${encodedSalt}:${b64(await keyOf(salt, 65))}`],
  ['key of 1 byte (the right key cut short)', async ({ encodedSalt, salt }) => `scrypt:${encodedSalt}:${b64(await keyOf(salt, 1))}`],
  // the salt part
  ['salt of 15 bytes', async ({ salt }) => { const short = salt.subarray(0, 15); return `scrypt:${b64(short)}:${b64(await keyOf(short, 64))}`; }],
  ['salt of 17 bytes', async ({ salt }) => { const long = Buffer.concat([salt, Buffer.from([7])]); return `scrypt:${b64(long)}:${b64(await keyOf(long, 64))}`; }],
  ['salt part empty', async () => `scrypt::${b64(await keyOf(Buffer.alloc(0), 64))}`],
  // base64 that decodes to the right bytes but is not the canonical text
  ['key without its `==` padding', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey.replace(/=+$/, '')}`],
  ['salt without its `==` padding', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt.replace(/=+$/, '')}:${encodedKey}`],
  ['key in base64url (`-` `_`, no padding)', ({ encodedSalt, key }) => `scrypt:${encodedSalt}:${key.toString('base64url')}`],
  ['salt in base64url (`-` `_`, no padding)', ({ salt, encodedKey }) => `scrypt:${salt.toString('base64url')}:${encodedKey}`],
  ['key with a space inside', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey.slice(0, 40)} ${encodedKey.slice(40)}`],
  ['key with a line break inside', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey.slice(0, 40)}\n${encodedKey.slice(40)}`],
  ['key with a trailing newline', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey}\n`],
  ['key with a character base64 does not have', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey.slice(0, 40)}*${encodedKey.slice(40)}`],
  ['key with text after the padding', ({ encodedSalt, encodedKey }) => `scrypt:${encodedSalt}:${encodedKey}AAAA`],
  // the separators
  ['four parts (an extra `:part`)', ({ stored }) => `${stored}:extra`],
  ['four parts (a trailing `:`)', ({ stored }) => `${stored}:`],
  ['two parts (no key part)', ({ encodedSalt }) => `scrypt:${encodedSalt}`],
  ['one part', () => 'scrypt'],
  ['the empty string', () => ''],
  // the prefix
  ['prefix `SCRYPT`', ({ encodedSalt, encodedKey }) => `SCRYPT:${encodedSalt}:${encodedKey}`],
  ['prefix `scrypt2`', ({ encodedSalt, encodedKey }) => `scrypt2:${encodedSalt}:${encodedKey}`],
  ['prefix ` scrypt` (a leading space)', ({ encodedSalt, encodedKey }) => ` scrypt:${encodedSalt}:${encodedKey}`],
  ['prefix `bcrypt`', ({ encodedSalt, encodedKey }) => `bcrypt:${encodedSalt}:${encodedKey}`],
  ['no prefix', ({ encodedSalt, encodedKey }) => `:${encodedSalt}:${encodedKey}`]
];

describe('verifyPassword takes only the shape hashPassword writes (p7/sigterm7, accept O-A)', () => {
  it('a value of hashPassword verifies with its password and not with another', async () => {
    const stored = await hashPassword(PASSWORD);
    expect(stored.length, 'the stored form is 120 characters (7 + 24 + 1 + 88)').toBe(120);
    expect(await verifyPassword(PASSWORD, stored), 'the right password').toBe(true);
    expect(await verifyPassword(`${PASSWORD}x`, stored), 'another password').toBe(false);
    expect(await verifyPassword('', stored), 'the empty password').toBe(false);
    expect(await api.verifyPassword(PASSWORD, stored), 'through the API re-export').toBe(true);
  });

  it.each(['', 'x', 'a'.repeat(200), 'composite-admin-pass', 'パス:ワード'].map(input => [input.length, input] as const))(
    'a value made by the hashPassword of 52a92d5 (input of %i characters) still verifies, and another input does not',
    async (_length, input) => {
      const stored = await hashOf52a92d5(input);
      expect(stored.length, 'the stored form of 52a92d5 is 120 characters').toBe(120);
      expect(await verifyPassword(input, stored), 'the right password').toBe(true);
      expect(await verifyPassword(`${input}?`, stored), 'another password').toBe(false);
    }
  );

  it('the well-formed value made from the real parts verifies (the malformed cases below differ from it in one place only)', async () => {
    const parts = await realParts();
    expect(await verifyPassword(PASSWORD, `scrypt:${parts.encodedSalt}:${parts.encodedKey}`)).toBe(true);
    expect(parts.salt.length).toBe(16);
    expect(parts.key.length).toBe(64);
  });

  it.each(MALFORMED)('%s: refused with the right password, without throwing', async (name, build) => {
    const stored = await build(await realParts());
    await expect(verifyPassword(PASSWORD, stored), `${name}: resolves (does not throw)`).resolves.toBeTypeOf('boolean');
    expect(await verifyPassword(PASSWORD, stored), `${name}: refused`).toBe(false);
    expect(await verifyPassword('any other password', stored), `${name}: refused with another password too`).toBe(false);
  });

  it('a key of 0 bytes is refused for every password, not only the right one', async () => {
    const { encodedSalt } = await realParts();
    for (const zero of ['=', '!!', '', '==', '===']) {
      for (const password of ['', 'a', PASSWORD, 'x'.repeat(100)]) {
        expect(await verifyPassword(password, `scrypt:${encodedSalt}:${zero}`), `0-byte key form #${zero.length}`).toBe(false);
      }
    }
  });

  it('the fixed stored values that tests and scripts write (not made by hashPassword) log in with no password, before and after', async () => {
    // From `git grep -n -E 'password_hash|passwordHash|hashPassword'`: test fixtures write 'not-a-login-hash', 'test-hash', 'x',
    // 'x'.repeat(64), '' and 'attacker-hash'; scripts/create-synthetic-restore-data.mjs writes a well-formed value with a random
    // key (no password derives it). The login route checks with verifyPassword (apps/api/src/app.ts), so these are the answers.
    const synthetic = `scrypt:${randomBytes(16).toString('base64')}:${randomBytes(64).toString('base64')}`;
    const fixed: [string, string][] = [
      ['not-a-login-hash', 'not-a-login-hash'], ['test-hash', 'test-hash'], ['x', 'x'], ["'x'.repeat(64)", 'x'.repeat(64)],
      ['empty', ''], ['attacker-hash', 'attacker-hash'], ['synthetic restore drill (random key)', synthetic]
    ];
    for (const [name, stored] of fixed) {
      for (const password of [PASSWORD, '', stored, 'not-a-login-hash']) {
        expect(await verifyPassword(password, stored), `${name}: no login`).toBe(false);
      }
    }
  });

  it('a stored value that is not a string (a null column read loosely) is refused without throwing', async () => {
    for (const stored of [null, undefined, 42, {}] as unknown[]) {
      await expect(verifyPassword(PASSWORD, stored as string)).resolves.toBe(false);
    }
  });

  it('the hashPassword of packages/db/src/password.ts is the one of 52a92d5, character for character', async () => {
    const text = await readFile(path.join(process.cwd(), 'packages/db/src/password.ts'), 'utf8');
    const of52a92d5 = [
      'export async function hashPassword(password: string): Promise<string> {',
      '  const salt = randomBytes(16);',
      '  const key = await scrypt(password, salt, KEY_LENGTH) as Buffer;',
      "  return `scrypt:${salt.toString('base64')}:${key.toString('base64')}`;",
      '}'
    ].join('\n');
    expect(text.includes(of52a92d5), 'hashPassword is unchanged').toBe(true);
    expect(/const KEY_LENGTH = 64;/.test(text), 'KEY_LENGTH stays 64').toBe(true);
  });
});
