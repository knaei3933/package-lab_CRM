import type { Hono } from 'hono';
import { hasUnsafePostgresText } from './input-validation.js';
import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { ERROR_MESSAGES_JA } from './error-codes.js';
import { escapeLikePattern } from './search-routes.js';
import { accounts, auditEvents, projects, users } from '@kanei/db/schema';
import { uuidv7 } from '@kanei/db';
import { canPerform } from '@kanei/core';
import { desc } from 'drizzle-orm';
import { getSessionUser, toActor, type AppDatabase } from './auth.js';
import type { AuditInput } from './p2-routes.js';
import { normalizeRecipientEmail, postgresCode } from './p2-routes.js';
import { PROFILE_FIELDS, PROFILE_PARSERS, type ProfileField } from './partner-profile.js';
import { decodePartnerCursor, encodePartnerCursor, keyOfRow, partnerCursorFingerprint, partnerKeysetFilter, partnerOrder, type PartnerCursor, type PartnerKey } from './partner-cursor.js';
import { PARTNER_NAME_UNIQUE_INDEXES, samePartnerName } from './name-keys.js';

/** p8/login-ci Q5: says that a name differing only in full-width / half-width form is the same name. */
export const PARTNER_NAME_DUPLICATE_MESSAGE = '同じ名前の顧客がすでに登録されています（全角・半角の違いだけの名前も同じとみなします）。一覧で確認してください';

/**
 * P5 R5 (audit44b REMAINING §1, the premise of N4): 取引先の連絡先. The sender
 * check of an approval mail compares its From domain with the issuing
 * organization's registered address (accounts.contact_email). Until P5 that
 * value could only be written by SQL, so every mail read 「照合していません」.
 *
 * - GET   /api/partner-accounts                         the customers and セブン化学 accounts (admin only)
 * - PATCH /api/partner-accounts/:accountId/contact-email { contactEmail: string | null } → 200
 *
 * P7 (migration 0034: accounts.postal_code / address / phone, all nullable):
 * - POST  /api/partner-accounts                         create a customer (role end_customer) → 201, PARTNER_ACCOUNT_CREATED
 * - PATCH /api/partner-accounts/:accountId/profile      { postalCode?, address?, phone? } → 200, PARTNER_PROFILE_UPDATED
 * - PATCH /api/partner-accounts/:accountId/identity     { name, externalCode } → 200, PARTNER_IDENTITY_UPDATED
 * - PATCH /api/partner-accounts/:accountId/activation   { isActive } → 200, PARTNER_ACTIVATION_UPDATED
 * - GET   /api/partner-accounts/history                 the recent audit rows of these accounts (admin only)
 * p7/seven (go-live rehearsal F1: an empty production database had no way to get its セブン化学 row):
 * - POST  /api/partner-accounts/seven                   create THE セブン化学 account (role seven) once → 201, SEVEN_ACCOUNT_CREATED;
 *                                                       409 SEVEN_ACCOUNT_EXISTS while a non-deleted セブン化学 row exists (active or stopped).
 *   Same fields, checks and audit shape as the customer creation. Creation only: no edit / stop path for セブン化学.
 * All three are admin only (`partner_account:manage`): an address and a telephone number are company
 * information the other roles never read (the GET answers and every audit view keep them back).
 *
 * P5: the contact-email column only — no migration. Admin only (`partner_contact:manage`:
 * the registered domain decides which approval mails count by themselves, so
 * setting it is the representative's decision). Every change is written with
 * its append-only audit row (PARTNER_CONTACT_EMAIL_UPDATED, before → after) in
 * one transaction. Maker accounts keep their own page (/makers). No amount is
 * part of any answer. Writes carry Idempotency-Key like every other write
 * (app.ts middleware).
 */
export interface P5RouteDeps {
  db: AppDatabase;
  recordAuditEvent: (writer: Pick<AppDatabase, 'insert'>, input: AuditInput) => Promise<void>;
}

/** P7: customers are created here; the セブン化学 account has its own once-only route (p7/seven). */
const CREATABLE_ROLE = 'end_customer' as const;
const SEVEN_ROLE = 'seven' as const;
/** pg_advisory_xact_lock key space of the セブン化学 creation (user creation uses 215470, login 215468/215469). */
const SEVEN_CREATE_LOCK = 215471;
/** This batch changes only customers; セブン化学 and makers stay on their existing paths. */
const CUSTOMER_ROLE = CREATABLE_ROLE;

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value: unknown): value is string => typeof value === 'string' && UUID_PATTERN.test(value);

/** The account roles whose contact address the sender check reads (顧客・セブン化学). */
export const PARTNER_ACCOUNT_ROLES = ['end_customer', 'seven'] as const;

type Identity = { name: string; externalCode: string | null };

/**
 * The same shapes as creation: whitespace collapses in the name, an optional code is trimmed,
 * name length is code points, and control/format characters are refused.
 * `externalCode: null` removes the code; omission is a request shape error.
 */
