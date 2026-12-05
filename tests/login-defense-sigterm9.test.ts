/**
 * p7/sigterm9 (p7-sigterm8-accept L-B): the login opens a session only when the password check AND a separate account check
 * (the user exists, is active and is not deleted) both hold. Before, a password check that answered true for the timing decoy
 * (accept mutant H1c) let a stopped or deleted account sign in with any password, and an unknown name crashed on `user!.id`
 * (500).
 *
 * The checks do not depend on time: verifyPassword (as app.ts imports it) is wrapped so a test can force it to answer true; it
 * still runs the real function once, and the wrapper counts the calls. Every assertion compares statuses, counts, booleans or
 * key names; no stored value, cookie value or hash reaches a test log.
 *
 * p7/sigterm13 (p7-sigterm12-accept Low-1, X5): the same counted wrapper now also shows that step 1 of POST /api/me/password
 * checks the current password through this verifyPassword, once, and follows its answer.
 *
 * p7/sigterm15 (p7-sigterm14-accept Low-1): a stored value outside the strict scrypt form can only fail. The behavior pins the
 * legacy-looking prefixed form, the typed password itself and an empty stored value at both callers, with exactly one audit row.
 *
 * p7/sigterm17 (p7-sigterm16b-accept Low-2): migration-looking legacy forms fail the same way at both callers. Each assertion
 * also compares the persisted passwordHash with itself, so an in-memory promotion cannot make the endpoint appear safe.
 *
 * p7/sigterm19 (p7-sigterm18-accept Medium-1 Low-1): PBKDF2 candidates also cover Django's and Werkzeug's ordinary persisted
 * forms, and sha256 also covers the common base64 digest form.
 *
 * p7/sigterm20 (p7-sigterm19-accept R-1): the wrappers record the stored value supplied to verifyPassword and both endpoints
 * prove that this argument is byte-for-byte the value read from the database before the request. The comparison is a boolean
 * only; no stored value is included in a failure message or log.
 *
 * p8/lows-signals (p7-sigterm8-accept L-A): at the login, an active account whose persisted value is not in the strict scrypt
 * form is now checked against the timing decoy (one scrypt, as an unknown name), so for it the argument is the decoy byte for
 * byte; for every strict value it is still the persisted value byte for byte (persistedStoredFor). Nothing is promoted either
 * way: the argument is one of exactly those two values. The current-password step is unchanged.
 */
import { createHash, pbkdf2Sync, randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const control = vi.hoisted(() => ({ forceTrue: false, calls: 0, lastStored: undefined as string | undefined }));

vi.mock('../apps/api/src/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apps/api/src/password.js')>();
  const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
    control.calls += 1;
    control.lastStored = stored;
    const result = await actual.verifyPassword(password, stored);
    return control.forceTrue ? true : result;
  };
  return { ...actual, verifyPassword };
});

import { and, eq, inArray, sql } from 'drizzle-orm';
import { auditEvents, createDatabase, sessions, users, uuidv7 } from '@kanei/db';
import { createApp, UNKNOWN_ACCOUNT_PASSWORD_HASH } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';
import { isIsolatedTestDatabaseUrl } from './setup.js';

const STRICT_STORED_FORM = /^scrypt:[A-Za-z0-9+/]{21}[AQgw]==:[A-Za-z0-9+/]{85}[AQgw]==$/;

const databaseUrl = process.env.DATABASE_URL!;
if (!isIsolatedTestDatabaseUrl(databaseUrl)) {
  throw new Error('login defense tests require kanei_crm_mvp_test');
}

const PASSWORD = 'defense-sigterm9-right-pass';

const BCRYPT_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789./';

function legacyStoredForms(): Record<
  'legacyMd5' | 'sha256' | 'sha256Base64' | 'bcrypt' | 'pbkdf2' | 'werkzeugPbkdf2' | 'argon2Id' | 'bcrypt2a' | 'bcrypt2y' | 'djangoPbkdf2' | 'djangoPbkdf2Standard' | 'md5',
  string
