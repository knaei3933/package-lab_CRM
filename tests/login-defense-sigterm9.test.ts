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
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const control = vi.hoisted(() => ({ forceTrue: false, calls: 0 }));

vi.mock('../apps/api/src/password.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../apps/api/src/password.js')>();
  const verifyPassword = async (password: string, stored: string): Promise<boolean> => {
    control.calls += 1;
    const result = await actual.verifyPassword(password, stored);
    return control.forceTrue ? true : result;
  };
  return { ...actual, verifyPassword };
});

import { and, eq, inArray, sql } from 'drizzle-orm';
import { auditEvents, createDatabase, sessions, users, uuidv7 } from '@kanei/db';
import { createApp } from '../apps/api/src/app.js';
import { hashPassword } from '../apps/api/src/password.js';

const databaseUrl = process.env.DATABASE_URL!;
if (!/@127\.0\.0\.1:5434\/kanei_crm_mvp_test($|\?)/.test(databaseUrl)) {
  throw new Error('login defense tests require kanei_crm_mvp_test');
}

const PASSWORD = 'defense-sigterm9-right-pass';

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
  let address = 10;

  beforeAll(async () => {
    app = createApp({ db, allowedOrigins: ['http://127.0.0.1:3081'] });
    await db.execute('truncate table audit_events, sessions, users cascade');
    await db.insert(users).values([
      { id: ids.active, username: names.active, passwordHash: await hashPassword(PASSWORD), displayName: '多重の守り有効', role: 'staff' },
      { id: ids.stopped, username: names.stopped, passwordHash: await hashPassword(PASSWORD), displayName: '多重の守り停止', role: 'staff', isActive: false },
      { id: ids.deleted, username: names.deleted, passwordHash: await hashPassword(PASSWORD), displayName: '多重の守り削除', role: 'staff', deletedAt: new Date() }
    ]);
  });

  afterAll(async () => {
    control.forceTrue = false;
    await pool.end();
  });

  async function sessionCount(): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(sessions)
      .where(inArray(sessions.userId, [ids.active, ids.stopped, ids.deleted]));
    return rows[0]?.n ?? -1;
  }

  async function auditRowCount(): Promise<number> {
    const rows = await db.select({ n: sql<number>`count(*)::int` }).from(auditEvents);
    return rows[0]?.n ?? -1;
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
    const response = await app.fetch(request, { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
    const body = await response.json().catch(() => null) as { code?: unknown } | null;
    return {
      status: response.status,
      code: body?.code,
      cookieSet: (response.headers.get('set-cookie') ?? '').includes('kanei_mvp_session='),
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

    async function currentPasswordStep(currentPassword: string) {
      address += 1;
      const callsBefore = control.calls;
      const response = await app.fetch(new Request('http://127.0.0.1:3081/api/me/password', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:3081', cookie: `kanei_mvp_session=${session ?? ''}` },
        body: JSON.stringify({ currentPassword })
      }), { incoming: { socket: { remoteAddress: `192.0.2.${address}` } } });
      const body = await response.json().catch(() => null) as { code?: unknown; inEffect?: unknown } | null;
      return { status: response.status, code: body?.code, inEffect: body?.inEffect, verifyCalls: control.calls - callsBefore };
    }

    expect(await currentPasswordStep('not-the-password'), 'wrong current password')
      .toEqual({ status: 422, code: 'CURRENT_PASSWORD_INCORRECT', inEffect: undefined, verifyCalls: 1 });
    expect(await currentPasswordStep(PASSWORD), 'right current password')
      .toEqual({ status: 200, code: undefined, inEffect: false, verifyCalls: 1 });
    control.forceTrue = true;
    try {
      expect(await currentPasswordStep('not-the-password'), 'wrong current password, check forced true')
        .toEqual({ status: 200, code: undefined, inEffect: false, verifyCalls: 1 });
    } finally {
      control.forceTrue = false;
    }
  });
});