function parseIdentity(body: Record<string, unknown>): { ok: true; identity: Identity } | {
  ok: false; field: 'name' | 'externalCode'; message: string;
} {
  if (!Object.hasOwn(body, 'name') || !Object.hasOwn(body, 'externalCode')) {
    return { ok: false, field: 'name', message: '顧客の名前（name）と取引先コード（externalCode）を指定してください。コードを消すときは null です' };
  }
  const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
  if (name.length === 0 || [...name].length > 200 || hasUnsafePostgresText(name) || /[\p{Cc}\p{Cf}]/u.test(name)) {
    return { ok: false, field: 'name', message: '顧客の名前（200 文字まで）を入力してください' };
  }
  const rawCode = body.externalCode;
  const externalCode = rawCode === null || rawCode === ''
    ? null
    : typeof rawCode === 'string' && rawCode.trim().length > 0 && rawCode.trim().length <= 64 && !hasUnsafePostgresText(rawCode) && !/[\p{Cc}\p{Cf}]/u.test(rawCode)
      ? rawCode.trim()
      : undefined;
  if (externalCode === undefined) {
    return { ok: false, field: 'externalCode', message: '取引先コードは 64 文字までで入力してください。消すときは null です' };
  }
  return { ok: true, identity: { name, externalCode } };
}

/**
 * p8 G6 (REMAINING §2, p7-int B5): /partners showed every customer on one screen. With any of
 * `q` / `sort` / `limit` / `cursor` the list answers one page: `limit` 1–100 (default 20; more is cut to
 * 100), `sort` name (role, name) / code / updated (newest change first), `q` up to 100 characters matched
 * as plain text (`%` and `_` are not wildcards) against the name, the code and the contact e-mail. Owner
 * decision: the postal code, address and telephone are the representative's and are never search targets,
 * so a search cannot be used to probe them. Without these keys the answer is the whole list as before (the
 * project-creation picker).
 *
 * Fix 1 (review L-2): the pages are a keyset (`cursor`, partner-cursor.ts), no longer OFFSET, so a boundary
 * does not move when rows are created, stopped or deleted between two reads (name and code orders; in the
 * updated order a stop is itself a change of the sort key, fix 3 K-2). The old `page` / `offset`
 * parameters are refused (400 BAD_REQUEST, field page) rather than silently read as page 1.
 * Fix 2 (re-review Low K-1): a row whose own sort key (name / code / updated_at — any write moves updated_at)
 * changes between two reads is outside that guarantee and can be listed again on a later page; see
 * partner-cursor.ts for the exact contract.
 */
export const PARTNER_PAGE_DEFAULT_LIMIT = 20;
export const PARTNER_PAGE_MAX_LIMIT = 100;
export const PARTNER_QUERY_MAX_LENGTH = 100;
export const PARTNER_LIST_SORTS = ['name', 'code', 'updated'] as const;
type PartnerListSort = (typeof PARTNER_LIST_SORTS)[number];
type PartnerListQuery =
  | { kind: 'all' }
  | { kind: 'page'; q: string | null; sort: PartnerListSort; limit: number; cursor: string | null }
  | { kind: 'invalid'; field: 'q' | 'sort' | 'limit' }
  | { kind: 'retired'; field: 'page' };

export function parsePartnerListQuery(read: (key: string) => string | undefined): PartnerListQuery {
  if (read('page') !== undefined || read('offset') !== undefined) return { kind: 'retired', field: 'page' };
  const raw = { q: read('q'), sort: read('sort'), limit: read('limit'), cursor: read('cursor') };
  if (raw.q === undefined && raw.sort === undefined && raw.limit === undefined && raw.cursor === undefined) return { kind: 'all' };
  let q: string | null = null;
  if (raw.q !== undefined) {
    const text = raw.q.replace(/\s+/g, ' ').trim();
    if ([...text].length > PARTNER_QUERY_MAX_LENGTH || hasUnsafePostgresText(text) || /[\p{Cc}\p{Cf}]/u.test(text)) return { kind: 'invalid', field: 'q' };
    q = text.length > 0 ? text : null;
  }
  const sort = raw.sort === undefined || raw.sort === '' ? 'name' : raw.sort;
  if (!(PARTNER_LIST_SORTS as readonly string[]).includes(sort)) return { kind: 'invalid', field: 'sort' };
  const whole = (value: string | undefined, fallback: number) => (value === undefined || value === '' ? fallback : /^[1-9][0-9]{0,5}$/.test(value) ? Number(value) : null);
  const limit = whole(raw.limit, PARTNER_PAGE_DEFAULT_LIMIT);
  if (limit === null) return { kind: 'invalid', field: 'limit' };
  // The cursor's own shape is checked against the read's fingerprint by the route (400 INVALID_CURSOR).
  return { kind: 'page', q, sort: sort as PartnerListSort, limit: Math.min(limit, PARTNER_PAGE_MAX_LIMIT), cursor: raw.cursor ?? null };
}

