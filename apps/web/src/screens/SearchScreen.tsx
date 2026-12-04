import Link from 'next/link';
import './search.css';
import { callApi, loadSessionUser } from '../lib/api';
import { orderScreenRefused } from '../lib/order-lookup';
import { partnerAccountOf } from '../lib/partner-contacts';
import type { PartnerAccountView } from '../lib/partner-contacts';
import { loadLabelEntries } from '../lib/search-labels';
import { loadOrderSearch, parseSearchParams, searchHref, SEARCH_MAX_QUERY_LENGTH, SEARCH_PATH } from '../lib/order-search';
import type { SearchRead } from '../lib/order-search';
import { orderPath, projectPath } from '../lib/project-route';
import { formatTimestamp } from '../lib/vocabulary';
import { StatusBadge } from '../components/StatusBadge';
import { DataTable } from '../components/DataTable';
import { KoGloss } from '../components/RenderedContext';

/**
 * p7/search: 全案件の発注の検索. Any signed-in role may open it; the API shows
 * each role only the projects it may open and only the representative the
 * customer. This screen adds nothing the API did not answer.
 */
async function loadCustomers(): Promise<PartnerAccountView[]> {
  const result = await callApi<{ accounts?: unknown[] }>('/api/partner-accounts');
  if (!result.ok || !Array.isArray(result.data?.accounts)) return [];
  return result.data.accounts
    .map(partnerAccountOf)
    .filter((account): account is PartnerAccountView => account !== null && account.role === 'end_customer');
}

export async function SearchScreen({ params }: { params: Record<string, string | string[] | undefined> }) {
  const user = await loadSessionUser();
  if (!user) return null;
  const role = user.role;
  const labelEntries = await loadLabelEntries();
  const parsed = parseSearchParams(params, role, labelEntries.map((entry) => entry.key));
  const labelOf = (key: string) => labelEntries.find((entry) => entry.key === key)?.label ?? key;
  const isAdmin = role === 'admin';
  const customers = isAdmin ? await loadCustomers() : [];
  const customerName = (id: string) => customers.find((customer) => customer.id === id)?.name;

  // Searching with no condition lists everything the role may see, newest first: that is a search too.
  const read: SearchRead | null = parsed.errors.length > 0 ? null : await loadOrderSearch(parsed.filters, parsed.cursor);
  const linked = !orderScreenRefused(role);
  const f = parsed.filters;

  return (
    <section className="p7-search" aria-labelledby="search-title">
      <h1 id="search-title" className="p7-search-title">
        発注の検索 <KoGloss ko="발주 검색" className="p7-search-ko" />
      </h1>
      <p className="p7-search-lead">
        {isAdmin ? 'すべての案件' : 'あなたが担当している案件'}のフィルム発注を、新しい順に探します。条件をなにも入れずに探すと、全件を新しい順に出します。
      </p>

      <form className="p7-search-form" method="get" action={SEARCH_PATH} role="search" aria-label="発注の検索条件">
        <label className="p7-search-field">
          <span>案件コード・発注コード（一部でも可）</span>
          <input type="search" name="q" defaultValue={f.q} maxLength={SEARCH_MAX_QUERY_LENGTH} autoComplete="off" spellCheck={false} />
        </label>
        <label className="p7-search-field">
          <span>状態</span>
          <select name="status" defaultValue={f.status}>
            <option value="">すべて</option>
            {labelEntries.map((entry) => <option key={entry.key} value={entry.key}>{entry.label}</option>)}
          </select>
        </label>
        {isAdmin ? (
          <label className="p7-search-field">
            <span>顧客</span>
            <select name="customerId" defaultValue={f.customerId}>
              <option value="">すべて</option>
              {customers.map((customer) => <option key={customer.id} value={customer.id}>{customer.name}</option>)}
            </select>
          </label>
        ) : null}
        <label className="p7-search-field">
          <span>作成日（から）</span>
          <input type="date" name="from" defaultValue={f.from} min="0001-01-01" max="9999-12-31" />
        </label>
        <label className="p7-search-field">
          <span>作成日（まで）</span>
          <input type="date" name="to" defaultValue={f.to} min="0001-01-01" max="9999-12-31" />
        </label>
        <div className="p7-search-actions">
          <button type="submit" className="p7-search-submit">検索する</button>
          {parsed.active ? <Link href={SEARCH_PATH} className="p7-search-clear">条件をクリア</Link> : null}
        </div>
      </form>
      <p className="p7-search-note">作成日は日本時間の日付です。</p>

      {parsed.errors.length > 0 ? (
        <div className="p7-search-error" role="alert">
          <p>検索条件を確認してください。</p>
          <ul>{parsed.errors.map((message) => <li key={message}>{message}</li>)}</ul>
        </div>
      ) : null}

      {read?.kind === 'error' ? (
        read.code === 'INVALID_CURSOR' ? (
          // Waiting never repairs a refused cursor: the only way on is a new search.
          <p className="p7-search-error" role="alert">続きの指定が正しくありません。<Link href={searchHref(f)}>最初のページから検索をやりなおしてください。</Link></p>
        ) : (
          <p className="p7-search-error" role="alert">検索結果を読み取れませんでした。{read.error} 少し待ってから、もう一度検索してください。</p>
        )
      ) : null}

      {read?.kind === 'ok' ? (
        <div className="p7-search-result" aria-live="polite">
          {read.page.orders.length === 0 ? (
            <p className="p7-search-empty">
              {parsed.cursor
                ? 'これより先の発注はありません。'
                : parsed.active
                  ? '条件に合う発注はありません。条件を変えるか、クリアしてもう一度探してください。'
                  : isAdmin ? '発注はまだありません。' : '担当している案件に、発注はまだありません。'}
            </p>
          ) : (
            <>
              <p className="p7-search-count">{read.page.orders.length}件を表示{read.page.nextCursor ? '（続きがあります）' : ''}</p>
              <DataTable caption="検索結果の発注" cards>
                <thead>
                  <tr>
                    <th scope="col">発注コード</th>
                    <th scope="col">案件コード</th>
                    <th scope="col">状態</th>
                    <th scope="col">作成日</th>
                    {isAdmin ? <th scope="col">顧客</th> : null}
                  </tr>
                </thead>
                <tbody>
                  {read.page.orders.map((row) => (
                    <tr key={row.id}>
                      <th scope="row" data-label="発注コード">
                        {linked
                          ? <Link href={orderPath(row.projectCode, row.code)} translate="no">{row.code}</Link>
                          : <span translate="no">{row.code}</span>}
                      </th>
                      <td data-label="案件コード">
                        <Link href={projectPath(row.projectCode)} translate="no" title={row.projectName}>{row.projectCode}</Link>
                        {row.projectStatus === 'ARCHIVED' ? <>{" "}<span className="p7-search-archived">使用停止</span></> : null}
                      </td>
                      <td data-label="状態"><StatusBadge domain="filmOrder" status={row.status} label={labelOf(row.status)} /></td>
                      <td data-label="作成日">{formatTimestamp(row.createdAt)}</td>
                      {isAdmin ? <td data-label="顧客">{row.customerName ?? (row.customerId ? customerName(row.customerId) : null) ?? '—'}</td> : null}
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </>
          )}
          {read.page.nextCursor ? (
            <p className="p7-search-more"><Link href={searchHref(f, read.page.nextCursor)} rel="next">次のページ</Link></p>
          ) : null}
          {parsed.cursor ? (
            <p className="p7-search-more"><Link href={searchHref(f)}>最初のページへ</Link></p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
