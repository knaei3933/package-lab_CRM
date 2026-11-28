import { callApi } from './api';

/**
 * p7/search: 発注の検索. The page reads GET /api/order-search; this module is
 * the pure half (reading the address bar, the same input checks the API makes,
 * the next-page address) plus the one read. The API repeats every check and
 * decides visibility; nothing here widens what a role sees.
 */
export { SEARCH_PATH } from './navigation';
import { SEARCH_PATH } from './navigation';
export const SEARCH_PAGE_SIZE = 50;
export const SEARCH_MAX_QUERY_LENGTH = 100;
const MAX_CURSOR_LENGTH = 400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export interface SearchFilters {
  q: string;
  status: string;
  customerId: string;
  from: string;
  to: string;
}

export const EMPTY_FILTERS: SearchFilters = { q: '', status: '', customerId: '', from: '', to: '' };

export interface SearchRow {
  id: string;
  code: string;
  status: string;
  createdAt: string;
  projectId: string;
  projectCode: string;
  projectName: string;
  projectStatus: string;
  /** Representative only. */
  customerId?: string | undefined;
  customerName?: string | undefined;
}

export interface SearchPage {
  orders: SearchRow[];
  nextCursor: string | null;
}

export interface ParsedSearch {
  filters: SearchFilters;
  cursor: string | null;
  /** Operator-readable reasons the input was not sent; empty when it is valid. */
  errors: string[];
  /** True when any filter is set (a search was asked for). */
  active: boolean;
}

type Params = Record<string, string | string[] | undefined>;

function first(params: Params, key: string): string {
  const value = params[key];
  const text = Array.isArray(value) ? value[0] : value;
  return typeof text === 'string' ? text : '';
}

export function isRealDay(value: string): boolean {
  const match = DAY.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  return day <= [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1]!;
}

/** Reads the address bar. `role` decides whether a customer filter is allowed at all. */
export function parseSearchParams(params: Params, role: string | null | undefined, statuses: readonly string[]): ParsedSearch {
  const filters: SearchFilters = {
    // p7/polish D18: the same NFKC the API applies, so the length check and the address agree.
    q: first(params, 'q').normalize('NFKC').trim(),
    status: first(params, 'status'),
    customerId: first(params, 'customerId'),
    from: first(params, 'from'),
    to: first(params, 'to')
  };
  const cursor = first(params, 'cursor') || null;
  const errors: string[] = [];
  if (filters.q.length > SEARCH_MAX_QUERY_LENGTH) errors.push(`コードは${SEARCH_MAX_QUERY_LENGTH}文字までです。`);
  if (/[\u0000]/.test(filters.q)) errors.push('コードに使えない文字が含まれています。');
  if (filters.status && !statuses.includes(filters.status)) errors.push('状態の指定が正しくありません。');
  if (filters.customerId) {
    if (role !== 'admin') errors.push('顧客での絞りこみは代表者だけが使えます。');
    else if (!UUID.test(filters.customerId)) errors.push('顧客の指定が正しくありません。');
  }
  if (filters.from && !isRealDay(filters.from)) errors.push('期間の始まりは、0001-01-01〜9999-12-31 の実在する日付で入力してください。');
  if (filters.to && !isRealDay(filters.to)) errors.push('期間の終わりは、0001-01-01〜9999-12-31 の実在する日付で入力してください。');
  if (filters.from && filters.to && isRealDay(filters.from) && isRealDay(filters.to) && filters.from > filters.to) {
    errors.push('期間の始まりは、終わりより前の日付にしてください。');
  }
  if (cursor !== null && (cursor.length > MAX_CURSOR_LENGTH || !/^[A-Za-z0-9_-]+$/.test(cursor))) errors.push('続きの指定が正しくありません。検索をやりなおしてください。');
  const active = Object.values(filters).some((value) => value !== '');
  return { filters, cursor, errors, active };
}

function queryOf(filters: SearchFilters, cursor: string | null): URLSearchParams {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(filters)) if (value) search.set(key, value);
  if (cursor) search.set('cursor', cursor);
  return search;
}

/** The address of one page of the screen (filters + opaque cursor). */
export function searchHref(filters: SearchFilters, cursor?: string | null): string {
  const query = queryOf(filters, cursor ?? null).toString();
  return query ? `${SEARCH_PATH}?${query}` : SEARCH_PATH;
}

export function apiSearchQuery(filters: SearchFilters, cursor: string | null): string {
  const search = queryOf(filters, cursor);
  search.set('limit', String(SEARCH_PAGE_SIZE));
  return search.toString();
}

const text = (value: unknown): string | null => (typeof value === 'string' && value.length > 0 ? value : null);

/** One answered row, or null when the shape is not the contract's (malformed rows are dropped). */
export function searchRowOf(value: unknown): SearchRow | null {
  if (typeof value !== 'object' || value === null) return null;
  const row = value as Record<string, unknown>;
  const id = text(row.id);
  const code = text(row.code);
  const status = text(row.status);
  const createdAt = text(row.createdAt);
  const projectId = text(row.projectId);
  const projectCode = text(row.projectCode);
  if (!id || !code || !status || !createdAt || !projectId || !projectCode) return null;
  return {
    id, code, status, createdAt, projectId, projectCode,
    projectName: text(row.projectName) ?? '',
    projectStatus: text(row.projectStatus) ?? '',
    customerId: text(row.customerId) ?? undefined,
    customerName: text(row.customerName) ?? undefined
  };
}

export type SearchRead =
  | { kind: 'ok'; page: SearchPage }
  | { kind: 'error'; error: string; code: string | null };

export async function loadOrderSearch(filters: SearchFilters, cursor: string | null): Promise<SearchRead> {
  const result = await callApi<{ orders?: unknown; pagination?: { nextCursor?: unknown } }>(`/api/order-search?${apiSearchQuery(filters, cursor)}`);
  if (!result.ok || !result.data || !Array.isArray(result.data.orders)) {
    return { kind: 'error', error: result.error ?? '検索結果を読み取れませんでした。', code: result.code ?? null };
  }
  const next = result.data.pagination?.nextCursor;
  return {
    kind: 'ok',
    page: {
      orders: result.data.orders.map(searchRowOf).filter((row): row is SearchRow => row !== null),
      nextCursor: typeof next === 'string' && next.length > 0 ? next : null
    }
  };
}
