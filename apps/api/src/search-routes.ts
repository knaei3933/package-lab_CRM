import type { Hono } from 'hono';
import { createHash } from 'node:crypto';
import { and, desc, eq, ilike, inArray, or, sql } from 'drizzle-orm';
import type { SQL } from 'drizzle-orm';
import { accounts, filmSupplyOrders, projects } from '@kanei/db/schema';
import {
  FILM_ORDER_CANCELLATION_STATE,
  FILM_SUPPLY_ORDER_EXCEPTION_STATES,
  FILM_SUPPLY_ORDER_STATES
} from '@kanei/core';
import { getSessionUser, type AppDatabase } from './auth.js';
import { ERROR_MESSAGES_JA } from './error-codes.js';
import { hasUnsafePostgresText } from './input-validation.js';

/**
 * p7/search (GAPS P04 + R06): a read-only search across every project's film
 * orders, read from the order table (never from the audit ledger).
 *
 * Visibility is the project list's: the representative sees every live project;
 * every other role sees only the projects it is a member of. Customer facts
 * (the end customer's id and name) are the representative's alone, and so is
 * filtering by customer: a non-admin who could filter by customer id could
 * learn which customer a project has from whether rows come back, so the
 * parameter is refused before any other input is read.
 *
 * Order: newest first, keyset on (created_at, id). The cursor is untrusted
 * input: it must be exactly the shape this route issues and it is bound to the
 * filters it was issued for. Visibility is always recomputed from the session,
 * so a forged cursor can move the page position but never widen the scope.
 * No audit row is written: the route changes nothing.
 */
export interface SearchRouteDeps {
  db: AppDatabase;
}

export const ORDER_SEARCH_DEFAULT_LIMIT = 50;
export const ORDER_SEARCH_MAX_LIMIT = 100;
export const ORDER_SEARCH_MAX_QUERY_LENGTH = 100;
const MAX_CURSOR_LENGTH = 400;

const KNOWN_PARAMETERS = new Set(['q', 'status', 'customerId', 'from', 'to', 'limit', 'cursor']);
const SEARCH_STATUSES: ReadonlySet<string> = new Set<string>([
  ...FILM_SUPPLY_ORDER_STATES,
  ...FILM_SUPPLY_ORDER_EXCEPTION_STATES,
  FILM_ORDER_CANCELLATION_STATE
]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:[+-]\d{2}(?::?\d{2})?)$/;
const CURSOR_ENCODING = /^[A-Za-z0-9_-]+$/;

/** A real calendar day, years 0001-9999: the four-digit pattern already excludes year 10000+, which the driver cannot write back. */
export function parseSearchDay(value: string): string | null {
  const match = DAY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return null;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
  return day <= daysInMonth ? value : null;
}

/** `%`, `_` and the escape character itself are text in a search box, never wildcards. */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (character) => `\\${character}`);
}

interface SearchFilters {
  q: string | null;
  status: string | null;
  customerId: string | null;
  from: string | null;
  to: string | null;
}

function filterFingerprint(filters: SearchFilters): string {
  return createHash('sha256')
    .update(JSON.stringify([filters.q, filters.status, filters.customerId, filters.from, filters.to]))
    .digest('hex')
    .slice(0, 24);
}

interface SearchCursor {
  createdAt: string;
  id: string;
}

function encodeSearchCursor(fingerprint: string, createdAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, f: fingerprint, t: createdAt, i: id }), 'utf8').toString('base64url');
}

/** Strict decode: exact keys, exact types, this query's fingerprint, text PostgreSQL accepts. */
function decodeSearchCursor(value: string, fingerprint: string): SearchCursor | null {
  if (value.length === 0 || value.length > MAX_CURSOR_LENGTH || !CURSOR_ENCODING.test(value)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
    const record = decoded as Record<string, unknown>;
    const keys = Object.keys(record).sort().join(',');
    if (keys !== 'f,i,t,v' || record.v !== 1) return null;
    if (record.f !== fingerprint) return null;
    if (typeof record.i !== 'string' || !UUID_PATTERN.test(record.i)) return null;
    if (typeof record.t !== 'string' || !CURSOR_TIMESTAMP.test(record.t)) return null;
    if (!isPlausibleTimestamp(record.t)) return null;
    return { createdAt: record.t, id: record.i.toLowerCase() };
  } catch {
    return null;
  }
}

