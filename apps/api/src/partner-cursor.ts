import { createHash } from 'node:crypto';
import { sql, type SQL } from 'drizzle-orm';
import { accounts } from '@kanei/db/schema';
import { CURSOR_ENCODING, CURSOR_TIMESTAMP, isPlausibleTimestamp } from './audit-cursor.js';
import { hasUnsafePostgresText } from './input-validation.js';

/**
 * p8/partners-paging fix 1 (review L-2): the page position of GET /api/partner-accounts, a keyset instead of
 * OFFSET, so a page boundary stays put while the representative creates, stops or deletes customers in
 * another tab (in the name and code orders; see the guarantee below for the updated order). Same shape and checks as the audit-history cursor (audit-cursor.ts): strict untrusted input,
 * bound to the read's search, order and stopped-row choice by a fingerprint; any other cursor is 400.
 *
 * Each order is a total order ending in the id, and the boundary is the whole key of the edge row:
 * - name:    (role, name, id) ascending — role in the enum order (customers, then セブン化学);
 * - code:    (external_code ascending, NULLs last, id ascending) — a missing code sorts after every code;
 * - updated: (updated_at, id) descending — the time travels as PostgreSQL's own text (µs), never a JS Date.
 * The key holds only these columns: never the postal code, address or telephone (they are not sort keys).
 *
 * `d` is the direction: `a` = the rows after the key (次へ), `b` = the rows before it (前へ).
 *
 * The guarantee, exactly (fix 2, re-review Low K-1; fix 3, Low K-2):
 * - name and code orders: between two reads, rows that are created, stopped or deleted neither repeat a row nor
 *   hide one at the boundary. A row whose name (name order) or code (code order) changes is outside it.
 * - updated order: every write to a row moves its updated_at, which IS this order's key — stopping a customer,
 *   restarting it, a profile / name / code / e-mail change, all of them. So in the updated order only a created
 *   row (it sorts newest, before page 1) and a deleted row keep the guarantee; a row that is stopped or changed
 *   in any other way while the list is read is a sort-key change and outside it.
 * Outside the guarantee the cursor still holds the key the row had when the page was read, so the row is placed
 * again by its new key: it can appear a second time on a later page, or be passed over when its new key sorts
 * before the boundary (a stopped boundary row in the updated order moves to the newest end and is not seen again
 * in that walk). Pinned by the 「outside the guarantee」 tests in tests/p8-partners-paging.test.ts.
 * A snapshot token that would cover this is not built (re-review option B, a later decision).
 */
export const PARTNER_CURSOR_MAX_LENGTH = 2000;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ROLES = ['end_customer', 'seven'] as const;

export type PartnerSort = 'name' | 'code' | 'updated';
export type PartnerCursorDirection = 'a' | 'b';
export type PartnerKey =
  | { sort: 'name'; role: (typeof KEY_ROLES)[number]; name: string }
  | { sort: 'code'; code: string | null }
  | { sort: 'updated'; updatedAt: string };
export interface PartnerCursor { key: PartnerKey; id: string; direction: PartnerCursorDirection }

/** The columns a page row carries for its key (read with the row; updated_at as text). */
export interface PartnerKeyRow { id: string; role: string; name: string; externalCode: string | null; updatedAtText: string }

export function partnerCursorFingerprint(scope: { q: string | null; sort: PartnerSort; includeInactive: boolean }): string {
  return createHash('sha256').update(JSON.stringify(['partner-accounts', scope.q, scope.sort, scope.includeInactive])).digest('hex').slice(0, 24);
}

function keyValues(key: PartnerKey): unknown[] {
  return key.sort === 'name' ? [key.role, key.name] : key.sort === 'code' ? [key.code] : [key.updatedAt];
}

export function keyOfRow(sort: PartnerSort, row: PartnerKeyRow): PartnerKey {
  if (sort === 'code') return { sort, code: row.externalCode };
  if (sort === 'updated') return { sort, updatedAt: row.updatedAtText };
  return { sort, role: row.role as (typeof KEY_ROLES)[number], name: row.name };
}

export function encodePartnerCursor(fingerprint: string, key: PartnerKey, id: string, direction: PartnerCursorDirection): string {
  return Buffer.from(JSON.stringify({ v: 1, f: fingerprint, s: key.sort, k: keyValues(key), i: id, d: direction }), 'utf8').toString('base64url');
}

