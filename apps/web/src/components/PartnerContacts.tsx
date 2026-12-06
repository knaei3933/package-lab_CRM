import { ActionForm } from './ActionForm';
import { Bilingual } from './Bilingual';
import { KoGloss } from './RenderedContext';
import { TextField } from './fields';
import { createPartnerAccountAction, createSevenAccountAction, updatePartnerActivationAction, updatePartnerContactEmailAction, updatePartnerIdentityAction, updatePartnerProfileAction } from '../app/partners/actions';
import { PARTNER_HISTORY_LABELS, PARTNER_HISTORY_LABELS_KO, PARTNER_LIST_SORTS, PARTNER_ROLE_LABELS, PARTNER_SORT_LABELS, partnerListHref } from '../lib/partner-contacts';
import type { PartnerAccountsRead, PartnerAccountView, PartnerHistoryEvent, PartnerHistoryRead, PartnerPageFacts } from '../lib/partner-contacts';

/**
 * P5 R5: 取引先の連絡先 — one panel per customer / セブン化学 account with its
 * registered contact address and the form that sets it. An approval mail whose
 * From domain differs from this address is not counted by itself (N4(b),
 * 2026-11-23): it waits for the representative's check. Every other role sees
 * one notice and no data (the API answers 403 CEO_ONLY).
 */

export const PARTNERS_TITLE = '取引先の連絡先';
/** p7/seven: the anchor of the セブン化学 registration (/projects/new links to it). */
export const SEVEN_NEW_ANCHOR = 'partner-new-seven-title';
export const PARTNERS_ONLY_NOTICE = 'この画面は代表者だけが使います。';
const LEAD = '顧客とセブン化学の連絡先メールアドレスを登録します。顧客は名前・取引先コードを直したり、使用停止・再開したりできます。承認メール（.eml）の差出人のドメインがこのアドレスのドメインと完全に一致するときだけ自動で承認に数えます。違うとき・差出人を読み取れないとき・メールでない証跡（本文だけのテキスト・PDF・画像）のときは、代表の確認に回します。';

function Header() {
  return (
    <header>
      <h1 id="partners-title" className="p1-title"><Bilingual ja={PARTNERS_TITLE} ko="거래처 연락처" /></h1>
      <p className="p1-lead">{LEAD}</p>
    </header>
  );
}

export function PartnerContactsNotice() {
  return (
    <section className="p1-home p2-makers" aria-labelledby="partners-title">
      <Header />
      <p className="role-notice">{PARTNERS_ONLY_NOTICE}</p>
    </section>
  );
}

export function PartnerContactsScreen({ read, history, showKorean = false }: { read: PartnerAccountsRead; history?: PartnerHistoryRead; showKorean?: boolean }) {
  if (read.kind === 'forbidden') return <PartnerContactsNotice />;
  return (
    <section className="p1-home p2-makers p8-partners" aria-labelledby="partners-title">
      <Header />
      {read.kind === 'ok' && (read.page ? !read.page.sevenRegistered : !read.accounts.some((account) => account.role === 'seven')) ? <NewSevenPanel /> : null}
      {read.kind === 'ok' ? <NewCustomerPanel /> : null}
      {read.kind === 'ok' && read.page ? <PartnerListControls page={read.page} shown={read.accounts.length} /> : null}
      {read.kind === 'error' ? (
        <p className="p1-banner p1-banner--error" role="alert">
          取引先の一覧を読み込めませんでした（{read.error}）。少し待ってから再読み込みしてください。
        </p>
      ) : read.accounts.length === 0 ? (
        read.page && (read.page.q || read.page.cursor) ? (
          <>
            <p className="p1-muted" data-partner-empty="filtered">
              {read.page.total === 0 ? 'この条件に合う取引先はありません。' : 'このページには取引先がありません。'}
              {' '}<a className="p8-partners-link" href={partnerListHref({ q: '', sort: read.page.sort, cursor: null })}>すべての取引先を見る</a>
            </p>
            <PartnerPager page={read.page} />
          </>
        ) : (
          <p className="p1-muted">顧客・セブン化学の取引先がまだありません。</p>
        )
      ) : (
        <>
          {read.accounts.map((account) => <PartnerPanel key={account.id} account={account} showKorean={showKorean} />)}
          {read.page ? <PartnerPager page={read.page} /> : null}
        </>
      )}
      {read.kind === 'ok' && history ? <PartnerHistory history={history} /> : null}
    </section>
  );
}

