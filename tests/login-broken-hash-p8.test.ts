/**
 * p8/lows-signals (p7-sigterm8-accept L-A, L-B): an ACTIVE account whose stored value is not in the shape hashPassword writes.
 * verifyPassword answers false for such a value before any scrypt, so before this branch the login answered it fast (no
 * scrypt) while an unknown, stopped, deleted or real name costs one scrypt: the time told that the name exists. The login now
 * checks such an account against the timing decoy, like an unknown name, and the account check refuses it too.
 *
 * The checks do not depend on time:
 *  (1) the scrypt of node:crypto is counted: every failed login — a malformed stored value of many shapes, unknown, stopped,
 *      deleted and real names — costs exactly one scrypt;
 *  (2) verifyPassword (as app.ts imports it) can be forced to answer true (a slip in it or in the decoy): stopped, deleted and
 *      malformed accounts are still refused with any password, with no session and no cookie, exactly like an ordinary failure;
 *  (3) isStoredPasswordHash agrees with verifyPassword: true for every value of hashPassword (and the decoy), and false exactly
 *      for the values for which verifyPassword derives no key (0 scrypt calls).
 * Every assertion compares statuses, counts, booleans or names; no stored value, cookie or hash reaches a test log.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const control = vi.hoisted(() => ({ forceTrue: false, scrypt: 0 }));

vi.mock('node:crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:crypto')>();
  const scrypt = ((...args: unknown[]) => {
    control.scrypt += 1;
    return (actual.scrypt as (...rest: unknown[]) => void)(...args);
  }) as typeof actual.scrypt;
  return { ...actual, scrypt, default: { ...actual, scrypt } };
});

vi.mock('../apps/api/src/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apps/api/src/password.js')>();
  const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
    const result = await actual.verifyPassword(password, stored);
    return control.forceTrue ? true : result;
  };
  return { ...actual, verifyPassword };
});

import { eq, inArray, sql } from 'drizzle-orm';
import { createDatabase, isStoredPasswordHash, sessions, users, uuidv7, verifyPassword } from '@kanei/db';
import { createApp, UNKNOWN_ACCOUNT_PASSWORD_HASH } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('login broken-hash tests require an isolated kanei_crm_mvp_test database');
}

const PASSWORD = 'broken-hash-p8-right-pass';

/** Values of other shapes than hashPassword writes, built from a real value of it (so each is near the real shape). */
function malformedForms(real: string): Record<string, string> {
  const [, salt = '', key = ''] = real.split(':');
  const saltBytes = Buffer.from(salt, 'base64');
  const keyBytes = Buffer.from(key, 'base64');
  // the last character before `==` with one stray low bit: decodes to the same bytes, but is not the canonical text
  const strayBit = (text: string) => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const at = text.length - 3;
    return text.slice(0, at) + alphabet[alphabet.indexOf(text[at]!) | 1] + text.slice(at + 1);
  };
  return {
    empty: '',
    raw: PASSWORD,
    prefixed: `plain:${PASSWORD}`,
    notALoginHash: 'not-a-login-hash',
    emptyKey: `scrypt:${salt}:=`,
    bangKey: `scrypt:${salt}:!!`,
    shortKey: `scrypt:${salt}:${keyBytes.subarray(0, 32).toString('base64')}`,
    longKey: `scrypt:${salt}:${Buffer.concat([keyBytes, Buffer.alloc(1)]).toString('base64')}`,
    shortSalt: `scrypt:${saltBytes.subarray(0, 8).toString('base64')}:${key}`,
    nonCanonicalSalt: `scrypt:${strayBit(salt)}:${key}`,
    nonCanonicalKey: `scrypt:${salt}:${strayBit(key)}`,
    unpaddedKey: `scrypt:${salt}:${key.replace(/=+$/, '')}`,
    otherPrefix: `Scrypt:${salt}:${key}`,
    fourParts: `${real}:x`,
    twoParts: `scrypt:${salt}${key}`,
    trailingSpace: `${real} `,
    leadingSpace: ` ${real}`
  };
}

describe('isStoredPasswordHash takes exactly the values verifyPassword derives a key for (p8, accept L-A)', () => {
  it('true for every value of hashPassword and for the decoy; each costs verifyPassword one scrypt', async () => {
    const values = [UNKNOWN_ACCOUNT_PASSWORD_HASH as string];
    for (let index = 0; index < 40; index += 1) values.push(await hashPassword(`p8-shape-${index}`));
    for (const value of values) {
      expect(isStoredPasswordHash(value), 'a value of hashPassword (or the decoy) has the shape').toBe(true);
      const before = control.scrypt;
      await verifyPassword('wrong', value);
      expect(control.scrypt - before, 'verifyPassword derives one key for it').toBe(1);
    }
  });

  it('false for every malformed value; for each, verifyPassword derives no key and answers false, even with the right password', async () => {
    const forms = malformedForms(await hashPassword(PASSWORD));
    for (const [kind, value] of Object.entries(forms)) {
      expect(isStoredPasswordHash(value), `${kind}: not the shape`).toBe(false);
      const before = control.scrypt;
      expect(await verifyPassword(PASSWORD, value), `${kind}: verifyPassword answers false`).toBe(false);
      expect(control.scrypt - before, `${kind}: verifyPassword derives no key`).toBe(0);
    }
  });

  it('false (never an exception) for a value that is not a string', () => {
    for (const value of [undefined, null, 0, {}, []]) {
      expect(isStoredPasswordHash(value as unknown as string), `${String(value)}: not the shape`).toBe(false);
    }
  });
});