const safeText = (value: unknown, max: number): value is string => typeof value === 'string' && value.length > 0
  && [...value].length <= max && !hasUnsafePostgresText(value) && !/[\p{Cc}\p{Cf}]/u.test(value);

/** Strict decode: exact keys and types, this read's fingerprint and order, values PostgreSQL accepts. */
export function decodePartnerCursor(value: string, fingerprint: string, sort: PartnerSort): PartnerCursor | null {
  if (value.length === 0 || value.length > PARTNER_CURSOR_MAX_LENGTH || !CURSOR_ENCODING.test(value)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
    const record = decoded as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'd,f,i,k,s,v' || record.v !== 1) return null;
    if (record.f !== fingerprint || record.s !== sort) return null;
    if (record.d !== 'a' && record.d !== 'b') return null;
    if (typeof record.i !== 'string' || !UUID_PATTERN.test(record.i)) return null;
    const k = record.k;
    if (!Array.isArray(k)) return null;
    let key: PartnerKey;
    if (sort === 'name') {
      if (k.length !== 2 || !(KEY_ROLES as readonly unknown[]).includes(k[0]) || !safeText(k[1], 200)) return null;
      key = { sort, role: k[0] as (typeof KEY_ROLES)[number], name: k[1] };
    } else if (sort === 'code') {
      if (k.length !== 1 || !(k[0] === null || safeText(k[0], 64))) return null;
      key = { sort, code: k[0] as string | null };
    } else {
      if (k.length !== 1 || typeof k[0] !== 'string' || !CURSOR_TIMESTAMP.test(k[0]) || !isPlausibleTimestamp(k[0])) return null;
      key = { sort, updatedAt: k[0] };
    }
    return { key, id: record.i.toLowerCase(), direction: record.d };
  } catch {
    return null;
  }
}

/** The rows strictly after (`a`) or before (`b`) the key in the order of its sort. */
export function partnerKeysetFilter(key: PartnerKey, id: string, direction: PartnerCursorDirection): SQL {
  const after = direction === 'a';
  if (key.sort === 'name') {
    return after
      ? sql`(${accounts.role}, ${accounts.name}, ${accounts.id}) > (${key.role}::account_role, ${key.name}::text, ${id}::uuid)`
      : sql`(${accounts.role}, ${accounts.name}, ${accounts.id}) < (${key.role}::account_role, ${key.name}::text, ${id}::uuid)`;
  }
  if (key.sort === 'updated') {
    // Descending: "after" is the older rows.
    return after
      ? sql`(${accounts.updatedAt}, ${accounts.id}) < (${key.updatedAt}::timestamptz, ${id}::uuid)`
      : sql`(${accounts.updatedAt}, ${accounts.id}) > (${key.updatedAt}::timestamptz, ${id}::uuid)`;
  }
  // code ascending, NULLs last, then id.
  if (key.code === null) {
    return after
      ? sql`(${accounts.externalCode} is null and ${accounts.id} > ${id}::uuid)`
      : sql`(${accounts.externalCode} is not null or ${accounts.id} < ${id}::uuid)`;
  }
  return after
    ? sql`(${accounts.externalCode} > ${key.code}::text or (${accounts.externalCode} = ${key.code}::text and ${accounts.id} > ${id}::uuid) or ${accounts.externalCode} is null)`
    : sql`(${accounts.externalCode} < ${key.code}::text or (${accounts.externalCode} = ${key.code}::text and ${accounts.id} < ${id}::uuid))`;
}

/** ORDER BY of a sort, forward (the list's own order) or reversed (to read the rows before a key). */
export function partnerOrder(sort: PartnerSort, reversed: boolean): SQL[] {
  if (sort === 'code') {
    return reversed
      ? [sql`${accounts.externalCode} desc nulls first`, sql`${accounts.id} desc`]
      : [sql`${accounts.externalCode} asc nulls last`, sql`${accounts.id} asc`];
  }
  if (sort === 'updated') {
    return reversed ? [sql`${accounts.updatedAt} asc`, sql`${accounts.id} asc`] : [sql`${accounts.updatedAt} desc`, sql`${accounts.id} desc`];
  }
  return reversed
    ? [sql`${accounts.role} desc`, sql`${accounts.name} desc`, sql`${accounts.id} desc`]
    : [sql`${accounts.role} asc`, sql`${accounts.name} asc`, sql`${accounts.id} asc`];
}
