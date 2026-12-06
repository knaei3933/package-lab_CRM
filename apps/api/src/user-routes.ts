import type { Context, Hono } from 'hono';
import { hasUnsafePostgresText } from './input-validation.js';
import { and, asc, eq, sql } from 'drizzle-orm';
import { projectAssignments, sessions, users } from '@kanei/db/schema';
import { uuidv7 } from '@kanei/db';
import { canPerform, MANAGEABLE_USER_ROLES, type UserRole } from '@kanei/core';
import { DISPLAY_NAME_MAX, displayNameLength } from '@kanei/core/user-input';
import { getSessionUser, ROLE_AWARE_SESSION_PREFIX, sessionTokenHashForRole, toActor, type AppDatabase } from './auth.js';
import { generateInitialPassword, hashPassword } from './password.js';
import type { AuditInput } from './p2-routes.js';
import { LOGIN_NAME_UNIQUE_INDEXES, sameLoginName, uniqueViolationConstraint } from './name-keys.js';

/**
 * P7 users: the representative's account lifecycle.
 *
 * Security shape:
 * - authorization uses the shared core (`user_account:manage`, admin only);
 * - a caller may name only the fields a route accepts, and a target may only be
 *   staff / viewer / auditor — there is deliberately no create/promote/demote
 *   admin path in this batch;
 * - generated passwords exist only in the one-time response and the scrypt
 *   hash; audit rows and later answers never contain either;
 * - writes and their audit rows share one transaction; row locks serialize the
 *   two writes that can otherwise race (create-by-login-name and lifecycle
 *   changes to the same user);
 * - suspension and password reset revoke every live session in the same
 *   transaction, and every request re-reads role/activity/assignments from DB.
 */
export interface UserRouteDeps {
  db: AppDatabase;
  recordAuditEvent: (writer: Pick<AppDatabase, 'insert'>, input: AuditInput) => Promise<void>;
}

/** p8/login-ci Q4: says that a name differing only in letter case is the same name. */
export const LOGIN_NAME_EXISTS_MESSAGE = 'このログイン名はすでに使われています（大文字・小文字の違いだけのログイン名も同じとみなします）';

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const USERNAME_PATTERN = /^[A-Za-z0-9._@+-]+$/;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

interface UserView {
  id: string;
  username: string;
  displayName: string;
  role: string;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
  assignmentCount: number;
}

function userView(row: {
  id: string; username: string; displayName: string; role: unknown; isActive: boolean;
  createdAt: Date; updatedAt: Date; assignmentCount?: number | string;
}): UserView {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: String(row.role),
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    assignmentCount: Number(row.assignmentCount ?? 0)
  };
}

function publicUser(row: UserView) {
  return {
    id: row.id,
    username: row.username,
    displayName: row.displayName,
    role: row.role,
    isActive: row.isActive,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    assignmentCount: row.assignmentCount
  };
}

export function parseUsername(value: unknown): { ok: true; value: string } | { ok: false } {
  if (typeof value !== 'string') return { ok: false };
  const value_ = value.trim();
  return value_.length >= 3 && value_.length <= 64
    && !/[\u0000-\u001f\u007f]/.test(value_)
    && USERNAME_PATTERN.test(value_)
    ? { ok: true, value: value_ } : { ok: false };
}

export function parseDisplayName(value: unknown): { ok: true; value: string } | { ok: false } {
  if (typeof value !== 'string') return { ok: false };
  const value_ = value.trim();
  // \p{Cf} also rejects zero-width spaces and bidi overrides; this matches the
  // customer name rule in p5-routes.ts rather than a users-only vocabulary.
  // p7/polish D23: counted in code points, like the customer name (p5-routes.ts) and the project name.
  // fix 1 (review L-3): the count lives in @kanei/core/user-input, which the web server action also calls.
  return value_.length >= 1 && displayNameLength(value_) <= DISPLAY_NAME_MAX &&!hasUnsafePostgresText(value_) && !/[\p{Cc}\p{Cf}]/u.test(value_)
    ? { ok: true, value: value_ } : { ok: false };
}

function parseManageableRole(value: unknown): value is Exclude<UserRole, 'admin'> {
  return typeof value === 'string' && (MANAGEABLE_USER_ROLES as readonly string[]).includes(value);
}

/** 401 → 403 → input/target; target existence is not leaked to a non-admin. */
async function requireAdmin(context: Context<any>, db: AppDatabase): Promise<
  { ok: true; user: NonNullable<Awaited<ReturnType<typeof getSessionUser>>> } | { ok: false; response: Response }