> {
  return {
    legacyMd5: `legacy-md5:${createHash('md5').update(PASSWORD).digest('hex')}`,
    sha256: `sha256:${createHash('sha256').update(PASSWORD).digest('hex')}`,
    sha256Base64: `sha256:${createHash('sha256').update(PASSWORD).digest('base64')}`,
    // node:crypto has no bcrypt implementation, so this malformed-looking value is kept random.
    bcrypt: `$2b$10$${Array.from(randomBytes(53), byte => BCRYPT_ALPHABET[byte % 64]).join('')}`,
    pbkdf2: ((salt: Buffer) => `pbkdf2:sha256:${salt.toString('hex')}:${pbkdf2Sync(PASSWORD, salt, 100000, 32, 'sha256').toString('hex')}`)(randomBytes(16)),
    // 回数は試験を速くするため 1000。保存値の回数はそのまま pbkdf2Sync へ渡るので、ふるまいは回数によらない。
    // Werkzeug stores the salt text as UTF-8 and the key as lower-case hex, with $ separators.
    werkzeugPbkdf2: ((salt: string) => `pbkdf2:sha256:1000$${salt}$${pbkdf2Sync(PASSWORD, salt, 1000, 32, 'sha256').toString('hex')}`)(randomBytes(12).toString('hex')),
    // node:crypto cannot derive Argon2 or bcrypt; these malformed-looking candidates stay random.
    argon2Id: `$argon2id$v=19$m=65536,t=3,p=4$${randomBytes(16).toString('base64url')}$${randomBytes(32).toString('base64url')}`,
    bcrypt2a: `$2a$10$${Array.from(randomBytes(53), byte => BCRYPT_ALPHABET[byte % 64]).join('')}`,
    bcrypt2y: `$2y$10$${Array.from(randomBytes(53), byte => BCRYPT_ALPHABET[byte % 64]).join('')}`,
    djangoPbkdf2: ((salt: Buffer) => `pbkdf2_sha256$100000$${salt.toString('hex')}$${pbkdf2Sync(PASSWORD, salt, 100000, 32, 'sha256').toString('hex')}`)(randomBytes(16)),
    // 回数は試験を速くするため 1000。保存値の回数はそのまま pbkdf2Sync へ渡るので、ふるまいは回数によらない。
    // Django stores the salt text as UTF-8 and the key as padded standard base64.
    djangoPbkdf2Standard: ((salt: string) => `pbkdf2_sha256$1000$${salt}$${pbkdf2Sync(PASSWORD, salt, 1000, 32, 'sha256').toString('base64')}`)(randomBytes(12).toString('hex')),
    md5: `md5:${createHash('md5').update(PASSWORD).digest('hex')}`
  };
}

type AuditShape = {
  action: string;
  entityType: string;
  actorUserIdIsNull: boolean;
  projectIdIsNull: boolean;
  beforeStateIsNull: boolean;
  afterStateKeys: string[];
  reason: unknown;
  metadataKeys: string[];
  operation: unknown;
};