describe('a malformed stored value of an active account costs one scrypt and never signs in (p8, accept L-A and L-B)', () => {
  const { db, pool } = createDatabase(databaseUrl);
  let app: ReturnType<typeof createApp>;
  const suffix = uuidv7().slice(-8);
  const ids: Record<string, string> = {};
  const names: Record<string, string> = {};
  let malformedKinds: string[] = [];
  let address = 10;

  beforeAll(async () => {
    app = createApp({ db, allowedOrigins: ['http://127.0.0.1:3081'] });
    await db.execute('truncate table audit_events, sessions, users cascade');
    const forms = malformedForms(await hashPassword(PASSWORD));
    malformedKinds = Object.keys(forms);
    const rows: (typeof users.$inferInsert)[] = [];
    for (const kind of ['active', 'stopped', 'deleted']) {
      ids[kind] = uuidv7();
      names[kind] = `p8broken_${kind}_${suffix}`;
      rows.push({
        id: ids[kind]!, username: names[kind]!, passwordHash: await hashPassword(PASSWORD), displayName: `p8 ${kind}`, role: 'staff',
        ...(kind === 'stopped' ? { isActive: false } : {}), ...(kind === 'deleted' ? { deletedAt: new Date() } : {})
      });
    }
    for (const [kind, value] of Object.entries(forms)) {
      ids[kind] = uuidv7();
      names[kind] = `p8broken_${kind.toLowerCase()}_${suffix}`;
      rows.push({ id: ids[kind]!, username: names[kind]!, passwordHash: value, displayName: `p8 ${kind}`, role: 'staff' });
    }
    names.unknown = `p8broken_unknown_${suffix}`;
    await db.insert(users).values(rows);
  });

  afterAll(async () => {
    control.forceTrue = false;
    await pool.end();
  });

  async function sessionsOf(kind: string): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(sessions).where(eq(sessions.userId, ids[kind]!));
    return rows[0]?.n ?? -1;
  }

  async function allSessions(): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(sessions).where(inArray(sessions.userId, Object.values(ids)));
    return rows[0]?.n ?? -1;
  }

  async function login(username: string, password: string) {
    address += 1;
    const sessionsBefore = await allSessions();
    const scryptBefore = control.scrypt;
    const response = await app.fetch(new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username, password })
    }), { incoming: { socket: { remoteAddress: `198.51.100.${address % 250}` } } });
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    return {
      status: response.status,
      code: body?.code,
      cookieSet: (response.headers.get('set-cookie') ?? '').includes('kanei_mvp_session='),
      newSessions: (await allSessions()) - sessionsBefore,
      scrypt: control.scrypt - scryptBefore
    };
  }

  const refused = { status: 401, code: 'INVALID_CREDENTIALS', cookieSet: false, newSessions: 0, scrypt: 1 };

  it('every failed login costs exactly one scrypt: malformed values of every shape, unknown, stopped, deleted and real names', async () => {
    control.forceTrue = false;
    for (const kind of [...malformedKinds, 'unknown', 'stopped', 'deleted', 'active']) {
      expect(await login(names[kind]!, 'not-the-password'), `${kind}: wrong password`).toEqual(refused);
    }
    for (const kind of [...malformedKinds, 'stopped', 'deleted']) {
      // the right password of the account (and, for raw and prefixed, the very text that is stored) changes nothing
      expect(await login(names[kind]!, PASSWORD), `${kind}: right password`).toEqual(refused);
    }
  });

  it('with the password check forced true, stopped, deleted, malformed and unknown names are refused with any password', async () => {
    control.forceTrue = true;
    try {
      for (const kind of [...malformedKinds, 'unknown', 'stopped', 'deleted']) {
        for (const password of ['not-the-password', PASSWORD, '']) {
          expect(await login(names[kind]!, password), `${kind}: forced true`).toEqual(refused);
        }
        if (kind !== 'unknown') expect(await sessionsOf(kind), `${kind}: session rows`).toBe(0);
      }
    } finally {
      control.forceTrue = false;
    }
  });

  it('the active account with a value of hashPassword still signs in with its right password (one scrypt, one session)', async () => {
    control.forceTrue = false;
    expect(await login(names.active!, PASSWORD), 'active: sign in').toEqual({
      status: 201, code: undefined, cookieSet: true, newSessions: 1, scrypt: 1
    });
  });
});
