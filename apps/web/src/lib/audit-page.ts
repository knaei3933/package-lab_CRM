import { callApi } from './api';
import type { AuditEventView } from './project-data';

/**
 * p8/partners-paging G8: one page of a project's 監査の履歴 (GET /api/projects/:id/audit-history, newest
 * first). The API orders by (occurred_at, id) and answers `pagination.nextCursor` — the position after the
 * page's last row — so the next page neither repeats nor skips a row. The rows are role-shaped by the API
 * (this screen reads only who / when / what and the codes, never a before / after state or an amount).
 */
export const AUDIT_PAGE_SIZE = 50;
const CURSOR = /^[A-Za-z0-9_-]{1,400}$/;

export type AuditPageRead =
  | { kind: 'ok'; events: AuditEventView[]; nextCursor: string | null }
  | { kind: 'invalid-cursor' }
  | { kind: 'error'; error: string };

/** The URL's `cursor`, or null (absent, repeated or not the shape the API issues). */
export function auditCursorOf(value: string | string[] | undefined): string | null | 'invalid' {
  if (value === undefined || value === '') return null;
  return typeof value === 'string' && CURSOR.test(value) ? value : 'invalid';
}

export async function loadAuditPage(projectId: string, cursor: string | null): Promise<AuditPageRead> {
  const search = new URLSearchParams({ order: 'desc', limit: String(AUDIT_PAGE_SIZE) });
  if (cursor) search.set('cursor', cursor);
  try {
    const result = await callApi<{ events?: unknown; pagination?: { nextCursor?: unknown } }>(
      `/api/projects/${encodeURIComponent(projectId)}/audit-history?${search.toString()}`
    );
    if (!result.ok && result.code === 'INVALID_CURSOR') return { kind: 'invalid-cursor' };
    if (!result.ok || !result.data || !Array.isArray(result.data.events)) {
      return { kind: 'error', error: result.error ?? '監査の履歴を読み込めませんでした' };
    }
    const next = result.data.pagination?.nextCursor;
    return {
      kind: 'ok',
      events: result.data.events as AuditEventView[],
      nextCursor: typeof next === 'string' && CURSOR.test(next) ? next : null
    };
  } catch {
    return { kind: 'error', error: '監査の履歴を読み込めませんでした' };
  }
}
