import { createHash } from 'node:crypto';
import { parseSearchDay } from './search-routes.js';

/**
 * p8/partners-paging G8 (REMAINING §1 #4): the page position of GET /api/projects/:id/audit-history.
 *
 * The history is ordered by (occurred_at, id) — oldest first, or newest first with `order=desc` — and a
 * page ends with `nextCursor`, the (occurred_at, id) of its last row. The next page is the rows strictly
 * after that pair in the same order, so a page boundary can neither repeat nor skip a row, also when
 * several rows share one occurred_at (the id breaks the tie) and when new rows are written in between
 * (they land after the last page of an oldest-first read, or before the first page of a newest-first one).
 *
 * The time is carried as PostgreSQL's own text of the column (microseconds), never through a JS Date
 * (milliseconds), so two rows 1 µs apart are still told apart. The cursor is untrusted input: exactly the
 * shape issued here, bound to the filters and the order it was issued for (a cursor of another project or
 * another filter is refused), and the visibility of the rows is recomputed from the session on every read,
 * so a forged cursor can move the position but never widen what the caller reads.
 */
export const AUDIT_CURSOR_MAX_LENGTH = 400;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const CURSOR_TIMESTAMP = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:[+-]\d{2}(?::?\d{2})?)$/;
export const CURSOR_ENCODING = /^[A-Za-z0-9_-]+$/;

export interface AuditCursor {
  occurredAt: string;
  id: string;
}

export interface AuditCursorScope {
  projectId: string;
  entityType: string | null;
  entityId: string | null;
  actions: readonly string[];
  excludedActions: readonly string[];
  newestFirst: boolean;
}

export function auditCursorFingerprint(scope: AuditCursorScope): string {
  return createHash('sha256')
    .update(JSON.stringify([scope.projectId, scope.entityType, scope.entityId, [...scope.actions], [...scope.excludedActions], scope.newestFirst]))
    .digest('hex')
    .slice(0, 24);
}

export function encodeAuditCursor(fingerprint: string, occurredAt: string, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, f: fingerprint, t: occurredAt, i: id }), 'utf8').toString('base64url');
}

/** Strict decode: exact keys, exact types, this read's fingerprint, a time text PostgreSQL accepts. */
export function decodeAuditCursor(value: string, fingerprint: string): AuditCursor | null {
  if (value.length === 0 || value.length > AUDIT_CURSOR_MAX_LENGTH || !CURSOR_ENCODING.test(value)) return null;
  try {
    const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as unknown;
    if (typeof decoded !== 'object' || decoded === null || Array.isArray(decoded)) return null;
    const record = decoded as Record<string, unknown>;
    if (Object.keys(record).sort().join(',') !== 'f,i,t,v' || record.v !== 1) return null;
    if (record.f !== fingerprint) return null;
    if (typeof record.i !== 'string' || !UUID_PATTERN.test(record.i)) return null;
    if (typeof record.t !== 'string' || !CURSOR_TIMESTAMP.test(record.t) || !isPlausibleTimestamp(record.t)) return null;
    return { occurredAt: record.t, id: record.i.toLowerCase() };
  } catch {
    return null;
  }
}

/** Calendar and clock ranges of `YYYY-MM-DD hh:mm:ss[.ffffff]±hh[:mm]`, years 0001-9999. */
export function isPlausibleTimestamp(value: string): boolean {
  if (!parseSearchDay(value.slice(0, 10))) return false;
  const hour = Number(value.slice(11, 13));
  const minute = Number(value.slice(14, 16));
  const second = Number(value.slice(17, 19));
  if (hour > 23 || minute > 59 || second > 59) return false;
  const zone = /([+-])(\d{2})(?::?(\d{2}))?$/.exec(value);
  if (!zone) return false;
  return Number(zone[3] ?? '0') <= 59 && Number(zone[2]) <= 15;
}
