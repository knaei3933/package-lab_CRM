import { ActionForm } from './ActionForm';
import { Bilingual } from './Bilingual';
import { CheckboxField, TextField } from './fields';
import { ProfileFields } from './ProfileFields';
import { addRecipientAddressAction, createMakerAccountAction, updateMakerActivationAction, updateMakerIdentityAction, updateMakerProfileAction, updateRecipientAddressAction } from '../app/makers/actions';
import type { MakerAccountsRead, MakerAccountView, MakerRecipientAddressView } from '../lib/maker-master';

/**
 * P2 R33 (DESIGN §5): メーカーの宛先 — the representative's maker master. One
 * panel per maker with its addresses (a list, not a table: each row has its own
 * buttons), the add-address form under it, and 「メーカーを追加」 at the end. No
 * delete: an address no longer used is stopped (and can be resumed). Every
 * other role sees one notice and no data (the API answers 403 CEO_ONLY).
 */

export const MAKERS_TITLE = 'メーカーの宛先';
export const MAKERS_ONLY_NOTICE = 'この画面は代表者だけが使います。';
const LEAD = 'メーカー発注書の送信先に選べるメールアドレスを、メーカーごとに管理します。削除はできません。使わなくなった宛先は「使用を止める」にします。';

function Header() {
  return (
    <header>
      <h1 id="makers-title" className="p1-title"><Bilingual ja={MAKERS_TITLE} ko="제조사의 수신처" /></h1>
      <p className="p1-lead">{LEAD}</p>
    </header>
  );
}

/** A non-representative: the notice only — no list, no form. */
export function MakerMasterNotice() {
  return (
    <section className="p1-home p2-makers" aria-labelledby="makers-title">
      <Header />
      <p className="role-notice">{MAKERS_ONLY_NOTICE}</p>
    </section>
  );
}

export function MakerMasterScreen({ read, showKorean = false }: { read: MakerAccountsRead; showKorean?: boolean }) {
  if (read.kind === 'forbidden') return <MakerMasterNotice />;
  return (
    <section className="p1-home p2-makers" aria-labelledby="makers-title">
      <Header />
      {read.kind === 'error' ? (
        <p className="p1-banner p1-banner--error" role="alert">
          メーカーの一覧を読み込めませんでした（{read.error}）。少し待ってから再読み込みしてください。
        </p>
      ) : read.makers.length === 0 ? (
        <p className="p1-muted">メーカーがまだありません。下の「メーカーを追加」から登録します。</p>
      ) : (
        read.makers.map((maker) => <MakerPanel key={maker.id} maker={maker} showKorean={showKorean} />)
      )}
      {read.kind === 'error' ? null : <AddMakerPanel />}
    </section>
  );
}

/**
 * p8/lows-ui (p7-maker-accept1 L-3): the gate that keeps Korean off a Japanese-only display is ONE — the rendered
 * context's `showKorean`, read inside KoGloss / the confirm dialog / ActionForm (that is why the un-gated `hintKo`
 * below is still hidden in Japanese). The `showKorean ? … : undefined` here reads the same value again from the page;
 * it is not a second, independent guard.
 */