/** Calendar and clock ranges of `YYYY-MM-DD hh:mm:ss[.ffffff]±hh[:mm]`, years 0001-9999. */
function isPlausibleTimestamp(value: string): boolean {
  const day = parseSearchDay(value.slice(0, 10));
  if (!day) return false;
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (hour > 23 || minute > 59 || second > 59) return false;
  const zone = /([+-])(\d{2})(?::?(\d{2}))?$/.exec(value);
  if (!zone) return false;
  const zoneHour = Number(zone[2]);
  const zoneMinute = Number(zone[3] ?? '0');
  return zoneMinute <= 59 && zoneHour <= 15;
}

function refusal(status: 400 | 401 | 403 | 422, code: string) {
  return { body: { error: ERROR_MESSAGES_JA[code] ?? code, code }, status };
}

export function registerSearchRoutes(app: Hono<any>, deps: SearchRouteDeps): void {
  const { db } = deps;

  app.get('/api/order-search', async (context) => {
    const user = await getSessionUser(context.req.raw, db);
    if (!user) return context.json(refusal(401, 'AUTH_REQUIRED').body, 401);
    if (user.role !== 'admin' && user.role !== 'staff' && user.role !== 'viewer' && user.role !== 'auditor') {
      return context.json(refusal(403, 'FORBIDDEN').body, 403);
    }
    const isAdmin = user.role === 'admin';
    const url = new URL(context.req.url);
    // Refused by presence, before any value is read: the answer cannot depend on the value.
    if (!isAdmin && url.searchParams.has('customerId')) {
      return context.json(refusal(403, 'FORBIDDEN').body, 403);
    }

    const invalid = () => context.json(refusal(422, 'VALIDATION_FAILED').body, 422);
    for (const key of new Set(url.searchParams.keys())) {
      if (!KNOWN_PARAMETERS.has(key)) return invalid();
      if (url.searchParams.getAll(key).length > 1) return invalid();
    }
    const raw = (key: string): string | null => url.searchParams.get(key);
    const values = [raw('q'), raw('status'), raw('customerId'), raw('from'), raw('to'), raw('limit'), raw('cursor')];
    if (values.some((value) => value !== null && hasUnsafePostgresText(value))) return invalid();

    // p7/polish D18: one Unicode form (NFKC) for the query and the codes, so a full-width
    // or decomposed spelling finds the same rows. The limit counts the text that is
    // searched; the web normalizes the same way before it sends.
    const rawQ = raw('q');
    const q = rawQ === null ? null : rawQ.normalize('NFKC');
    if (q !== null && (q.length === 0 || q.length > ORDER_SEARCH_MAX_QUERY_LENGTH)) return invalid();
    const status = raw('status');
    if (status !== null && !SEARCH_STATUSES.has(status)) return invalid();
    const customerId = raw('customerId');
    if (customerId !== null && !UUID_PATTERN.test(customerId)) return invalid();
    const fromRaw = raw('from');
    const toRaw = raw('to');
    const from = fromRaw === null ? null : parseSearchDay(fromRaw);
    const to = toRaw === null ? null : parseSearchDay(toRaw);
    if ((fromRaw !== null && from === null) || (toRaw !== null && to === null)) return invalid();
    if (from !== null && to !== null && from > to) return invalid();

    let limit = ORDER_SEARCH_DEFAULT_LIMIT;
    const rawLimit = raw('limit');
    if (rawLimit !== null) {
      // Decimal integer text only: Number() also accepts exponents, hex and padded spellings.
      if (!/^[1-9][0-9]{0,8}$/.test(rawLimit)) return invalid();
      limit = Number(rawLimit);
      if (limit > ORDER_SEARCH_MAX_LIMIT) return invalid();
    }

    const filters: SearchFilters = {
      q,
      status,
      customerId: customerId === null ? null : customerId.toLowerCase(),
      from,
      to
    };
    const fingerprint = filterFingerprint(filters);
    let cursor: SearchCursor | null = null;
    const rawCursor = raw('cursor');
    if (rawCursor !== null) {
      cursor = decodeSearchCursor(rawCursor, fingerprint);
      if (!cursor) return context.json(refusal(400, 'INVALID_CURSOR').body, 400);
    }

    context.header('Cache-Control', 'private, no-store');
    const emptyPage = () => context.json({ orders: [], count: 0, pagination: { hasMore: false, nextCursor: null } });
    // Members only (project_assignments, read with the session): an empty list answers an empty page.
    if (!isAdmin && user.assignedProjectIds.length === 0) return emptyPage();

    const conditions: SQL[] = [sql`${filmSupplyOrders.deletedAt} is null`, sql`${projects.deletedAt} is null`];
    if (!isAdmin) conditions.push(inArray(filmSupplyOrders.projectId, user.assignedProjectIds));
    if (q !== null) {
      const pattern = `%${escapeLikePattern(q)}%`;
      // Escaped after normalizing: a full-width ％ ＿ ＼ becomes the ASCII character and stays a character.
      conditions.push(or(
        ilike(sql`normalize(${projects.code}, NFKC)`, pattern),
        ilike(sql`normalize(${filmSupplyOrders.code}, NFKC)`, pattern)
      )!);
    }
    if (filters.status !== null) conditions.push(sql`${filmSupplyOrders.status}::text = ${filters.status}`);
    if (filters.customerId !== null) conditions.push(eq(projects.endCustomerAccountId, filters.customerId));
    // Calendar days are Japan days: [from 00:00 JST, the day after `to` 00:00 JST).
    if (from !== null) conditions.push(sql`${filmSupplyOrders.createdAt} >= (${from}::date)::timestamp at time zone 'Asia/Tokyo'`);
    if (to !== null) conditions.push(sql`${filmSupplyOrders.createdAt} < ((${to}::date)::timestamp + interval '1 day') at time zone 'Asia/Tokyo'`);
    if (cursor) {
      conditions.push(or(
        sql`${filmSupplyOrders.createdAt} < ${cursor.createdAt}::timestamptz`,
        and(
          sql`${filmSupplyOrders.createdAt} = ${cursor.createdAt}::timestamptz`,
          sql`${filmSupplyOrders.id} < ${cursor.id}::uuid`
        )
      )!);
    }

    const base = {
      id: filmSupplyOrders.id,
      code: filmSupplyOrders.code,
      status: filmSupplyOrders.status,
      createdAt: filmSupplyOrders.createdAt,
      cursorCreatedAt: sql<string>`${filmSupplyOrders.createdAt}::text`,
      projectId: projects.id,
      projectCode: projects.code,
      projectName: projects.name,
      projectStatus: projects.status
    };
    const query = isAdmin
      ? db.select({ ...base, customerId: accounts.id, customerName: accounts.name })
          .from(filmSupplyOrders)
          .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId))
          .innerJoin(accounts, eq(accounts.id, projects.endCustomerAccountId))
      : db.select(base)
          .from(filmSupplyOrders)
          .innerJoin(projects, eq(projects.id, filmSupplyOrders.projectId));
    const rows = await query
      .where(and(...conditions))
      .orderBy(desc(filmSupplyOrders.createdAt), desc(filmSupplyOrders.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const last = pageRows.at(-1);
    const orders = pageRows.map((row) => {
      const { cursorCreatedAt: _cursorCreatedAt, ...order } = row as typeof row & { customerId?: string; customerName?: string };
      return {
        ...order,
        status: String(order.status),
        projectStatus: String(order.projectStatus),
        createdAt: order.createdAt.toISOString()
      };
    });
    return context.json({
      orders,
      count: orders.length,
      pagination: {
        hasMore,
        nextCursor: hasMore && last ? encodeSearchCursor(fingerprint, last.cursorCreatedAt, last.id) : null
      }
    });
  });
}
