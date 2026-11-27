/**
 * P7 csv: the CSV downloads (発注台帳 for every role that can open the project,
 * 監査記録 for the representative) through the web. A plain same-origin link or
 * GET form goes to the relay (app/api/exports/[kind]/route.ts), which replays the
 * operator's session to the API's /api/projects/:id/exports/<kind>.csv and passes
 * the file through. The API decides the rows and columns; nothing here filters.
 * A refusal comes back to the order list as a Japanese notice (?export=reason).
 *
 * Plain <a> links only — never next/link, which prefetches and would make the
 * API write an export record nobody asked for.
 */
import { isRouteCode } from './project-route';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export const EXPORT_KINDS = ['film-supply-orders', 'audit-events'] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];

export function isExportKind(value: string): value is ExportKind {
  return (EXPORT_KINDS as readonly string[]).includes(value);
}

/** The filters each file accepts; the API validates their values again. */
const EXPORT_FILTERS: Readonly<Record<ExportKind, readonly string[]>> = {
  'film-supply-orders': ['status'],
  'audit-events': ['action', 'entityType', 'entityId', 'from', 'to']
};

/** `/api/exports/{kind}?projectId=…&code=…[&filters]` — what a button links to. */
export function exportHref(kind: ExportKind, projectId: string, projectCode: string): string {
  return `/api/exports/${kind}?projectId=${encodeURIComponent(projectId)}&code=${encodeURIComponent(projectCode)}`;
}

/** The API path for a relay request, or null when the project id / code is not well-formed. */
export function exportUpstreamPath(kind: ExportKind, params: URLSearchParams): string | null {
  const projectId = params.get('projectId') ?? '';
  const code = params.get('code') ?? '';
  if (!UUID.test(projectId) || !isRouteCode(code)) return null;
  const upstream = new URLSearchParams();
  for (const name of EXPORT_FILTERS[kind]) {
    const value = params.get(name);
    if (value !== null && value !== '') upstream.set(name, value);
  }
  const query = upstream.toString();
  return `/api/projects/${encodeURIComponent(projectId)}/exports/${kind}.csv${query === '' ? '' : `?${query}`}`;
}

export type ExportRefusal = 'login' | 'forbidden' | 'missing' | 'too_large' | 'busy_own' | 'busy' | 'invalid' | 'unavailable';

export const EXPORT_REFUSAL_MESSAGES: Readonly<Record<ExportRefusal, string>> = {
  login: 'ログインの有効期限が切れました。もう一度ログインしてから、書き出してください。',
  forbidden: 'この書き出しをする権限がありません（監査記録の書き出しは代表者だけです）。',
  missing: '案件が見つかりません。案件の一覧から開きなおしてください。',
  too_large: '書き出す行数が上限をこえています。状態・期間などで絞りこんでから、もう一度書き出してください。',
  busy_own: 'すでに書き出し中です。いまの書き出しが終わってから、もう一度書き出してください（1 人が同時に書き出せるのは 1 本までです）。',
  busy: '書き出しが混み合っています。しばらく待ってから、もう一度書き出してください。',
  invalid: '書き出しの条件が正しくありません。条件を見なおしてください。',
  unavailable: '書き出せませんでした。時間をおいてもう一度お試しください。'
};

export function exportRefusalForStatus(status: number, code: string | null): ExportRefusal {
  if (status === 401) return 'login';
  if (status === 403) return 'forbidden';
  if (status === 404) return 'missing';
  if (status === 422) return code === 'EXPORT_TOO_LARGE' ? 'too_large' : 'invalid';
  if (status === 429) return code === 'EXPORT_ALREADY_RUNNING' ? 'busy_own' : 'busy';
  if (status === 400) return 'invalid';
  return 'unavailable';
}

/** The notice for ?export=…, or null for anything this module did not write. */
export function exportRefusalMessage(value: unknown): string | null {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(EXPORT_REFUSAL_MESSAGES, value)
    ? EXPORT_REFUSAL_MESSAGES[value as ExportRefusal]
    : null;
}

/** Where a refused export sends the browser (relative, same origin); the order list when the code is usable. */
export function exportRefusalLocation(reason: ExportRefusal, projectCode: string | null): string {
  return projectCode !== null && isRouteCode(projectCode)
    ? `/p/${encodeURIComponent(projectCode)}/orders?export=${reason}`
    : `/?export=${reason}`;
}

/**
 * Is this GET one the operator made on this site? `Sec-Fetch-Site`: same-origin (a button here) and none
 * (typed address, bookmark) pass; cross-site is refused. same-site (a sibling site or another port of the
 * same host) and a missing header (an older browser) are decided by Origin, or Referer when there is no
 * Origin: its host must be this request's host. Neither header present means it cannot be shown, so refuse.
 */
export function isOwnSiteRequest(request: Request, url: URL): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite === 'same-origin' || fetchSite === 'none') return true;
  if (fetchSite === 'cross-site') return false;
  const claimed = request.headers.get('origin') ?? request.headers.get('referer');
  if (claimed === null) return false;
  let claimedHost: string;
  try {
    claimedHost = new URL(claimed).host;
  } catch {
    return false;
  }
  const ownHost = request.headers.get('host') ?? url.host;
  return claimedHost === ownHost;
}

/** One line of help under the export buttons: how long one export may take at most (the snapshot lifetime). */
export const EXPORT_TIME_LIMIT_HELP = '書き出しは 1 本あたり最長 15 分で打ち切られます（ふつうのファイルは数秒で終わります）。';