/**
 * p8 G6: search (name, code, contact e-mail — never the address or telephone), order and the count. A plain
 * GET form: works without JavaScript, the state is the URL (q / sort / cursor only), Back returns to it.
 */
function PartnerListControls({ page, shown }: { page: PartnerPageFacts; shown: number }) {
  return (
    <section className="p1-panel p2-maker" aria-labelledby="partner-list-title" data-partner-list="">
      <h2 id="partner-list-title" className="p1-section-title p2-maker-head"><span>取引先の一覧</span></h2>
      <form method="get" action="/partners" role="search" aria-label="取引先を探す" className="p8-partners-search">
        <label className="p8-partners-q">
          <span>名前・取引先コード・連絡先メールで探す</span>
          <input name="q" type="search" defaultValue={page.q} maxLength={100} autoComplete="off" spellCheck={false} enterKeyHint="search"
            aria-describedby="partner-q-hint" />
          <span id="partner-q-hint" className="p1-muted-inline">住所・郵便番号・電話では探せません。</span>
        </label>
        <label className="p8-partners-sort">
          <span>並べかた</span>
          <select name="sort" defaultValue={page.sort}>
            {PARTNER_LIST_SORTS.map((sort) => <option key={sort} value={sort}>{PARTNER_SORT_LABELS[sort]}</option>)}
          </select>
        </label>
        <button type="submit" className="p8-partners-submit">表示する</button>
        {page.q ? <a className="p8-partners-link" href={partnerListHref({ q: '', sort: page.sort, cursor: null })}>条件を消す</a> : null}
      </form>
      {page.cursorReset ? (
        <p className="p1-muted" role="status" data-partner-cursor-reset="">ページの指定を読み取れなかったので、最初のページを表示しています。</p>
      ) : null}
      <p className="p1-muted" data-partner-count={page.total}>
        {page.q ? <>「<span>{page.q}</span>」に合う取引先 </> : <>取引先 </>}
        {page.total} 件{page.total > 0 ? <>（このページに {shown} 件）</> : null}
      </p>
    </section>
  );
}

/** Fix 1 (L-2): 前へ / 次へ follow the API's keyset cursors; 最初へ drops the cursor. No page numbers. */
function PartnerPager({ page }: { page: PartnerPageFacts }) {
  if (!page.hasMore && !page.hasPrevious && !page.cursor) return null;
  const at = (cursor: string | null) => partnerListHref({ q: page.q, sort: page.sort, cursor });
  return (
    <nav className="p8-partners-pager" aria-label="取引先の一覧のページ">
      {page.cursor ? <a className="p8-partners-link" href={at(null)}>最初へ</a> : <span className="p8-partners-link" aria-disabled="true">最初へ</span>}
      {page.hasPrevious && page.previousCursor
        ? <a className="p8-partners-link" href={at(page.previousCursor)} rel="prev">前へ</a>
        : <span className="p8-partners-link" aria-disabled="true">前へ</span>}
      {page.hasMore && page.nextCursor
        ? <a className="p8-partners-link" href={at(page.nextCursor)} rel="next">次へ</a>
        : <span className="p8-partners-link" aria-disabled="true">次へ</span>}
    </nav>
  );
}