describe('a session needs the password check and the account check (p7/sigterm9, accept L-B)', () => {
  const { db, pool } = createDatabase(databaseUrl);
  let app: ReturnType<typeof createApp>;
  const suffix = uuidv7().slice(-8);
  const names = {
    active: `defense9_active_${suffix}`,
    stopped: `defense9_stopped_${suffix}`,
    deleted: `defense9_deleted_${suffix}`,
    unknown: `defense9_unknown_${suffix}`
  };
  const ids: Record<'active' | 'stopped' | 'deleted', string> = { active: uuidv7(), stopped: uuidv7(), deleted: uuidv7() };
  const malformedIds = { prefixed: uuidv7(), raw: uuidv7(), empty: uuidv7() };
  const malformedNames = {
    prefixed: `defense9_plain_${suffix}`,
    raw: `defense9_raw_${suffix}`,
    empty: `defense9_empty_${suffix}`
  };
  const legacyIds = {
    legacyMd5: uuidv7(),
    sha256: uuidv7(),
    sha256Base64: uuidv7(),
    bcrypt: uuidv7(),
    pbkdf2: uuidv7(),
    werkzeugPbkdf2: uuidv7(),
    argon2Id: uuidv7(),
    bcrypt2a: uuidv7(),
    bcrypt2y: uuidv7(),
    djangoPbkdf2: uuidv7(),
    djangoPbkdf2Standard: uuidv7(),
    md5: uuidv7()
  };
  const legacyNames = {
    legacyMd5: `defense17_legacy_md5_${suffix}`,
    sha256: `defense17_sha256_${suffix}`,
    sha256Base64: `defense19_sha256_base64_${suffix}`,
    bcrypt: `defense17_bcrypt_${suffix}`,
    pbkdf2: `defense17_pbkdf2_${suffix}`,
    werkzeugPbkdf2: `defense19_werkzeug_pbkdf2_${suffix}`,
    argon2Id: `defense18_argon2id_${suffix}`,
    bcrypt2a: `defense18_bcrypt_2a_${suffix}`,
    bcrypt2y: `defense18_bcrypt_2y_${suffix}`,
    djangoPbkdf2: `defense18_django_pbkdf2_${suffix}`,
    djangoPbkdf2Standard: `defense19_django_pbkdf2_${suffix}`,
    md5: `defense18_md5_${suffix}`
  };
  const legacyStored = legacyStoredForms();
  const malformedStored = {
    prefixed: `plain:${PASSWORD}`,
    raw: PASSWORD,
    empty: ''
  };
  let address = 10;
  let activeStored = '';

  beforeAll(async () => {
    app = createApp({ db, allowedOrigins: ['http://127.0.0.1:3081'] });
    await db.execute('truncate table audit_events, sessions, users cascade');
    activeStored = await hashPassword(PASSWORD);
    await db.insert(users).values([
      { id: ids.active, username: names.active, passwordHash: activeStored, displayName: '多重の守り有効', role: 'staff' },
      { id: ids.stopped, username: names.stopped, passwordHash: await hashPassword(PASSWORD), displayName: '多重の守り停止', role: 'staff', isActive: false },
      { id: ids.deleted, username: names.deleted, passwordHash: await hashPassword(PASSWORD), displayName: '多重の守り削除', role: 'staff', deletedAt: new Date() }
    ]);
    await db.insert(users).values([
      { id: malformedIds.prefixed, username: malformedNames.prefixed, passwordHash: malformedStored.prefixed, displayName: '古い形の保存値', role: 'staff' },
      { id: malformedIds.raw, username: malformedNames.raw, passwordHash: malformedStored.raw, displayName: '生の保存値', role: 'staff' },
      { id: malformedIds.empty, username: malformedNames.empty, passwordHash: malformedStored.empty, displayName: '空の保存値', role: 'staff' }
    ]);
    await db.insert(users).values([
      { id: legacyIds.legacyMd5, username: legacyNames.legacyMd5, passwordHash: legacyStored.legacyMd5, displayName: '移行らしき古い形', role: 'staff' },
      { id: legacyIds.sha256, username: legacyNames.sha256, passwordHash: legacyStored.sha256, displayName: 'SHA-256の古い形', role: 'staff' },
      { id: legacyIds.sha256Base64, username: legacyNames.sha256Base64, passwordHash: legacyStored.sha256Base64, displayName: 'SHA-256 base64の古い形', role: 'staff' },
      { id: legacyIds.bcrypt, username: legacyNames.bcrypt, passwordHash: legacyStored.bcrypt, displayName: 'bcryptの古い形', role: 'staff' },
      { id: legacyIds.pbkdf2, username: legacyNames.pbkdf2, passwordHash: legacyStored.pbkdf2, displayName: 'PBKDF2の古い形', role: 'staff' },
      { id: legacyIds.werkzeugPbkdf2, username: legacyNames.werkzeugPbkdf2, passwordHash: legacyStored.werkzeugPbkdf2, displayName: 'Werkzeug PBKDF2の古い形', role: 'staff' },
      { id: legacyIds.argon2Id, username: legacyNames.argon2Id, passwordHash: legacyStored.argon2Id, displayName: 'Argon2idの古い形', role: 'staff' },
      { id: legacyIds.bcrypt2a, username: legacyNames.bcrypt2a, passwordHash: legacyStored.bcrypt2a, displayName: 'bcrypt 2aの古い形', role: 'staff' },
      { id: legacyIds.bcrypt2y, username: legacyNames.bcrypt2y, passwordHash: legacyStored.bcrypt2y, displayName: 'bcrypt 2yの古い形', role: 'staff' },
      { id: legacyIds.djangoPbkdf2, username: legacyNames.djangoPbkdf2, passwordHash: legacyStored.djangoPbkdf2, displayName: 'Django PBKDF2の古い形', role: 'staff' },
      { id: legacyIds.djangoPbkdf2Standard, username: legacyNames.djangoPbkdf2Standard, passwordHash: legacyStored.djangoPbkdf2Standard, displayName: 'Django PBKDF2標準の古い形', role: 'staff' },
      { id: legacyIds.md5, username: legacyNames.md5, passwordHash: legacyStored.md5, displayName: 'md5の古い形', role: 'staff' }
    ]);
  });

  afterAll(async () => {
    control.forceTrue = false;
    await pool.end();
  });

  async function sessionCount(): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(sessions)
    .where(inArray(sessions.userId, [
      ...Object.values(ids),
      ...Object.values(malformedIds),
      ...Object.values(legacyIds)
    ]));
    return rows[0]?.n ?? -1;
  }

  async function auditRowCount(): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents);
    return rows[0]?.n ?? -1;
  }

  async function storedHashIsUnchanged(userId: string, before: string): Promise<boolean> {
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.passwordHash === before;
  }

  /**
   * The stored value the login must hand to verifyPassword for this name: the persisted value, byte for byte, for an active
   * account whose value has the strict scrypt form; p8/lows-signals (p7-sigterm8-accept L-A): the public timing decoy, byte for
   * byte, for an active account whose persisted value has another form (so its answer costs one scrypt too). undefined (not
   * checked here) for an unknown, stopped or deleted name. The form is this test's own regex, not the product's check: `scrypt`,
   * a 16-byte salt and a 64-byte key in canonical base64 (the last character before `==` carries no stray bits).
   */
  async function persistedStoredFor(username: string): Promise<string | undefined> {
    const [row] = await db.select({ passwordHash: users.passwordHash, isActive: users.isActive, deletedAt: users.deletedAt })
      .from(users).where(eq(users.username, username)).limit(1);
    if (!row?.isActive || row.deletedAt !== null) return undefined;
    return STRICT_STORED_FORM.test(row.passwordHash) ? row.passwordHash : UNKNOWN_ACCOUNT_PASSWORD_HASH;
  }

  async function persistedStoredForId(userId: string): Promise<string | undefined> {
    const [row] = await db.select({ passwordHash: users.passwordHash }).from(users).where(eq(users.id, userId)).limit(1);
    return row?.passwordHash;
  }

  async function newestFailure(): Promise<AuditShape | undefined> {
    const [row] = await db.select().from(auditEvents)
      .where(and(eq(auditEvents.action, 'LOGIN_FAILED'), eq(auditEvents.entityType, 'login_guard')))
      .orderBy(sql`${auditEvents.occurredAt} desc, ${auditEvents.id} desc`).limit(1);
    if (!row) return undefined;
    const after = (row.afterState ?? {}) as Record<string, unknown>;
    const metadata = (row.requestMetadata ?? {}) as Record<string, unknown>;
    return {
      action: row.action,
      entityType: row.entityType,
      actorUserIdIsNull: row.actorUserId === null,
      projectIdIsNull: row.projectId === null,
      beforeStateIsNull: row.beforeState === null,
      afterStateKeys: Object.keys(after).sort(),
      reason: after.reason,
      metadataKeys: Object.keys(metadata).sort(),
      operation: metadata.operation
    };
  }

  async function login(username: string, password: string) {
    address += 1;
    const request = new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username, password })
    });
    const sessionsBefore = await sessionCount();
    const auditBefore = await auditRowCount();
    const callsBefore = control.calls;
    const persistedStored = await persistedStoredFor(username);
    control.lastStored = undefined;
    const response = await app.fetch(request, { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    expect(persistedStored === undefined || (control.calls > callsBefore && control.lastStored === persistedStored),
      'login: persisted stored value (or, for a malformed one, the decoy) passed unchanged').toBe(true);
    return {
      status: response.status,
      code: body?.code,
      cookieSet: (response.headers.get('set-cookie') ?? '').includes('kanei_mvp_session='),
      newSessions: (await sessionCount()) - sessionsBefore,
      newAuditRows: (await auditRowCount()) - auditBefore,
      verifyCalls: control.calls - callsBefore
    };
  }

  async function ownPasswordStep(session: string | undefined, currentPassword: string) {
    address += 1;
    const sessionsBefore = await sessionCount();
    const auditBefore = await auditRowCount();
    const callsBefore = control.calls;
    const persistedStored = await persistedStoredForId(ids.active);
    control.lastStored = undefined;
    const response = await app.fetch(new Request('http://127.0.0.1:3081/api/me/password', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081', cookie: `kanei_mvp_session=${session ?? ''}` },
      body: JSON.stringify({ currentPassword })
    }), { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    const body = await response.json().catch(() => null) as { code?: unknown; inEffect?: unknown } | null;
    expect(control.calls > callsBefore && control.lastStored === persistedStored,
      'current-password step: persisted stored value passed unchanged').toBe(true);
    return {
      status: response.status, code: body?.code, inEffect: body?.inEffect, cookieSet: (response.headers.get('set-cookie') ?? '').includes('kanei_mvp_session='),
      newSessions: (await sessionCount()) - sessionsBefore,
      newAuditRows: (await auditRowCount()) - auditBefore,
      verifyCalls: control.calls - callsBefore
    };
  }

  it('an ordinary failure (no forcing): 401, no session, no cookie, one LOGIN_FAILED row, one password check', async () => {
    control.forceTrue = false;
    for (const kind of ['unknown', 'stopped', 'deleted', 'active'] as const) {
      const result = await login(names[kind], 'not-the-password');
      expect(result, `${kind}: ordinary failure`).toEqual({
        status: 401, code: 'INVALID_CREDENTIALS', cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1
      });
    }
  });

  for (const kind of ['unknown', 'stopped', 'deleted'] as const) {
    it(`with the password check forced true, the ${kind} name is refused exactly like an ordinary failure`, async () => {
      control.forceTrue = false;
      const reference = await login(names[kind], 'not-the-password');
      const referenceAudit = await newestFailure();
      expect(referenceAudit, 'reference failure row').toBeDefined();
      expect(referenceAudit?.reason, 'reference reason').toBe('invalid_credentials_or_inactive_user');

      control.forceTrue = true;
      try {
        for (const password of ['not-the-password', PASSWORD]) {
          const result = await login(names[kind], password);
          const label = `${kind} (${password === PASSWORD ? 'right' : 'wrong'} password, check forced true)`;
          expect(result, label).toEqual(reference);
          expect(await newestFailure(), `${label}: audit row shape`).toEqual(referenceAudit);
        }
      } finally {
        control.forceTrue = false;
      }
      if (kind !== 'unknown') {
        const rows = await db.select({ n: sql<number>`count(*)::int` }).from(sessions).where(eq(sessions.userId, ids[kind]));
        expect(rows[0]?.n, `${kind}: session rows`).toBe(0);
      }
    });
  }

  it('the active account with its right password still signs in (one check, one session, a cookie)', async () => {
    control.forceTrue = false;
    const result = await login(names.active, PASSWORD);
    expect(result, 'active: sign in').toEqual({
      status: 201, code: undefined, cookieSet: true, newSessions: 1, newAuditRows: 0, verifyCalls: 1
    });
  });

  // p7/sigterm13 (p7-sigterm12-accept Low-1, X5): step 1 of POST /api/me/password checks the current password through the same
  // verifyPassword as the login (the counted wrapper above), once, and its answer is what decides — forced true, a wrong
  // current password is taken. A compare of its own in that handler passes no check here. The session cookie is kept in a
  // variable only; every assertion compares statuses, codes, counts and booleans.
  it('a stored value outside the strict scrypt form fails at both login and the current-password step (p7/sigterm15)', async () => {
    control.forceTrue = false;
    for (const kind of ['prefixed', 'raw', 'empty'] as const) {
      const result = await login(malformedNames[kind], PASSWORD);
      expect(result, `${kind} stored value: login`).toEqual({
        status: 401, code: 'INVALID_CREDENTIALS', cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1
      });
      expect(await newestFailure(), `${kind} stored value: login audit row`).toMatchObject({
        action: 'LOGIN_FAILED', entityType: 'login_guard', reason: 'invalid_credentials_or_inactive_user'
      });
    }
  });

  it('the current-password step refuses every non-scrypt stored value and still counts one verifyPassword (p7/sigterm15)', async () => {
    control.forceTrue = false;
    address += 1;
    const signIn = await app.fetch(new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username: names.active, password: PASSWORD })
    }), { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    expect(signIn.status, 'sign in for the malformed stored values').toBe(201);
    const session = /(?:^|[;,]\s*)kanei_mvp_session=([^;,\s]+)/.exec(signIn.headers.get('set-cookie') ?? '')?.[1];
    expect(session !== undefined && session.length > 0, 'a session cookie was set for malformed stored values').toBe(true);
    for (const [kind, stored] of Object.entries(malformedStored) as Array<[keyof typeof malformedStored, string]>) {
      await db.update(users).set({ passwordHash: stored }).where(eq(users.id, ids.active));
      try {
        const result = await ownPasswordStep(session, PASSWORD);
        expect(result, `${kind} stored value: current-password step`).toEqual({
          status: 422, code: 'CURRENT_PASSWORD_INCORRECT', inEffect: undefined, cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1
        });
        expect(await newestFailure(), `${kind} stored value: current-password audit row`).toMatchObject({
          action: 'LOGIN_FAILED', entityType: 'login_guard', reason: 'invalid_current_password'
        });
      } finally {
        await db.update(users).set({ passwordHash: activeStored }).where(eq(users.id, ids.active));
      }
    }
    expect(await ownPasswordStep(session, PASSWORD), 'the valid stored value was restored').toEqual({
      status: 200, code: undefined, inEffect: false, cookieSet: false, newSessions: 0, newAuditRows: 0, verifyCalls: 1
    });
  });

  it('migration-looking stored values fail login without changing the persisted value (p7/sigterm17)', async () => {
    control.forceTrue = false;
    for (const [kind, userId] of Object.entries(legacyIds) as Array<[keyof typeof legacyIds, string]>) {
      const result = await login(legacyNames[kind], PASSWORD);
      expect(result, `${kind} stored value: login`).toEqual({
        status: 401, code: 'INVALID_CREDENTIALS', cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1
      });
      expect(await newestFailure(), `${kind} stored value: login audit row`).toMatchObject({
        action: 'LOGIN_FAILED', entityType: 'login_guard', reason: 'invalid_credentials_or_inactive_user'
      });
      expect(await storedHashIsUnchanged(userId, legacyStored[kind]), `${kind}: persisted stored value unchanged`).toBe(true);
    }
  });

  it('migration-looking stored values fail the current-password step without changing the persisted value (p7/sigterm17)', async () => {
    control.forceTrue = false;
    address += 1;
    const signIn = await app.fetch(new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username: names.active, password: PASSWORD })
    }), { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    expect(signIn.status, 'sign in for migration-looking current-password checks').toBe(201);
    const session = /(?:^|[;,]\s*)kanei_mvp_session=([^;,\s]+)/.exec(signIn.headers.get('set-cookie') ?? '')?.[1];
    expect(session !== undefined && session.length > 0, 'a session cookie was set for migration-looking checks').toBe(true);
    for (const [kind, stored] of Object.entries(legacyStored) as Array<[keyof typeof legacyStored, string]>) {
      await db.update(users).set({ passwordHash: stored }).where(eq(users.id, ids.active));
      try {
        const result = await ownPasswordStep(session, PASSWORD);
        expect(result, `${kind} stored value: current-password step`).toEqual({
          status: 422, code: 'CURRENT_PASSWORD_INCORRECT', inEffect: undefined, cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1
        });
        expect(await newestFailure(), `${kind} stored value: current-password audit row`).toMatchObject({
          action: 'LOGIN_FAILED', entityType: 'login_guard', reason: 'invalid_current_password'
        });
        expect(await storedHashIsUnchanged(ids.active, stored), `${kind}: persisted stored value unchanged`).toBe(true);
      } finally {
        await db.update(users).set({ passwordHash: activeStored }).where(eq(users.id, ids.active));
      }
    }
    expect(await ownPasswordStep(session, PASSWORD), 'the valid stored value was restored').toEqual({
      status: 200, code: undefined, inEffect: false, cookieSet: false, newSessions: 0, newAuditRows: 0, verifyCalls: 1
    });
  });

  it('POST /api/me/password checks the current password through verifyPassword, once, and follows its answer (p7/sigterm13)', async () => {
    control.forceTrue = false;
    address += 1;
    const signIn = await app.fetch(new Request('http://127.0.0.1:3081/api/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081' },
      body: JSON.stringify({ username: names.active, password: PASSWORD })
    }), { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    expect(signIn.status, 'sign in for the change').toBe(201);
    const session = /(?:^|[;,]\s*)kanei_mvp_session=([^;,\s]+)/.exec(signIn.headers.get('set-cookie') ?? '')?.[1];
    expect(session !== undefined && session.length > 0, 'a session cookie was set').toBe(true);

    expect(await ownPasswordStep(session, 'not-the-password'), 'wrong current password')
      .toEqual({ status: 422, code: 'CURRENT_PASSWORD_INCORRECT', inEffect: undefined, cookieSet: false, newSessions: 0, newAuditRows: 1, verifyCalls: 1 });
    expect(await ownPasswordStep(session, PASSWORD), 'right current password')
      .toEqual({ status: 200, code: undefined, inEffect: false, cookieSet: false, newSessions: 0, newAuditRows: 0, verifyCalls: 1 });
    control.forceTrue = true;
    try {
      expect(await ownPasswordStep(session, 'not-the-password'), 'wrong current password, check forced true')
        .toEqual({ status: 200, code: undefined, inEffect: false, cookieSet: false, newSessions: 0, newAuditRows: 0, verifyCalls: 1 });
    } finally {
      control.forceTrue = false;
    }
  });
});