export function registerP5Routes(app: Hono<any>, { db, recordAuditEvent }: P5RouteDeps): void {
  const unauthorized = { error: '認証が必要です', code: 'AUTH_REQUIRED' } as const;
  const ceoOnly = { error: 'この操作は代表者だけが行えます', code: 'CEO_ONLY' } as const;
  const notFound = { error: '取引先が見つかりません', code: 'PARTNER_ACCOUNT_NOT_FOUND' } as const;
  // Round 2 (p5-int review L-3): every answer of these routes — 200, 401, 403, 4xx — is private and never cached.
  const NO_STORE = { 'cache-control': 'private, no-store' } as const;
  const reply = (context: any, body: unknown, status: number) => context.json(body, status, NO_STORE);

  async function authorize(context: any, operation: 'partner_contact:manage' | 'partner_account:manage' = 'partner_contact:manage') {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return { ok: false as const, response: reply(context, unauthorized, 401) };
    if (!canPerform(toActor(user), operation, 'F1').allowed) {
      return { ok: false as const, response: reply(context, ceoOnly, 403) };
    }
    return { ok: true as const, user };
  }

  app.get('/api/partner-accounts', async (context) => {
    const auth = await authorize(context);
    if (!auth.ok) return auth.response;
    // p8 G6: with any of q / sort / page / limit the list is one page, narrowed and ordered here.
    const paging = parsePartnerListQuery((key) => context.req.query(key));
    if (paging.kind === 'retired') {
      return reply(context, { error: ERROR_MESSAGES_JA.BAD_REQUEST, code: 'BAD_REQUEST', field: paging.field }, 400);
    }
    if (paging.kind === 'invalid') {
      return reply(context, { error: ERROR_MESSAGES_JA.VALIDATION_FAILED, code: 'VALIDATION_FAILED', field: paging.field }, 422);
    }
    const includeInactive = context.req.query('includeInactive') === 'true';
    let cursor: PartnerCursor | null = null;
    let fingerprint = '';
    if (paging.kind === 'page') {
      fingerprint = partnerCursorFingerprint({ q: paging.q, sort: paging.sort, includeInactive });
      if (paging.cursor !== null) {
        cursor = decodePartnerCursor(paging.cursor, fingerprint, paging.sort);
        if (!cursor) return reply(context, { error: ERROR_MESSAGES_JA.INVALID_CURSOR, code: 'INVALID_CURSOR' }, 400);
      }
    }
    const visible = and(
      inArray(accounts.role, [...PARTNER_ACCOUNT_ROLES]),
      isNull(accounts.deletedAt),
      // The project-creation picker can call this read without the query; /partners asks for stopped rows too.
      includeInactive ? undefined : eq(accounts.isActive, true)
    );
    // The search reads the name, the code and the contact e-mail only — never the postal code, address or telephone.
    const where = paging.kind === 'page' && paging.q !== null
      ? and(visible, or(
        sql`${accounts.name} ILIKE ${`%${escapeLikePattern(paging.q)}%`}`,
        sql`${accounts.externalCode} ILIKE ${`%${escapeLikePattern(paging.q)}%`}`,
        sql`${accounts.contactEmail} ILIKE ${`%${escapeLikePattern(paging.q)}%`}`
      ))
      : visible;
    const sort: PartnerListSort = paging.kind === 'page' ? paging.sort : 'name';
    // Reading backwards (前へ) walks the reversed order from the key and turns the rows round afterwards.
    const backwards = cursor?.direction === 'b';
    const columns = {
      id: accounts.id,
      name: accounts.name,
      role: sql<string>`${accounts.role}::text`,
      externalCode: accounts.externalCode,
      contactEmail: accounts.contactEmail,
      postalCode: accounts.postalCode,
      address: accounts.address,
      phone: accounts.phone,
      isActive: accounts.isActive,
      updatedAt: accounts.updatedAt,
      updatedAtText: sql<string>`${accounts.updatedAt}::text`
    };
    const fetched = paging.kind === 'page'
      ? await db.select(columns).from(accounts)
        .where(and(where, cursor ? partnerKeysetFilter(cursor.key, cursor.id, cursor.direction) : undefined))
        .orderBy(...partnerOrder(sort, backwards))
        // One row more than the page says whether more rows lie in the reading direction.
        .limit(paging.limit + 1)
      : await db.select(columns).from(accounts).where(where).orderBy(...partnerOrder(sort, false));
    const moreAhead = paging.kind === 'page' && fetched.length > paging.limit;
    const window = moreAhead ? fetched.slice(0, (paging as { limit: number }).limit) : fetched;
    const keyedRows = backwards ? [...window].reverse() : window;
    const rows = keyedRows.map(({ updatedAtText: _text, ...row }) => row);
    const rowIds = rows.map((row) => row.id);
    // Which projects name each account (code only), so two 「株式会社…」 can be told apart.
    const used = rows.length === 0 ? [] : await db.select({
      code: projects.code,
      status: sql<string>`${projects.status}::text`,
      endCustomerAccountId: projects.endCustomerAccountId,
      sevenAccountId: projects.sevenAccountId
    }).from(projects).where(and(
      isNull(projects.deletedAt),
      or(inArray(projects.endCustomerAccountId, rowIds), inArray(projects.sevenAccountId, rowIds))
    )).orderBy(asc(projects.code));
    let pageFacts: Record<string, unknown> = {};
    if (paging.kind === 'page') {
      const [{ total }] = await db.select({ total: sql<number>`count(*)::int` }).from(accounts).where(where) as [{ total: number }];
      // /partners offers the once-only セブン化学 registration while none exists (stopped or not), whatever page is shown.
      const [seven] = await db.select({ id: accounts.id }).from(accounts)
        .where(and(eq(accounts.role, SEVEN_ROLE), isNull(accounts.deletedAt))).limit(1);
      // The edges of this page: the key of its first / last row, or — on an empty page — the cursor's own key.
      const first = keyedRows[0];
      const last = keyedRows.at(-1);
      const headKey = first ? { key: keyOfRow(sort, first), id: first.id } : cursor ? { key: cursor.key, id: cursor.id } : null;
      const tailKey = last ? { key: keyOfRow(sort, last), id: last.id } : cursor ? { key: cursor.key, id: cursor.id } : null;
      const exists = async (edge: { key: PartnerKey; id: string } | null, direction: 'a' | 'b') => {
        if (!edge) return false;
        const [row] = await db.select({ id: accounts.id }).from(accounts)
          .where(and(where, partnerKeysetFilter(edge.key, edge.id, direction))).limit(1);
        return row !== undefined;
      };
      const hasMore = backwards ? await exists(tailKey, 'a') : moreAhead;
      const hasPrevious = !cursor ? false : backwards ? moreAhead : await exists(headKey, 'b');
      pageFacts = {
        pagination: {
          limit: paging.limit, total, hasMore, hasPrevious,
          nextCursor: hasMore && tailKey ? encodePartnerCursor(fingerprint, tailKey.key, tailKey.id, 'a') : null,
          previousCursor: hasPrevious && headKey ? encodePartnerCursor(fingerprint, headKey.key, headKey.id, 'b') : null
        },
        sevenRegistered: seven !== undefined
      };
    }
    return context.json({
      ...pageFacts,
      accounts: rows.map((row) => ({
        ...row,
        projectCodes: used
          .filter((project) => (row.role === 'seven' ? project.sevenAccountId : project.endCustomerAccountId) === row.id)
          .map((project) => project.code)
          .slice(0, 20),
        openProjectCount: used
          .filter((project) => project.status !== 'ARCHIVED' && (row.role === 'seven' ? project.sevenAccountId : project.endCustomerAccountId) === row.id)
          .length
      }))
    }, 200, NO_STORE);
  });

  app.patch('/api/partner-accounts/:accountId/contact-email', async (context) => {
    const auth = await authorize(context);
    if (!auth.ok) return auth.response;
    const accountId = context.req.param('accountId');
    if (!isUuid(accountId)) {
      return reply(context, { error: '経路パラメータ（accountId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    const body = await context.req.json().catch(() => null) as { contactEmail?: unknown } | null;
    if (!body || typeof body !== 'object' || !Object.hasOwn(body, 'contactEmail')) {
      return reply(context, { error: '連絡先メールアドレス（contactEmail）を指定してください。消すときは null です', code: 'PARTNER_CONTACT_EMAIL_INVALID' }, 422);
    }
    let contactEmail: string | null = null;
    if (body.contactEmail !== null && !(typeof body.contactEmail === 'string' && body.contactEmail.trim().length === 0)) {
      const email = normalizeRecipientEmail(body.contactEmail);
      if (!email.ok) {
        return reply(context, { error: 'メールアドレスの形式で入力してください（例: approvals@customer.example.jp）', code: 'PARTNER_CONTACT_EMAIL_INVALID' }, 422);
      }
      contactEmail = email.email;
    }
    const now = new Date();
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select({
        id: accounts.id, name: accounts.name, role: sql<string>`${accounts.role}::text`, isActive: accounts.isActive,
        contactEmail: accounts.contactEmail, deletedAt: accounts.deletedAt
      }).from(accounts).where(eq(accounts.id, accountId)).limit(1).for('update');
      if (!locked || locked.deletedAt || !(PARTNER_ACCOUNT_ROLES as readonly string[]).includes(locked.role)) return null;
      if (locked.contactEmail === contactEmail) return { changed: false as const, account: locked };
      await tx.update(accounts).set({ contactEmail, updatedAt: now }).where(eq(accounts.id, accountId));
      await recordAuditEvent(tx, {
        projectId: null,
        actorUserId: auth.user.id,
        action: 'PARTNER_CONTACT_EMAIL_UPDATED',
        entityType: 'account',
        entityId: accountId,
        beforeState: { id: accountId, role: locked.role, contactEmail: locked.contactEmail },
        afterState: { id: accountId, role: locked.role, contactEmail },
        occurredAt: now,
        requestMetadata: { operation: 'partner_contact:manage' }
      });
      return { changed: true as const, account: { ...locked, contactEmail } };
    });
    if (!outcome) return reply(context, notFound, 404);
    return reply(context, {
      id: outcome.account.id,
      name: outcome.account.name,
      role: outcome.account.role,
      contactEmail: outcome.account.contactEmail,
      changed: outcome.changed
    }, 200);
  });

  // ---- P7: create a customer, edit its postal code / address / telephone, read the history.
  const PARTNER_ACTIONS = ['PARTNER_ACCOUNT_CREATED', 'SEVEN_ACCOUNT_CREATED', 'PARTNER_PROFILE_UPDATED', 'PARTNER_IDENTITY_UPDATED', 'PARTNER_ACTIVATION_UPDATED', 'PARTNER_CONTACT_EMAIL_UPDATED'] as const;

  function profileInvalid(context: any, field: ProfileField, message: string) {
    return reply(context, { error: message, code: 'PARTNER_PROFILE_INVALID', field }, 422);
  }

  /** Parses the keys of `body` that are named in `wanted`; the first invalid field is the answer. */
  function parseProfile(body: Record<string, unknown>, wanted: readonly ProfileField[]) {
    const values: Partial<Record<ProfileField, string | null>> = {};
    for (const field of wanted) {
      const parsed = PROFILE_PARSERS[field](body[field]);
      if (!parsed.ok) return { ok: false as const, field: parsed.field, message: parsed.message };
      values[field] = parsed.value;
    }
    return { ok: true as const, values };
  }

  app.post('/api/partner-accounts', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply(context, { error: '顧客の名前（200 文字まで）を入力してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'name' }, 422);
    }
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
    if (name.length === 0 || [...name].length > 200 || hasUnsafePostgresText(name) || /[\p{Cc}\p{Cf}]/u.test(name)) {
      return reply(context, { error: '顧客の名前（200 文字まで）を入力してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'name' }, 422);
    }
    const rawCode = body.externalCode;
    const externalCode = rawCode === undefined || rawCode === null || rawCode === ''
      ? null
      : typeof rawCode === 'string' && rawCode.trim().length > 0 && rawCode.trim().length <= 64 && !hasUnsafePostgresText(rawCode) && !/[\p{Cc}\p{Cf}]/u.test(rawCode)
        ? rawCode.trim()
        : undefined;
    if (externalCode === undefined) {
      return reply(context, { error: '取引先コードは 64 文字までで入力してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'externalCode' }, 422);
    }
    const profile = parseProfile(body, PROFILE_FIELDS);
    if (!profile.ok) return profileInvalid(context, profile.field, profile.message);
    // p8 G7 (p7-int B7): the contact e-mail can be registered in the same request. Same shape and check as
    // PATCH …/contact-email; absent, null or blank means none (the creation alone, as before).
    let contactEmail: string | null = null;
    const rawEmail = body.contactEmail;
    if (rawEmail !== undefined && rawEmail !== null && !(typeof rawEmail === 'string' && rawEmail.trim().length === 0)) {
      const email = normalizeRecipientEmail(rawEmail);
      if (!email.ok) {
        return reply(context, { error: 'メールアドレスの形式で入力してください（例: approvals@customer.example.jp）', code: 'PARTNER_CONTACT_EMAIL_INVALID', field: 'contactEmail' }, 422);
      }
      // Setting a contact address is its own permission (today both are the representative's).
      if (!canPerform(toActor(auth.user), 'partner_contact:manage', 'F1').allowed) return reply(context, ceoOnly, 403);
      contactEmail = email.email;
    }
    const now = new Date();
    const row = {
      id: uuidv7(now), name, role: CREATABLE_ROLE, externalCode, contactEmail,
      postalCode: profile.values.postalCode ?? null, address: profile.values.address ?? null, phone: profile.values.phone ?? null,
      isActive: true, createdAt: now, updatedAt: now
    };
    // p8 G7: both audit rows carry the same time, so their ids decide their order in every (occurred_at, id)
    // read; two uuidv7 of one millisecond are random in order, so they are drawn and sorted: creation first.
    const [createdAuditId, emailAuditId] = [uuidv7(now), uuidv7(now)].sort() as [string, string];
    try {
      await db.transaction(async (tx) => {
        // p8/login-ci Q5: full-width / half-width forms of one name are one name (0036, NFKC).
        const [sameName] = await tx.select({ id: accounts.id }).from(accounts)
          .where(and(samePartnerName(accounts.name, name), eq(accounts.role, CREATABLE_ROLE))).limit(1);
        if (sameName) throw Object.assign(new Error('duplicate'), { code: '23505', field: 'name' });
        await tx.insert(accounts).values(row);
        await recordAuditEvent(tx, {
          id: createdAuditId,
          projectId: null,
          actorUserId: auth.user.id,
          action: 'PARTNER_ACCOUNT_CREATED',
          entityType: 'account',
          entityId: row.id,
          afterState: { id: row.id, name, role: row.role, externalCode, postalCode: row.postalCode, address: row.address, phone: row.phone },
          occurredAt: now,
          requestMetadata: { operation: 'partner_account:manage' }
        });
        // p8 G7: the e-mail's own row, exactly as PATCH …/contact-email writes it (unset → the address), in the
        // same transaction: if either row cannot be written, neither the customer nor its address exists.
        if (contactEmail !== null) {
          await recordAuditEvent(tx, {
            id: emailAuditId,
            projectId: null,
            actorUserId: auth.user.id,
            action: 'PARTNER_CONTACT_EMAIL_UPDATED',
            entityType: 'account',
            entityId: row.id,
            beforeState: { id: row.id, role: row.role, contactEmail: null },
            afterState: { id: row.id, role: row.role, contactEmail },
            occurredAt: now,
            requestMetadata: { operation: 'partner_contact:manage' }
          });
        }
      });
    } catch (error) {
      if (postgresCode(error) === '23505') {
        const constraint = String((error as { cause?: { constraint?: string } }).cause?.constraint ?? (error as { constraint?: string }).constraint ?? '');
        const field = (error as { field?: string }).field ?? (/external_code/.test(constraint) ? 'externalCode' : 'name');
        return reply(context, {
          error: field === 'name' ? PARTNER_NAME_DUPLICATE_MESSAGE : 'この取引先コードはすでに使われています',
          code: 'PARTNER_ACCOUNT_DUPLICATE',
          field
        }, 409);
      }
      throw error;
    }
    return reply(context, {
      id: row.id, name, role: row.role, externalCode, contactEmail,
      postalCode: row.postalCode, address: row.address, phone: row.phone, isActive: true, projectCodes: []
    }, 201);
  });

  /**
   * p7/seven: the セブン化学 account, once. Fields, normalisation and 422s are the customer creation's
   * (name ≤ 200 code points, optional code ≤ 64, postal code 7 digits, address ≤ 300, phone; NUL and
   * control/format characters refused). One transaction-scoped advisory lock serialises every creation
   * attempt, so two or more requests sent at the same time give one row: the first commits, the rest
   * read it after the lock and answer 409. A stopped or later-renamed row still counts (there is one
   * セブン化学); only a soft-deleted row (no path in the app) does not.
   */
  app.post('/api/partner-accounts/seven', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    const nameInvalid = () => reply(context, { error: 'セブン化学の名前（200 文字まで）を入力してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'name' }, 422);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return nameInvalid();
    const name = typeof body.name === 'string' ? body.name.replace(/\s+/g, ' ').trim() : '';
    if (name.length === 0 || [...name].length > 200 || hasUnsafePostgresText(name) || /[\p{Cc}\p{Cf}]/u.test(name)) return nameInvalid();
    const rawCode = body.externalCode;
    const externalCode = rawCode === undefined || rawCode === null || rawCode === ''
      ? null
      : typeof rawCode === 'string' && rawCode.trim().length > 0 && rawCode.trim().length <= 64 && !hasUnsafePostgresText(rawCode) && !/[\p{Cc}\p{Cf}]/u.test(rawCode)
        ? rawCode.trim()
        : undefined;
    if (externalCode === undefined) {
      return reply(context, { error: '取引先コードは 64 文字までで入力してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'externalCode' }, 422);
    }
    const profile = parseProfile(body, PROFILE_FIELDS);
    if (!profile.ok) return profileInvalid(context, profile.field, profile.message);
    const outcome = await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${SEVEN_CREATE_LOCK}, 1)`);
      const [existing] = await tx.select({ id: accounts.id }).from(accounts)
        .where(and(eq(accounts.role, SEVEN_ROLE), isNull(accounts.deletedAt))).limit(1);
      if (existing) return { exists: true as const };
      if (externalCode !== null) {
        const [sameCode] = await tx.select({ id: accounts.id }).from(accounts).where(eq(accounts.externalCode, externalCode)).limit(1);
        if (sameCode) return { duplicateCode: true as const };
      }
      // Taken after the lock, so the audit time is the order the creation was applied in.
      const now = new Date();
      const row = {
        id: uuidv7(now), name, role: SEVEN_ROLE, externalCode, contactEmail: null as string | null,
        postalCode: profile.values.postalCode ?? null, address: profile.values.address ?? null, phone: profile.values.phone ?? null,
        isActive: true, createdAt: now, updatedAt: now
      };
      await tx.insert(accounts).values(row);
      await recordAuditEvent(tx, {
        projectId: null,
        actorUserId: auth.user.id,
        action: 'SEVEN_ACCOUNT_CREATED',
        entityType: 'account',
        entityId: row.id,
        afterState: { id: row.id, name, role: row.role, externalCode, postalCode: row.postalCode, address: row.address, phone: row.phone },
        occurredAt: now,
        requestMetadata: { operation: 'partner_account:manage' }
      });
      return { row };
    }).catch((error) => {
      // The unique constraints stay the last defence (external_code, (name, role)).
      if (postgresCode(error) === '23505') {
        const constraint = String((error as { cause?: { constraint?: string } }).cause?.constraint ?? (error as { constraint?: string }).constraint ?? '');
        if (/external_code/.test(constraint)) return { duplicateCode: true as const };
        // fix1 (L-4): (name, role) is unique over soft-deleted rows too. No live セブン化学 was found under
        // the lock, so this is a deleted row with the same name — say that, not "already registered".
        // p8/login-ci Q5: 0036's NFKC index answers the same way (a deleted row whose name differs only in width).
        if (PARTNER_NAME_UNIQUE_INDEXES.has(constraint)) return { duplicateDeletedName: true as const };
        return { exists: true as const };
      }
      throw error;
    });
    if ('exists' in outcome) {
      return reply(context, {
        error: 'セブン化学はすでに登録されています。2 つめは登録できません。一覧で確認してください',
        code: 'SEVEN_ACCOUNT_EXISTS'
      }, 409);
    }
    if ('duplicateCode' in outcome) {
      return reply(context, { error: 'この取引先コードはすでに使われています', code: 'PARTNER_ACCOUNT_DUPLICATE', field: 'externalCode' }, 409);
    }
    if ('duplicateDeletedName' in outcome) {
      return reply(context, {
        error: '同じ名前のセブン化学が過去に登録され、削除されています。別の名前で登録してください',
        code: 'PARTNER_ACCOUNT_DUPLICATE',
        field: 'name'
      }, 409);
    }
    const { row } = outcome;
    return reply(context, {
      id: row.id, name, role: row.role, externalCode, contactEmail: null,
      postalCode: row.postalCode, address: row.address, phone: row.phone, isActive: true, projectCodes: []
    }, 201);
  });

  app.patch('/api/partner-accounts/:accountId/profile', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const accountId = context.req.param('accountId');
    if (!isUuid(accountId)) {
      return reply(context, { error: '経路パラメータ（accountId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    const wanted = body && typeof body === 'object' && !Array.isArray(body) ? PROFILE_FIELDS.filter((field) => Object.hasOwn(body, field)) : [];
    if (!body || wanted.length === 0) {
      return reply(context, { error: '郵便番号（postalCode）・住所（address）・電話番号（phone）のどれかを指定してください。消すときは null です', code: 'PARTNER_PROFILE_INVALID' }, 422);
    }
    const profile = parseProfile(body, wanted);
    if (!profile.ok) return profileInvalid(context, profile.field, profile.message);
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select({
        id: accounts.id, name: accounts.name, role: sql<string>`${accounts.role}::text`, isActive: accounts.isActive,
        postalCode: accounts.postalCode, address: accounts.address, phone: accounts.phone, deletedAt: accounts.deletedAt
      }).from(accounts).where(eq(accounts.id, accountId)).limit(1).for('update');
      if (!locked || locked.deletedAt || !(PARTNER_ACCOUNT_ROLES as readonly string[]).includes(locked.role)) return null;
      // Taken after the row lock, so the audit order (occurred_at) is the order the changes were applied in.
      const now = new Date();
      const changedFields = wanted.filter((field) => (locked[field] ?? null) !== (profile.values[field] ?? null));
      const view = { id: locked.id, name: locked.name, role: locked.role, ...Object.fromEntries(PROFILE_FIELDS.map((field) => [field, changedFields.includes(field) ? profile.values[field] ?? null : locked[field]])) } as {
        id: string; name: string; role: string; postalCode: string | null; address: string | null; phone: string | null;
      };
      if (changedFields.length === 0) return { changed: false as const, account: view, changedFields };
      await tx.update(accounts).set({ ...Object.fromEntries(changedFields.map((field) => [field, profile.values[field] ?? null])), updatedAt: now })
        .where(eq(accounts.id, accountId));
      await recordAuditEvent(tx, {
        projectId: null,
        actorUserId: auth.user.id,
        action: 'PARTNER_PROFILE_UPDATED',
        entityType: 'account',
        entityId: accountId,
        beforeState: { id: accountId, role: locked.role, ...Object.fromEntries(changedFields.map((field) => [field, locked[field] ?? null])) },
        afterState: { id: accountId, role: locked.role, ...Object.fromEntries(changedFields.map((field) => [field, profile.values[field] ?? null])) },
        occurredAt: now,
        requestMetadata: { operation: 'partner_account:manage', fields: changedFields }
      });
      return { changed: true as const, account: view, changedFields };
    });
    if (!outcome) return reply(context, notFound, 404);
    return reply(context, {
      id: outcome.account.id, name: outcome.account.name, role: outcome.account.role,
      postalCode: outcome.account.postalCode, address: outcome.account.address, phone: outcome.account.phone,
      changed: outcome.changed, changedFields: outcome.changedFields
    }, 200);
  });

  app.patch('/api/partner-accounts/:accountId/identity', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const accountId = context.req.param('accountId');
    if (!isUuid(accountId)) {
      return reply(context, { error: '経路パラメータ（accountId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply(context, { error: '顧客の名前（name）と取引先コード（externalCode）を指定してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'name' }, 422);
    }
    const identity = parseIdentity(body);
    if (!identity.ok) {
      return reply(context, { error: identity.message, code: 'PARTNER_ACCOUNT_INVALID', field: identity.field }, 422);
    }
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select({
        id: accounts.id, name: accounts.name, role: sql<string>`${accounts.role}::text`, isActive: accounts.isActive,
        externalCode: accounts.externalCode, deletedAt: accounts.deletedAt
      }).from(accounts).where(eq(accounts.id, accountId)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.role !== CUSTOMER_ROLE) return null;
      // Taken after the row lock, like the profile route, so applied order = audit order.
      const now = new Date();
      const changedFields = (['name', 'externalCode'] as const)
        .filter((field) => locked[field] !== identity.identity[field]);
      if (changedFields.length === 0) return { changed: false as const, account: locked, changedFields };
      const [sameName] = await tx.select({ id: accounts.id }).from(accounts)
        .where(and(samePartnerName(accounts.name, identity.identity.name), eq(accounts.role, CUSTOMER_ROLE), ne(accounts.id, accountId))).limit(1);
      if (sameName) throw Object.assign(new Error('duplicate'), { code: '23505', field: 'name' });
      if (identity.identity.externalCode !== null) {
        const [sameCode] = await tx.select({ id: accounts.id }).from(accounts)
          .where(and(eq(accounts.externalCode, identity.identity.externalCode), ne(accounts.id, accountId))).limit(1);
        if (sameCode) throw Object.assign(new Error('duplicate'), { code: '23505', field: 'externalCode' });
      }
      await tx.update(accounts).set({ ...identity.identity, updatedAt: now }).where(eq(accounts.id, accountId));
      await recordAuditEvent(tx, {
        projectId: null,
        actorUserId: auth.user.id,
        action: 'PARTNER_IDENTITY_UPDATED',
        entityType: 'account',
        entityId: accountId,
        beforeState: { id: accountId, role: locked.role, name: locked.name, externalCode: locked.externalCode },
        afterState: { id: accountId, role: locked.role, ...identity.identity },
        occurredAt: now,
        requestMetadata: { operation: 'partner_account:manage', fields: changedFields }
      });
      return { changed: true as const, account: { ...locked, ...identity.identity }, changedFields };
    }).catch((error) => {
      if (postgresCode(error) === '23505') {
        const constraint = String((error as { cause?: { constraint?: string } }).cause?.constraint ?? (error as { constraint?: string }).constraint ?? '');
        const field = (error as { field?: string }).field ?? (/external_code/.test(constraint) ? 'externalCode' : 'name');
        return { duplicate: { field } as const };
      }
      throw error;
    });
    if (!outcome) return reply(context, notFound, 404);
    if ('duplicate' in outcome) {
      return reply(context, {
        error: outcome.duplicate.field === 'name' ? PARTNER_NAME_DUPLICATE_MESSAGE : 'この取引先コードはすでに使われています',
        code: 'PARTNER_ACCOUNT_DUPLICATE',
        field: outcome.duplicate.field
      }, 409);
    }
    return reply(context, {
      id: outcome.account.id, name: outcome.account.name, role: outcome.account.role,
      externalCode: outcome.account.externalCode, isActive: outcome.account.isActive, changed: outcome.changed, changedFields: outcome.changedFields
    }, 200);
  });

  app.patch('/api/partner-accounts/:accountId/activation', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const accountId = context.req.param('accountId');
    if (!isUuid(accountId)) {
      return reply(context, { error: '経路パラメータ（accountId）はUUIDである必要があります', code: 'INVALID_PATH_PARAMETER' }, 400);
    }
    const body = await context.req.json().catch(() => null) as Record<string, unknown> | null;
    if (!body || typeof body !== 'object' || Array.isArray(body) || !Object.hasOwn(body, 'isActive') || typeof body.isActive !== 'boolean') {
      return reply(context, { error: '使用停止・再開（isActive）には true か false を指定してください', code: 'PARTNER_ACCOUNT_INVALID', field: 'isActive' }, 422);
    }
    const wanted = body.isActive;
    const outcome = await db.transaction(async (tx) => {
      const [locked] = await tx.select({
        id: accounts.id, name: accounts.name, role: sql<string>`${accounts.role}::text`,
        isActive: accounts.isActive, deletedAt: accounts.deletedAt
      }).from(accounts).where(eq(accounts.id, accountId)).limit(1).for('update');
      if (!locked || locked.deletedAt || locked.role !== CUSTOMER_ROLE) return null;
      if (locked.isActive === wanted) return { changed: false as const, account: locked };
      if (!wanted) {
        // DRAFT and ACTIVE still belong to work; ARCHIVED is the project's explicit closed state.
        const [open] = await tx.select({ id: projects.id }).from(projects)
          .where(and(
            eq(projects.endCustomerAccountId, accountId),
            isNull(projects.deletedAt),
            sql`${projects.status}::text <> 'ARCHIVED'`
          )).limit(1);
        if (open) throw Object.assign(new Error('open projects'), { code: 'PARTNER_HAS_OPEN_PROJECTS' });
      }
      const now = new Date();
      await tx.update(accounts).set({ isActive: wanted, updatedAt: now }).where(eq(accounts.id, accountId));
      await recordAuditEvent(tx, {
        projectId: null,
        actorUserId: auth.user.id,
        action: 'PARTNER_ACTIVATION_UPDATED',
        entityType: 'account',
        entityId: accountId,
        beforeState: { id: accountId, role: locked.role, isActive: locked.isActive },
        afterState: { id: accountId, role: locked.role, isActive: wanted },
        occurredAt: now,
        requestMetadata: { operation: 'partner_account:manage' }
      });
      return { changed: true as const, account: { ...locked, isActive: wanted } };
    }).catch((error) => {
      if ((error as { code?: unknown }).code === 'PARTNER_HAS_OPEN_PROJECTS') {
        return { refusal: 'PARTNER_HAS_OPEN_PROJECTS' as const };
      }
      throw error;
    });
    if (!outcome) return reply(context, notFound, 404);
    if ('refusal' in outcome) {
      return reply(context, {
        error: '終わっていない案件があるため、この顧客を使用停止にできません。案件を終了してから行うか、顧客の名前・連絡先を直してください',
        code: 'PARTNER_HAS_OPEN_PROJECTS'
      }, 409);
    }
    return reply(context, {
      id: outcome.account.id, name: outcome.account.name, role: outcome.account.role,
      isActive: outcome.account.isActive, changed: outcome.changed
    }, 200);
  });

  app.get('/api/partner-accounts/history', async (context) => {
    const auth = await authorize(context, 'partner_account:manage');
    if (!auth.ok) return auth.response;
    const requested = Number(context.req.query('limit') ?? 30);
    const limit = Number.isInteger(requested) && requested >= 1 ? Math.min(requested, 100) : 30;
    const rows = await db.select({
      id: auditEvents.id,
      action: auditEvents.action,
      accountId: auditEvents.entityId,
      accountName: accounts.name,
      beforeState: auditEvents.beforeState,
      afterState: auditEvents.afterState,
      occurredAt: auditEvents.occurredAt,
      actorDisplayName: users.displayName
    }).from(auditEvents)
      .innerJoin(accounts, sql`${accounts.id}::text = ${auditEvents.entityId}`)
      .leftJoin(users, eq(users.id, auditEvents.actorUserId))
      .where(and(eq(auditEvents.entityType, 'account'), inArray(auditEvents.action, [...PARTNER_ACTIONS]), inArray(accounts.role, [...PARTNER_ACCOUNT_ROLES])))
      .orderBy(desc(auditEvents.occurredAt), desc(auditEvents.id))
      .limit(limit);
    return context.json({ events: rows }, 200, NO_STORE);
  });
}
