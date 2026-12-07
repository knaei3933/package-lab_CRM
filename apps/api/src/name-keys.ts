import { sql, type SQL } from 'drizzle-orm';
import type { AnyPgColumn } from 'drizzle-orm/pg-core';

/**
 * p8/login-ci: the comparisons behind 0036's unique indexes. Both sides are
 * folded in SQL, by the same functions the indexes use, so the API check and
 * the database's final defense never disagree.
 *
 * - Q4: a login name is one name whatever its letter case
 *   (users_username_lower_unique on lower(username)).
 * - Q5: a partner name is one name whatever its full-width / half-width form
 *   (accounts_role_name_nfkc_unique on (role, normalize(name, NFKC))).
 */
export function sameLoginName(column: AnyPgColumn, value: string): SQL {
  return sql`lower(${column}) = lower(${value})`;
}

export function samePartnerName(column: AnyPgColumn, value: string): SQL {
  return sql`normalize(${column}, NFKC) = normalize(${value}::text, NFKC)`;
}

/** The constraint a 23505 names, read through drizzle's wrapping (the driver error is the cause). */
export function uniqueViolationConstraint(error: unknown): string | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current !== null && typeof current === 'object'; depth += 1) {
    const candidate = current as { code?: unknown; constraint?: unknown; cause?: unknown };
    if (candidate.code === '23505' && typeof candidate.constraint === 'string') return candidate.constraint;
    current = candidate.cause;
  }
  return null;
}

/** The unique constraints on the two names (0036's indexes and the older exact-text ones beside them). */
export const LOGIN_NAME_UNIQUE_INDEXES = new Set(['users_username_lower_unique', 'users_username_unique']);
export const PARTNER_NAME_UNIQUE_INDEXES = new Set(['accounts_role_name_nfkc_unique', 'accounts_active_role_name_unique']);
