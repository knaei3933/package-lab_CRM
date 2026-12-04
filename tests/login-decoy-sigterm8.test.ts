/**
 * p7/sigterm8 (p7-sigterm7-accept H-1): the login's timing filler UNKNOWN_ACCOUNT_PASSWORD_HASH must have exactly the shape
 * hashPassword writes, so that verifyPassword (strict since p7/sigterm7) runs one full scrypt for it. Before, it had a 32-byte
 * salt and a 226-byte key, verifyPassword returned false before scrypt, and an unknown, stopped or deleted username answered in
 * ~11 ms against ~27 ms or more for a real one (a username oracle).
 *
 * The checks here do not depend on time: (1) the decoy decodes to 16 and 64 bytes and re-encodes to the same characters, 120 in
 * all; (2) the scrypt of node:crypto is counted, and every failed login — unknown, stopped, deleted and real name — calls it
 * exactly once. Every assertion compares booleans, numbers or lengths only; no stored value reaches a test log.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const scryptCalls = vi.hoisted(() => ({ count: 0 }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const scrypt = ((...args: unknown[]) => {
    scryptCalls.count += 1;
    return (actual.scrypt as (...rest: unknown[]) => void)(...args);
  }) as typeof actual.scrypt;
  return { ...actual, scrypt, default: { ...actual, scrypt } };
});

import { createDatabase, users, uuidv7, verifyPassword } from '@kanei/db';
import { createApp, UNKNOWN_ACCOUNT_PASSWORD_HASH } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('login decoy tests require kanei_crm_mvp_test');
}

const PASSWORD = 'decoy-sigterm8-right-pass';

describe('the login decoy has the exact stored shape (p7/sigterm8, accept H-1)', () => {
  it('decodes to a 16-byte salt and a 64-byte key in canonical base64, 120 characters', () => {
    const decoy: string = UNKNOWN_ACCOUNT_PASSWORD_HASH;
    expect(typeof decoy, 'decoy is a string').toBe('string');
    expect(decoy.length, 'decoy length').toBe(120);
    const parts = decoy.split(':');
    expect(parts.length, 'three parts').toBe(3);
    const [algorithm = '', salt = '', key = ''] = parts;
    expect(algorithm === 'scrypt', 'prefix is scrypt').toBe(true);
    const saltBytes = Buffer.from(salt, 'base64');
    const keyBytes = Buffer.from(key, 'base64');
    expect(saltBytes.length, 'salt bytes').toBe(16);
    expect(keyBytes.length, 'key bytes').toBe(64);
    expect(saltBytes.toString('base64') === salt, 'salt is canonical base64').toBe(true);
    expect(keyBytes.toString('base64') === key, 'key is canonical base64').toBe(true);
    expect(salt.length, 'salt characters').toBe(24);
    expect(key.length, 'key characters').toBe(88);
  });

  it('has the same length and separators as a value of hashPassword', async () => {
    const real = await hashPassword(PASSWORD);
    const decoy: string = UNKNOWN_ACCOUNT_PASSWORD_HASH;
    expect(decoy.length === real.length, 'same length as hashPassword').toBe(true);
    expect(decoy.split(':').map(part => part.length), 'same part lengths').toEqual(real.split(':').map(part => part.length));
  });

  it('verifyPassword runs one scrypt for the decoy (its shape check passes) and answers false', async () => {
    for (const password of [PASSWORD, '', 'x', 'decoy']) {
      const before = scryptCalls.count;
      const result = await verifyPassword(password, UNKNOWN_ACCOUNT_PASSWORD_HASH);
      expect(scryptCalls.count - before, 'scrypt calls for the decoy').toBe(1);
      expect(result, 'the decoy authenticates nobody').toBe(false);
    }
  });

  it('a value of hashPassword also costs one scrypt (the counter sees the real path)', async () => {
    const real = await hashPassword(PASSWORD);
    const before = scryptCalls.count;
    expect(await verifyPassword('not-the-password', real), 'wrong password').toBe(false);
    expect(scryptCalls.count - before, 'scrypt calls for a real stored value').toBe(1);
  });
});

describe('every failed login runs one scrypt, whether the name exists or not (p7/sigterm8, accept H-1 and O-2)', () => {
  const { db, pool } = createDatabase(databaseUrl);
  let app: ReturnType<typeof createApp>;
  const suffix = uuidv7().slice(-8);
  const names = {
    active: `decoy8_active_${suffix}`,
    stopped: `decoy8_stopped_${suffix}`,
    deleted: `decoy8_deleted_${suffix}`,
    unknown: `decoy8_unknown_${suffix}`
  };

  beforeAll(async () => {
    app = createApp({ db, allowedOrigins: ['http://127.0.0.1:3081'] });
    await db.execute('truncate table audit_events, sessions, users cascade');
    const now = new Date();
    await db.insert(users).values([
      { id: uuidv7(), username: names.active, passwordHash: await hashPassword(PASSWORD), displayName: '時間うめ有効', role: 'staff' },
      { id: uuidv7(), username: names.stopped, passwordHash: await hashPassword(PASSWORD), displayName: '時間うめ停止', role: 'staff', isActive: false },
      { id: uuidv7(), username: names.deleted, passwordHash: await hashPassword(PASSWORD), displayName: '時間うめ削除', role: 'staff', deletedAt: now }
    ]);
  });

  afterAll(async () => {
    await pool.end();
  });

  async function login(username: string, password: string, address: string) {
    const request = new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username, password })
    });
    const before = scryptCalls.count;
    const response = await app.fetch(request, { incoming: { socket: { remoteAddress: address } } });
    return { status: response.status, scrypt: scryptCalls.count - before };
  }

  it('unknown, stopped, deleted and real names with a wrong password: 401 and one scrypt each', async () => {
    const cases: [keyof typeof names, string][] = [
      ['unknown', '192.0.2.81'], ['stopped', '192.0.2.82'], ['deleted', '192.0.2.83'], ['active', '192.0.2.84']
    ];
    for (const [kind, address] of cases) {
      for (let round = 0; round < 2; round += 1) {
        const result = await login(names[kind], 'not-the-password', address);
        expect(result.status, `${kind} round ${round}: status`).toBe(401);
        expect(result.scrypt, `${kind} round ${round}: scrypt calls`).toBe(1);
      }
    }
  });

  it('the right password of a stopped or deleted account still costs one scrypt and is refused', async () => {
    for (const [kind, address] of [['stopped', '192.0.2.85'], ['deleted', '192.0.2.86']] as const) {
      const result = await login(names[kind], PASSWORD, address);
      expect(result.status, `${kind}: status`).toBe(401);
      expect(result.scrypt, `${kind}: scrypt calls`).toBe(1);
    }
  });

  it('the right password of the real account signs in with one scrypt (the counter is on the login path)', async () => {
    const result = await login(names.active, PASSWORD, '192.0.2.87');
    expect(result.status, 'active: status (a session is created)').toBe(201);
    expect(result.scrypt, 'active: scrypt calls').toBe(1);
  });
});