> {
  const user = await getSessionUser(context.req.raw, db);
  if (!user) return { ok: false, response: context.json({ error: '認証が必要です', code: 'AUTH_REQUIRED' }, 401) };
  if (!canPerform(toActor(user), 'user_account:manage', 'F1').allowed) {
    return { ok: false, response: context.json({ error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' }, 403) };
  }
  return { ok: true, user };
}

async function assignmentCounts(db: AppDatabase): Promise<Map<string, number>> {
  const rows = await db.select({ userId: projectAssignments.userId }).from(projectAssignments);
  return rows.reduce((map, row) => {
    map.set(row.userId, (map.get(row.userId) ?? 0) + 1);
    return map;
  }, new Map<string, number>());
}

export function registerUserRoutes(app: Hono<any>, { db, recordAuditEvent }: UserRouteDeps): void {
  const userColumns = {
    id: users.id,
    username: users.username,
    displayName: users.displayName,
    role: users.role,
    isActive: users.isActive,
    createdAt: users.createdAt,
    updatedAt: users.updatedAt
  };
  const badId = (name: string) => ({ error: `指定された対象のIDが正しくありません。画面を再読み込みしてください`, code: 'INVALID_PATH_PARAMETER' });
  const badBody = (field: string) => ({ error: '入力内容を確認してください', code: 'VALIDATION_FAILED', field });
  const notFound = { error: '利用者が見つかりません', code: 'USER_NOT_FOUND' } as const;

  async function countAssignments(tx: Pick<AppDatabase, 'select'>, userId: string): Promise<number> {
    const rows = await tx.select({ projectId: projectAssignments.projectId })
      .from(projectAssignments).where(eq(projectAssignments.userId, userId));
    return rows.length;
  }

  app.get('/api/users', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    context.header('Cache-Control', 'private, no-store');
    const rows = await db.select(userColumns).from(users)
      .where(sql`${users.deletedAt} is null`)
      .orderBy(asc(users.createdAt), asc(users.id));
    const counts = await assignmentCounts(db);
    return context.json({
      manageableRoles: MANAGEABLE_USER_ROLES,
      users: rows.map((row) => publicUser(userView({ ...row, assignmentCount: counts.get(row.id) ?? 0 })))
    });
  });

  app.post('/api/users', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    if (context.req.header('Idempotency-Key') !== undefined) {
      return context.json({ error: 'はじめのパスワードは一度だけ表示します。画面からもう一度新しい操作として送ってください', code: 'USER_ONE_TIME_KEY_FORBIDDEN' }, 400);
    }
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return context.json(badBody('body'), 422);
    }
    const username = parseUsername(body.username);
    const displayName = parseDisplayName(body.displayName);
    if (!username.ok) return context.json(badBody('username'), 422);
    if (!displayName.ok) return context.json(badBody('displayName'), 422);
    if (!parseManageableRole(body.role)) return context.json(badBody('role'), 422);
    const role = body.role as Exclude<UserRole, 'admin'>;
    const loginKey = username.value.toLowerCase();

    const now = new Date();
    const password = generateInitialPassword();
    const passwordHash = await hashPassword(password);
    const id = uuidv7(now);
    const created = await db.transaction(async (tx) => {
      // Serialize same-name creates. p8/login-ci Q4: the lookup folds letter case
      // like 0036's users_username_lower_unique and, like that index, counts
      // every row (a soft-deleted one too); the index remains the final defense.
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${loginKey}, 215470))`);
      const [existing] = await tx.select({ id: users.id })
        .from(users)
        .where(sameLoginName(users.username, username.value))
        .limit(1);
      if (existing) return null;
      await tx.insert(users).values({
        id,
        username: username.value,
        passwordHash,
        displayName: displayName.value,
        role,
        isActive: true,
        createdAt: now,
        updatedAt: now
      });
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: access.user.id,
        action: 'USER_CREATED',
        entityType: 'user_account',
        entityId: id,
        beforeState: null,
        afterState: { id, username: username.value, displayName: displayName.value, role, isActive: true },
        occurredAt: now,
        requestMetadata: { operation: 'user_account:manage' }
      });
      return id;
    }).catch((error: unknown) => {
      // Another writer (e.g. the bootstrap script, which takes a different lock) won the race.
      const constraint = uniqueViolationConstraint(error);
      if (constraint !== null && LOGIN_NAME_UNIQUE_INDEXES.has(constraint)) return null;
      throw error;
    });
    if (!created) {
      return context.json({ error: LOGIN_NAME_EXISTS_MESSAGE, code: 'USER_LOGIN_NAME_EXISTS' }, 409);
    }
    context.header('Cache-Control', 'private, no-store');
    return context.json({
      user: { id, username: username.value, displayName: displayName.value, role, isActive: true, assignmentCount: 0 },
      initialPassword: password
    }, 201);
  });

  app.post('/api/users/:userId/deactivate', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    const userId = context.req.param('userId');
    if (!isUuid(userId)) return context.json(badId('userId'), 400);
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for('update');
      if (!target || target.deletedAt !== null) return { kind: 'not_found' as const };
      if (target.role === 'admin') return { kind: 'admin_forbidden' as const };
      if (!target.isActive) return { kind: 'not_found' as const };
      if (target.id === access.user.id) return { kind: 'self_forbidden' as const };
      const assignmentCount = await countAssignments(tx, userId);
      const before = publicUser(userView({ ...target, assignmentCount }));
      const updated = { isActive: false, updatedAt: now };
      await tx.update(users).set(updated).where(eq(users.id, userId));
      await tx.update(sessions).set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), sql`${sessions.revokedAt} is null`));
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: access.user.id,
        action: 'USER_DEACTIVATED',
        entityType: 'user_account',
        entityId: userId,
        beforeState: before,
        afterState: { ...before, isActive: false, updatedAt: now.toISOString() },
        occurredAt: now,
        requestMetadata: { operation: 'user_account:manage' }
      });
      return { kind: 'ok' as const, user: { ...before, isActive: false } };
    });
    if (result.kind === 'not_found') return context.json(notFound, 404);
    if (result.kind === 'admin_forbidden') {
      return context.json({ error: '代表者の停止・役割変更はこの画面では行えません', code: 'USER_ADMIN_TARGET_FORBIDDEN' }, 422);
    }
    if (result.kind === 'self_forbidden') {
      return context.json({ error: '自分自身は停止できません', code: 'USER_SELF_DEACTIVATION_FORBIDDEN' }, 422);
    }
    context.header('Cache-Control', 'private, no-store');
    return context.json({ user: result.user });
  });

  app.post('/api/users/:userId/resume', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    const userId = context.req.param('userId');
    if (!isUuid(userId)) return context.json(badId('userId'), 400);
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for('update');
      if (!target || target.deletedAt !== null || target.isActive) return { kind: 'not_found' as const };
      if (target.role === 'admin') return { kind: 'admin_forbidden' as const };
      const assignmentCount = await countAssignments(tx, userId);
      const before = publicUser(userView({ ...target, assignmentCount }));
      const updated = { isActive: true, updatedAt: now };
      await tx.update(users).set(updated).where(eq(users.id, userId));
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: access.user.id,
        action: 'USER_RESUMED',
        entityType: 'user_account',
        entityId: userId,
        beforeState: before,
        afterState: { ...before, isActive: true, updatedAt: now.toISOString() },
        occurredAt: now,
        requestMetadata: { operation: 'user_account:manage' }
      });
      return { kind: 'ok' as const, user: { ...before, isActive: true } };
    });
    if (result.kind === 'not_found') return context.json(notFound, 404);
    if (result.kind === 'admin_forbidden') {
      return context.json({ error: '代表者の停止・役割変更はこの画面では行えません', code: 'USER_ADMIN_TARGET_FORBIDDEN' }, 422);
    }
    context.header('Cache-Control', 'private, no-store');
    return context.json({ user: result.user });
  });

  app.post('/api/users/:userId/password-reset', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    if (context.req.header('Idempotency-Key') !== undefined) {
      return context.json({ error: 'はじめのパスワードは一度だけ表示します。画面からもう一度新しい操作として送ってください', code: 'USER_ONE_TIME_KEY_FORBIDDEN' }, 400);
    }
    const userId = context.req.param('userId');
    if (!isUuid(userId)) return context.json(badId('userId'), 400);
    const now = new Date();
    const password = generateInitialPassword();
    const passwordHash = await hashPassword(password);
    const result = await db.transaction(async (tx) => {
      const [target] = await tx.select({
        id: users.id, username: users.username, displayName: users.displayName, role: users.role, deletedAt: users.deletedAt,
        isActive: users.isActive, createdAt: users.createdAt, updatedAt: users.updatedAt
      }).from(users).where(eq(users.id, userId)).limit(1).for('update');
      if (!target || target.deletedAt !== null) return { kind: 'not_found' as const };
      if (target.role === 'admin') return { kind: 'admin_forbidden' as const };
      if (!target.isActive) return { kind: 'inactive' as const };
      const assignmentCount = await countAssignments(tx, userId);
      const before = publicUser(userView(target));
      await tx.update(users).set({ passwordHash, updatedAt: now }).where(eq(users.id, userId));
      await tx.update(sessions).set({ revokedAt: now })
        .where(and(eq(sessions.userId, userId), sql`${sessions.revokedAt} is null`));
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: access.user.id,
        action: 'USER_PASSWORD_RESET',
        entityType: 'user_account',
        entityId: userId,
        beforeState: before,
        afterState: { ...before, updatedAt: now.toISOString(), passwordChanged: true },
        occurredAt: now,
        requestMetadata: { operation: 'user_account:manage' }
      });
      return { kind: 'ok' as const, user: before };
    });
    if (result.kind === 'not_found') return context.json(notFound, 404);
    if (result.kind === 'admin_forbidden') {
      return context.json({ error: '代表者のパスワード出しなおしはこの画面では行えません', code: 'USER_ADMIN_TARGET_FORBIDDEN' }, 422);
    }
    if (result.kind === 'inactive') {
      return context.json({ error: '停止中の利用者は、再開してからパスワードを出しなおせます', code: 'USER_INACTIVE' }, 422);
    }
    context.header('Cache-Control', 'private, no-store');
    return context.json({ user: result.user, oneTimePassword: password });
  });

  app.patch('/api/users/:userId/role', async (context) => {
    const access = await requireAdmin(context, db);
    if (!access.ok) return access.response;
    const userId = context.req.param('userId');
    if (!isUuid(userId)) return context.json(badId('userId'), 400);
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !parseManageableRole(body.role)) {
      return context.json(badBody('role'), 422);
    }
    const nextRole = body.role as Exclude<UserRole, 'admin'>;
    const now = new Date();
    const result = await db.transaction(async (tx) => {
      const [target] = await tx.select().from(users).where(eq(users.id, userId)).limit(1).for('update');
      if (!target || target.deletedAt !== null || !target.isActive) return { kind: 'not_found' as const };
      if (target.role === 'admin') return { kind: 'admin_forbidden' as const };
      if (target.role === nextRole) return { kind: 'unchanged' as const };
      const assignmentCount = await countAssignments(tx, userId);
      const before = publicUser(userView({ ...target, assignmentCount }));
      const updated = { role: nextRole, updatedAt: now };
      await tx.update(users).set(updated).where(eq(users.id, userId));
      // The role-aware session hash lets an old build fail closed for auditor
      // sessions. Rewrite the hash prefix in the same transaction so staff and
      // viewer changes keep the session; the existing 0032 trigger deliberately
      // revokes sessions when a target becomes auditor, forcing a new login.
      const liveSessions = await tx.select({ id: sessions.id, tokenHash: sessions.tokenHash })
        .from(sessions).where(and(eq(sessions.userId, userId), sql`${sessions.revokedAt} is null`));
      for (const session of liveSessions) {
        const bare = session.tokenHash.startsWith(`${ROLE_AWARE_SESSION_PREFIX}`)
          ? session.tokenHash.slice(ROLE_AWARE_SESSION_PREFIX.length)
          : session.tokenHash;
        await tx.update(sessions).set({ tokenHash: sessionTokenHashForRole(bare, nextRole) })
          .where(eq(sessions.id, session.id));
      }
      await recordAuditEvent(tx, {
        projectId: null,
        id: uuidv7(now),
        actorUserId: access.user.id,
        action: 'USER_ROLE_CHANGED',
        entityType: 'user_account',
        entityId: userId,
        beforeState: before,
        afterState: { ...before, role: nextRole, updatedAt: now.toISOString() },
        occurredAt: now,
        requestMetadata: { operation: 'user_account:manage' }
      });
      return { kind: 'ok' as const, user: { ...before, role: nextRole } };
    });
    if (result.kind === 'not_found') return context.json(notFound, 404);
    if (result.kind === 'unchanged') {
      return context.json({ error: '選んだ役割は、いまの役割と同じです', code: 'USER_ROLE_UNCHANGED' }, 422);
    }
    if (result.kind === 'admin_forbidden') {
      return context.json({ error: '代表者の停止・役割変更はこの画面では行えません', code: 'USER_ADMIN_TARGET_FORBIDDEN' }, 422);
    }
    context.header('Cache-Control', 'private, no-store');
    return context.json({ user: result.user });
  });
}