function MakerPanel({ maker, showKorean }: { maker: MakerAccountView; showKorean?: boolean }) {
  const headingId = `maker-${maker.id}`;
  return (
    <section className="p1-panel p2-maker" aria-labelledby={headingId}>
      <h2 id={headingId} className="p1-section-title p2-maker-head">
        <span>{maker.name}</span>
        {maker.externalCode ? <span className="p1-muted-inline">取引先コード <span translate="no">{maker.externalCode}</span></span> : null}
        {maker.isActive ? null : <span className="p2-maker-tag p2-maker-tag--off">使用停止</span>}
      </h2>
      <MakerProfileFacts maker={maker} />
      {maker.recipientAddresses.length === 0 ? (
        <p className="p1-muted">宛先がまだありません。下のフォームから追加します。</p>
      ) : (
        <ul className="p2-recipient-list" aria-label={`${maker.name}の宛先`}>
          {maker.recipientAddresses.map((address) => <AddressRow key={address.id} address={address} />)}
        </ul>
      )}
      <div className="p2-maker-add">
        <ActionForm action={updateMakerIdentityAction} submitLabel="名前を保存する" submitContext={maker.name}
          hint="前の名前は監査履歴に残ります。取引先コードは、ここでは変えられません。発行ずみの書類・送信記録は書きかえません。"
          hintKo="이전 이름은 감사 이력에 남습니다. 거래처 코드는 여기서 바꿀 수 없습니다. 이미 발행된 서류·송신 기록은 바꾸지 않습니다.">
          <input type="hidden" readOnly name="accountId" value={maker.id} />
          <TextField name="name" label="メーカーの名前" required width={420} autoComplete="off"
            defaultValue={maker.name} hint="200文字まで。同じ名前のメーカーは登録できません（全角・半角の違いだけの名前も同じとみなします）。" />
        </ActionForm>
      </div>
      <div className="p2-maker-add">
        <ActionForm action={updateMakerProfileAction} submitLabel="住所・電話を保存する" submitContext={maker.name}
          hint="前の値は監査履歴に残ります。発行ずみの書類・送信記録は書きかえません。"
          hintKo="이전 값은 감사 이력에 남습니다. 이미 발행된 서류·송신 기록은 바꾸지 않습니다.">
          <input type="hidden" readOnly name="accountId" value={maker.id} />
          <ProfileFields account={maker} />
        </ActionForm>
      </div>
      <div className="p2-maker-add" data-maker-activation={maker.isActive ? 'active' : 'inactive'}>
        <p className="p1-muted">
          {maker.isActive
            ? '終わっていない案件がなければ、使用停止にできます。'
            : '使用停止中です。新しい案件のメーカーには選べません。既存の案件・履歴・書類は読めます。'}
        </p>
        {maker.isActive ? (
          <ActionForm action={updateMakerActivationAction} submitLabel="使用停止にする" submitContext={maker.name} tone="danger"
            submitLabelKo={showKorean ? '사용을 정지합니다' : undefined}
            confirm={{
              title: 'このメーカーの使用を止めますか？',
              body: `${maker.name} を新しい案件のメーカーには選べなくします。既存の案件・履歴・書類・宛先は消しません。終わっていない案件があるメーカーは、使用停止にできません。`,
              bodyKo: showKorean
                ? '이 제조사를 새 안건의 제조사로는 선택할 수 없습니다. 기존 안건·이력·서류·수신처는 삭제하지 않습니다. 끝나지 않은 안건이 있는 제조사는 사용을 정지할 수 없습니다.'
                : undefined,
              confirmLabelKo: showKorean ? '사용을 정지합니다' : undefined,
              cancelLabelKo: showKorean ? '취소' : undefined
            }}
            hintKo="사용 정지 중인 제조사는 새 안건에 선택되지 않습니다.">
            <input type="hidden" readOnly name="accountId" value={maker.id} />
            <input type="hidden" readOnly name="activation" value="stop" />
          </ActionForm>
        ) : (
          <ActionForm action={updateMakerActivationAction} submitLabel="使用を再開する" submitContext={maker.name} quiet
            submitLabelKo={showKorean ? '사용을 다시 시작합니다' : undefined}
            hintKo="다시 사용하면 새 안건에 선택할 수 있게 됩니다.">
            <input type="hidden" readOnly name="accountId" value={maker.id} />
            <input type="hidden" readOnly name="activation" value="restart" />
          </ActionForm>
        )}
      </div>
      <div className="p2-maker-add">
        <h3 className="p2-maker-add-title">宛先を追加</h3>
        <ActionForm action={addRecipientAddressAction} submitLabel="宛先を追加する">
          <input type="hidden" readOnly name="accountId" value={maker.id} />
          <div className="form-row">
            <TextField name="email" label="メールアドレス" type="email" required width={320} autoComplete="off" spellCheck={false} autoCapitalize="none" placeholder="order@maker.example" />
            <TextField name="label" label="表示名（任意）" width={240} hint="例 営業部・発注窓口（100文字まで）" autoComplete="off" />
          </div>
          <CheckboxField name="isDefault" label="既定の宛先にする（いまの既定は外れます）" />
        </ActionForm>
      </div>
    </section>
  );
}