function PartnerPanel({ account, showKorean }: { account: PartnerAccountView; showKorean?: boolean }) {
  const headingId = `partner-${account.id}`;
  return (
    <section className="p1-panel p2-maker" aria-labelledby={headingId} data-partner-role={account.role}>
      <h2 id={headingId} className="p1-section-title p2-maker-head">
        <span>{account.name}</span>
        <span className="p2-maker-tag">{PARTNER_ROLE_LABELS[account.role]}</span>
        {account.externalCode ? <span className="p1-muted-inline">取引先コード <span translate="no">{account.externalCode}</span></span> : null}
        {account.isActive ? null : <span className="p2-maker-tag p2-maker-tag--off">使用停止</span>}
      </h2>
      <p className="p2-recipient-facts" data-contact-email={account.contactEmail ? 'set' : 'unset'}>
        連絡先: {account.contactEmail
          ? <span translate="no" className="p2-recipient-email">{account.contactEmail}</span>
          : <>未登録（この取引先の承認メールの差出人は照合されません）</>}
      </p>
      <p className="p2-recipient-facts" data-profile={account.address || account.postalCode || account.phone ? 'set' : 'unset'}>
        {account.postalCode || account.address || account.phone ? (
          <>
            住所: {account.postalCode ? <span translate="no">〒{account.postalCode} </span> : null}{account.address ? <span>{account.address}</span> : <>（未登録）</>}
            {' ／ '}電話: {account.phone ? <span translate="no">{account.phone}</span> : <>（未登録）</>}
          </>
        ) : <>住所・電話: 未登録</>}
      </p>
      {account.projectCodes.length > 0 ? (
        <p className="p1-muted">使っている案件: <span translate="no">{account.projectCodes.join('、')}</span></p>
      ) : null}
      {account.role === 'end_customer' ? (
        <p className="p1-muted" data-partner-lifecycle={account.isActive ? 'active' : 'inactive'}>
          {account.isActive
            ? (account.openProjectCount > 0
              ? `終わっていない案件が${account.openProjectCount}件あるため、使用停止にはできません。`
              : '終わっていない案件がなければ、使用停止にできます。')
            : '使用停止中です。新しい案件の顧客には選べません。既存の案件・履歴・書類は読めます。'}
        </p>
      ) : null}
      <div className="p2-maker-add">
        <ActionForm
          action={updatePartnerContactEmailAction}
          submitLabel={account.contactEmail ? '連絡先を変更する' : '連絡先を登録する'}
          submitContext={account.name}
        >
          <input type="hidden" readOnly name="accountId" value={account.id} />
          <TextField
            name="contactEmail"
            label="連絡先メールアドレス"
            type="email"
            required
            width={320}
            autoComplete="off"
            spellCheck={false}
            autoCapitalize="none"
            defaultValue={account.contactEmail ?? ''}
            placeholder="approvals@customer.example.jp"
            hint="承認メールを送ってくる担当者のアドレス（ドメインで照合します。サブドメインは一致とみなさず、代表の確認に回ります）。"
          />
        </ActionForm>
        {account.contactEmail ? (
          <ActionForm
            action={updatePartnerContactEmailAction}
            submitLabel="連絡先を消す"
            submitContext={account.name}
            tone="danger"
            confirm={{
              title: 'この取引先の連絡先を消しますか？',
              body: `${account.name} の連絡先 ${account.contactEmail} を消します。消すと、この取引先の承認メールの差出人は照合されなくなります。変更は、この取引先を使う案件の監査履歴に残ります。`
            }}
          >
            <input type="hidden" readOnly name="accountId" value={account.id} />
            <input type="hidden" readOnly name="clear" value="yes" />
          </ActionForm>
        ) : null}
      </div>
      <div className="p2-maker-add">
        <ActionForm action={updatePartnerProfileAction} submitLabel="住所・電話を保存する" submitContext={account.name}>
          <input type="hidden" readOnly name="accountId" value={account.id} />
          <ProfileFields account={account} />
        </ActionForm>
      </div>
      {account.role === 'end_customer' ? (
        <>
          <div className="p2-maker-add">
            <ActionForm action={updatePartnerIdentityAction} submitLabel="名前・コードを保存する" submitContext={account.name}
              hint="前の名前とコードは監査履歴に残ります。発行ずみの書類・送信記録は書きかえません。"
              hintKo="이전 이름과 코드는 감사 이력에 남습니다. 이미 발행된 서류·송신 기록은 바꾸지 않습니다.">
              <input type="hidden" readOnly name="accountId" value={account.id} />
              <TextField name="name" label="顧客の名前" required width={420} autoComplete="off"
                defaultValue={account.name} hint="200 文字まで。同じ名前の顧客は登録できません（全角・半角の違いだけの名前も同じとみなします）。" />
              <TextField name="externalCode" label="取引先コード（任意）" width={200} autoComplete="off" spellCheck={false}
                defaultValue={account.externalCode ?? ''} hint="64 文字まで。空にすると消えます。" />
            </ActionForm>
          </div>
          <div className="p2-maker-add" data-partner-activation={account.isActive ? 'active' : 'inactive'}>
            {account.isActive ? (
              <ActionForm action={updatePartnerActivationAction} submitLabel="使用停止にする" submitContext={account.name} tone="danger"
                submitLabelKo={showKorean ? '사용을 정지합니다' : undefined}
                confirm={{
                  title: 'この顧客の使用を止めますか？',
                  body: `${account.name} を新しい案件の顧客には選べなくします。既存の案件・履歴・書類は消しません。開いている案件がある顧客は、使用停止にできません。`,
                  bodyKo: showKorean
                    ? '이 고객을 새 안건의 고객으로는 선택할 수 없습니다. 기존 안건·이력·서류는 삭제하지 않습니다. 열려 있는 안건이 있는 고객은 사용을 정지할 수 없습니다.'
                    : undefined,
                  confirmLabelKo: showKorean ? '사용을 정지합니다' : undefined,
                  cancelLabelKo: showKorean ? '취소' : undefined
                }}
                hintKo="사용 정지 중 고객은 새 안건에 선택되지 않습니다.">
                <input type="hidden" readOnly name="accountId" value={account.id} />
                <input type="hidden" readOnly name="activation" value="stop" />
              </ActionForm>
            ) : (
              <ActionForm action={updatePartnerActivationAction} submitLabel="使用を再開する" submitContext={account.name} quiet
                submitLabelKo={showKorean ? '사용을 다시 시작합니다' : undefined}
                hintKo="다시 사용하면 새 안건에 선택할 수 있게 됩니다.">
                <input type="hidden" readOnly name="accountId" value={account.id} />
                <input type="hidden" readOnly name="activation" value="restart" />
              </ActionForm>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}

function ProfileFields({ account }: { account?: PartnerAccountView }) {
  return (
    <>
      <TextField name="postalCode" label="郵便番号" width={140} autoComplete="off" spellCheck={false} inputMode="numeric"
        defaultValue={account?.postalCode ?? ''} placeholder="100-0005" hint="7 桁の数字。空にすると消えます。" />
      <TextField name="address" label="住所" width={480} autoComplete="off" defaultValue={account?.address ?? ''}
        placeholder="東京都千代田区丸の内1-2-3" hint="300 文字まで。" />
      <TextField name="phone" label="電話番号" width={200} autoComplete="off" spellCheck={false} inputMode="tel"
        defaultValue={account?.phone ?? ''} placeholder="03-1234-5678" hint="数字とハイフン。空にすると消えます。" />
    </>
  );
}

/**
 * p7/seven: shown only while no セブン化学 account exists (the list asks for stopped rows too). There is one
 * セブン化学: after the registration this panel is gone, and the API refuses a second one.
 */
function NewSevenPanel() {
  return (
    <section className="p1-panel p2-maker" aria-labelledby={SEVEN_NEW_ANCHOR} data-partner-new="seven">
      <h2 id={SEVEN_NEW_ANCHOR} className="p1-section-title p2-maker-head"><span><Bilingual ja="セブン化学を登録する" ko="세븐화학 등록" /></span></h2>
      <p className="p1-muted">
        セブン化学の取引先がまだありません。案件を登録するには、はじめに 1 回だけ登録します（2 つめは登録できません）。登録は監査履歴に残ります。
      </p>
      <div className="p2-maker-add">
        <ActionForm action={createSevenAccountAction} submitLabel="セブン化学を登録する" submitContext="セブン化学">
          <TextField name="name" label="セブン化学の名前" required width={420} autoComplete="off" hint="200 文字まで。" />
          <TextField name="externalCode" label="取引先コード（任意）" width={200} autoComplete="off" spellCheck={false} hint="64 文字まで。" />
          <ProfileFields />
        </ActionForm>
      </div>
    </section>
  );
}

function NewCustomerPanel() {
  return (
    <section className="p1-panel p2-maker" aria-labelledby="partner-new-title" data-partner-new="customer">
      <h2 id="partner-new-title" className="p1-section-title p2-maker-head"><span><Bilingual ja="顧客を追加する" ko="고객 추가" /></span></h2>
      <p className="p1-muted">新しい顧客（エンドユーザー）を登録します。連絡先メールも一緒に登録できます（顧客と連絡先は、どちらも登録されるか、どちらも登録されないかのどちらかです）。住所・電話は後から変更できます。登録と変更は監査履歴に残ります。</p>
      <div className="p2-maker-add">
        <ActionForm action={createPartnerAccountAction} submitLabel="顧客を登録する" submitContext="新しい顧客">
          <TextField name="name" label="顧客の名前" required width={420} autoComplete="off" hint="200 文字まで。同じ名前の顧客は登録できません（全角・半角の違いだけの名前も同じとみなします）。" />
          <TextField name="externalCode" label="取引先コード（任意）" width={200} autoComplete="off" spellCheck={false} hint="64 文字まで。" />
          <TextField name="contactEmail" label="連絡先メールアドレス（任意）" type="email" width={320} autoComplete="off" spellCheck={false}
            autoCapitalize="none" placeholder="approvals@customer.example.jp"
            hint="承認メールを送ってくる担当者のアドレス。空のままでも登録でき、あとから一覧で登録できます。" />
          <ProfileFields />
        </ActionForm>
      </div>
    </section>
  );
}

function historyDetail(event: PartnerHistoryEvent): string {
  const after = event.after ?? {};
  const parts: string[] = [];
  for (const [key, label] of [['postalCode', '郵便番号'], ['address', '住所'], ['phone', '電話'], ['contactEmail', '連絡先メール'], ['name', '名前'], ['externalCode', '取引先コード'], ['isActive', '使用状態']] as const) {
    if (!Object.hasOwn(after, key)) continue;
    const before = event.before && Object.hasOwn(event.before, key) ? event.before[key] : null;
    const next = after[key];
    if (event.action === 'PARTNER_ACCOUNT_CREATED') { if (typeof next === 'string' && next) parts.push(`${label}: ${next}`); continue; }
    const shown = (value: unknown) => typeof value === 'string' && value ? value : key === 'isActive' ? (value === true ? '使用中' : '停止中') : '（なし）';
    parts.push(`${label}: ${shown(before)} → ${shown(next)}`);
  }
  return parts.join(' ／ ');
}

function PartnerHistory({ history }: { history: PartnerHistoryRead }) {
  return (
    <section className="p1-panel p2-maker" aria-labelledby="partner-history-title" data-partner-history="">
      <h2 id="partner-history-title" className="p1-section-title p2-maker-head"><span><Bilingual ja="最近の取引先の変更" ko="최근 거래처 변경" /></span></h2>
      {history.kind === 'error' ? (
        <p className="p1-muted">履歴を読み込めませんでした。</p>
      ) : history.events.length === 0 ? (
        <p className="p1-muted">まだ記録がありません。</p>
      ) : (
        // p8/lows-ui B9: one row reads as one line — the time, then the text right next to it (the shared two-column
        // recipient grid put the text in a far-right column). B30: the change's name has its Korean gloss (KoGloss: only
        // when the display shows Korean).
        <ul className="p2-recipient-list p8-history-list">
          {history.events.map((event) => (
            <li key={event.id} data-history-action={event.action}>
              <time className="p8-history-time" dateTime={event.occurredAt}>{new Date(event.occurredAt).toLocaleString('ja-JP', { timeZone: 'Asia/Tokyo' })}</time>
              <span className="p8-history-body">
                {event.accountName}: {PARTNER_HISTORY_LABELS[event.action] ?? '記録'}
                <KoGloss ko={PARTNER_HISTORY_LABELS_KO[event.action]} />
                {event.actorDisplayName ? `（${event.actorDisplayName}）` : ''}
                {historyDetail(event) ? <span className="p1-muted-inline"> — {historyDetail(event)}</span> : null}
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
