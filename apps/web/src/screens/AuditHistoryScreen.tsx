import Link from 'next/link';
import { ACTION_LABELS } from '../lib/dashboard';
import { auditActionLabel, eventTargets } from '../lib/audit-history';
import { AUDIT_PAGE_SIZE, auditCursorOf, loadAuditPage } from '../lib/audit-page';
import { projectPath } from '../lib/project-route';
import { roleLabel } from '../lib/session-display';
import { formatTimestamp } from '../lib/vocabulary';

export const AUDIT_HISTORY_TITLE = '監査の履歴';

/**
 * p8/partners-paging G8 (REMAINING §1 #4): the whole audit history of one project, newest first, 50 rows a
 * page with 「次のページ（古い記録）」. It used to be readable only as one window of at most 500 rows. Every
 * role that may read the project's history sees it, shaped by the API for that role: this screen draws who,
 * when, what and the codes only — no before / after state, no amount.
 */
export async function AuditHistoryScreen({
  projectId,
  projectCode,
  searchParams
}: {
  projectId: string;
  projectCode: string;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const cursor = auditCursorOf((await searchParams).cursor);
  const read = cursor === 'invalid' ? { kind: 'invalid-cursor' as const } : await loadAuditPage(projectId, cursor);
  const base = projectPath(projectCode, 'history');
  return (
    <section className="p1-home p8-audit" aria-labelledby="audit-history-title">
      <h1 id="audit-history-title" className="p1-title">{AUDIT_HISTORY_TITLE}</h1>
      <p className="p1-lead">
        この案件の記録を新しい順に {AUDIT_PAGE_SIZE} 件ずつ表示します。ページの境目で記録が抜けたり重なったりしません。金額は表示しません。
      </p>
      {read.kind === 'invalid-cursor' ? (
        <p className="p1-banner p1-banner--error" role="alert">
          ページの指定を読み取れませんでした。<Link className="p8-audit-link" href={base}>最新の記録から見る</Link>
        </p>
      ) : read.kind === 'error' ? (
        <p className="p1-banner p1-banner--error" role="alert">監査の履歴を読み込めませんでした（{read.error}）。少し待ってから再読み込みしてください。</p>
      ) : read.events.length === 0 ? (
        <p className="p1-muted">{cursor ? 'これより古い記録はありません。' : 'まだ記録はありません。'}</p>
      ) : (
        <div className="table-scroll" role="region" aria-label={AUDIT_HISTORY_TITLE} tabIndex={0}>
          <table className="p1-history p2-audit-history" role="table">
            <caption className="visually-hidden">{AUDIT_HISTORY_TITLE}</caption>
            <thead role="rowgroup">
              <tr role="row">
                <th scope="col" role="columnheader">いつ</th>
                <th scope="col" role="columnheader">誰が</th>
                <th scope="col" role="columnheader">何を</th>
              </tr>
            </thead>
            <tbody role="rowgroup">
              {read.events.map((event) => {
                const targets = eventTargets(event);
                return (
                  <tr key={event.id} role="row" data-audit-id={event.id}>
                    <td role="cell" data-label="いつ" className="p1-figure">{formatTimestamp(event.occurredAt)}</td>
                    <td role="cell" data-label="誰が">
                      {event.actor?.displayName ?? '—'}
                      {event.actor?.role ? <span className="p2-audit-sub p1-muted-inline">（{roleLabel(event.actor.role)}）</span> : null}
                    </td>
                    <td role="cell" data-label="何を">
                      <span>{auditActionLabel(event, ACTION_LABELS[event.action])}</span>
                      {targets.orderCode || targets.displayNumber ? (
                        <span className="p2-audit-sub p1-muted-inline">
                          {targets.orderCode ? <span translate="no">{targets.orderCode}</span> : null}
                          {targets.orderCode && targets.displayNumber ? ' ・ ' : null}
                          {targets.displayNumber ? <span translate="no" className="p1-figure">{targets.displayNumber}</span> : null}
                        </span>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      <nav className="p8-audit-pager" aria-label="監査の履歴のページ">
        {cursor ? <Link className="p8-audit-link" href={base}>最新の記録に戻る</Link> : null}
        {read.kind === 'ok' && read.nextCursor ? (
          <Link className="p8-audit-link" href={`${base}?cursor=${encodeURIComponent(read.nextCursor)}`} rel="next">次のページ（古い記録）</Link>
        ) : read.kind === 'ok' && read.events.length > 0 ? (
          <span className="p1-muted-inline" data-audit-end="">これがいちばん古い記録です。</span>
        ) : null}
      </nav>
    </section>
  );
}