/** p8/small Q6: the customer panel's line (/partners) for a maker: 〒, address and telephone, or 未登録. */
function MakerProfileFacts({ maker }: { maker: MakerAccountView }) {
  const set = Boolean(maker.postalCode || maker.address || maker.phone);
  return (
    <p className="p2-recipient-facts" data-profile={set ? 'set' : 'unset'}>
      {set ? (
        <>
          住所: {maker.postalCode ? <span translate="no">〒{maker.postalCode} </span> : null}{maker.address ? <span>{maker.address}</span> : <>（未登録）</>}
          {' ／ '}電話: {maker.phone ? <span translate="no">{maker.phone}</span> : <>（未登録）</>}
        </>
      ) : <>住所・電話: 未登録</>}
    </p>
  );
}

function AddressRow({ address }: { address: MakerRecipientAddressView }) {
  const name = address.label ?? '宛先';
  return (
    <li className={address.isActive ? undefined : 'is-inactive'}>
      <p className="p2-recipient-facts">
        <b>{name}</b> <span translate="no" className="p2-recipient-email">{address.email}</span>
        {address.isDefault ? <> <span className="p2-maker-tag">既定</span></> : null}
        {address.isActive ? null : <> <span className="p2-maker-tag p2-maker-tag--off">使用停止</span></>}
      </p>
      <div className="p2-recipient-actions">
        {address.isActive && !address.isDefault ? (
          <AddressChange address={address} change="default" label="既定にする" />
        ) : null}
        {address.isActive ? (
          <AddressChange address={address} change="deactivate" label="使用を止める" />
        ) : (
          <AddressChange address={address} change="reactivate" label="使用を再開" />
        )}
      </div>
    </li>
  );
}

function AddressChange({ address, change, label }: { address: MakerRecipientAddressView; change: 'default' | 'deactivate' | 'reactivate'; label: string }) {
  const stopping = change === 'deactivate';
  return (
    <ActionForm
      action={updateRecipientAddressAction}
      submitLabel={label}
      submitContext={address.email}
      tone={stopping ? 'danger' : undefined}
      confirm={stopping ? {
        title: 'この宛先の使用を止めますか？',
        body: `今後のメーカー発注書の送信先に選べなくなります（${address.email}）。作成済みの発注書は変わりません。あとから再開できます。${address.isDefault ? '既定の宛先です。止めると既定がなくなります。' : ''}`,
        tone: 'danger'
      } : undefined}
    >
      <input type="hidden" readOnly name="addressId" value={address.id} />
      <input type="hidden" readOnly name="change" value={change} />
    </ActionForm>
  );
}

function AddMakerPanel() {
  return (
    <section className="p1-panel p2-maker" aria-labelledby="maker-add-title">
      <h2 id="maker-add-title" className="p1-section-title">メーカーを追加</h2>
      <ActionForm action={createMakerAccountAction} submitLabel="メーカーを追加する">
        <div className="form-row">
          <TextField name="name" label="メーカーの名前" required width={320} hint="200文字まで" autoComplete="off" />
          <TextField name="externalCode" label="取引先コード（任意）" width={200} hint="64文字まで" autoComplete="off" spellCheck={false} autoCapitalize="none" />
        </div>
        <div className="form-row">
          <ProfileFields />
        </div>
      </ActionForm>
    </section>
  );
}
