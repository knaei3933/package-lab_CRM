# API エラーコード一覧（P0 サーバー p0/server + P1 サーバー p1/server + P2 サーバー p2/server + P4 サーバー p4/server）

コード数: 296（`ERROR_MESSAGES_JA` の件数。P2 で 10 件、P2 検収反映で 4 件、P4 で 9 件、P4 検収反映で 1 件、P4 server2 再検収3 反映で 1 件（`DELIVERY_EVIDENCE_MAKER_PO_BOUND`）、P5 までのその後の追加を含む。p6 X5 で 1 件（`RECEIPT_EVIDENCE_AWAITING_REPRESENTATIVE`）追加）

API の拒否応答（HTTP 400 以上）は必ず JSON `{ "error": "<日本語の文>", "code": "<CODE>", ...追加項目 }` です（R09）。
`error` には英語の core メッセージ・enum 値・項目名・内部 URL/ポートを入れません。安全でない文はサーバーがこの表の文に置き換えます。
Web はこの `code` で辞書を引いてください。表にないコードを受けたら「予期しないエラーです（コード: X）。画面を再読み込みしても続く場合は代表者へ連絡してください」と表示します。

- 生成元: `apps/api/src/error-codes.ts` の `ERROR_MESSAGES_JA`（`tests/p0-server.test.ts` が API/core の全 `code` リテラルと本表の一致を検査）
- HTTP 列は API ソースで見つかった応答ステータス（複数あり得る）。
- 拒否以外: 遷移応答 `warnings[]`、一覧 `attention[]` にも同じ形式の `{ code, message }` が入ります。
- 新しい要求ヘッダー: `Idempotency-Key`（8〜128 文字 `[A-Za-z0-9_.:-]`、ログイン中の書き込みだけ有効、**ユーザーと役割ごと 24 時間・データベース保存**（P4 N8: 役割が変わった後の同じキーは再生せず新しい実行になる）（P2: API の再起動・別プロセス・再ログイン後も同じ応答を再生）。再生応答にはヘッダー `Idempotent-Replayed: true`。同じキーの最初の送信がまだ処理中なら待ち、待っても終わらないときは 409 `IDEMPOTENCY_IN_PROGRESS`（同じキーで後で再送）、最初の送信の結果が分からないときは 409 `IDEMPOTENCY_OUTCOME_UNKNOWN`（再読み込みして確認）。どちらも書き込みはしない。
- Web 側だけで作るコード（API は返さない）: `API_UNREACHABLE`（Web→API 接続不可）, `SESSION_EXPIRED`（Web の表示用。API は `AUTH_REQUIRED`）, `OWN_PASSWORD_CONFIRM_UNANSWERED`（p7/seven: `/settings/password` の 2 段めの答えが届かない。切りかわったかは新しいパスワードでログインして確かめる）。`PROJECT_CONTEXT_MISMATCH` は Web の R03 に加えて P1 から API も返す（`expectedProjectId` 不一致）。

## authentication / authorization / generic

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `AUTH_REQUIRED` | 401 | ログインが必要です。ログインの有効期限が切れた場合は、もう一度ログインしてください |  |
| `INVALID_CREDENTIALS` | 401 | ユーザー名またはパスワードが正しくありません |  |
| `CREDENTIALS_REQUIRED` | 400 | ユーザー名とパスワードを入力してください |  |
| `LOGIN_TEMPORARILY_LOCKED` | 429 | ログインの試行回数が多いため、しばらく待ってから再試行してください |  |
| `LOGIN_TIMEOUT` | 503 | ログイン処理が時間内に終わりませんでした。数分後にもう一度お試しください | ログインボタンの待機を止めて再試行を案内 |
| `FORBIDDEN` | 403 | この操作を行う権限がありません |  |
| `CEO_ONLY` | 403 | この操作は代表者だけが行えます | 2026-11-25 決定: `POST /api/projects` も代表だけ。staff はこの 403、viewer / auditor は既存どおり `READ_ONLY_ROLE`、未ログインは 401 `AUTH_REQUIRED` |
| `CSRF_ORIGIN_REJECTED` | 403 | 許可されていない画面からの送信のため受け付けませんでした。画面を再読み込みしてください | 再読み込みを案内 |
| `INVALID_CURSOR` | 400 | 続きの指定が正しくありません。検索をやりなおしてください | `GET /api/order-search` の cursor がこわれている・作りかえられている・別の絞りこみの物 |
| `INVALID_PATH_PARAMETER` | 400 | 指定された対象のIDが正しくありません。画面を再読み込みしてください |  |
| `ROUTE_NOT_FOUND` | 404 | 指定された操作は存在しません |  |
| `BAD_REQUEST` | 400 | 送信内容を読み取れませんでした。入力内容を確認してください |  |
| `VALIDATION_FAILED` | 422 | 入力内容を確認してください |  |
| `DB_INPUT_REJECTED` | 422 | 入力の形が正しくありません。使えない文字や範囲外の値がないか見なおしてください | 入口の検査をすり抜けた入力だけを受ける最後の網（SQLSTATE 22003/22007/22008/22021/22P02）。値・SQL は返さずログにも出さない |
| `NOT_FOUND` | 404 | 対象が見つかりません。削除されたか、別の案件の記録の可能性があります |  |
| `CONFLICT` | 409 | 他の操作と重なったため保存できませんでした。画面を再読み込みしてからやり直してください |  |
| `TOO_MANY_REQUESTS` | 429 | 操作が多すぎます。しばらく待ってから再試行してください |  |
| `EXPORT_ALREADY_RUNNING` | 429 | すでに書き出し中です。いまの書き出しが終わってから、もう一度書き出してください | CSV 書き出し。1 人 1 本まで（全体が埋まったときは `TOO_MANY_REQUESTS`） |
| `EXPORT_TOO_LARGE` | 422 | 書き出す行数が上限をこえています。条件で絞りこんでからもう一度書き出してください | `limit`・`rowCount` を返す（CSV 書き出し、既定 10000 行） |
| `PAYLOAD_TOO_LARGE` | 413 | 送信データが大きすぎます。ファイルの大きさを確認してください |  |
| `INTERNAL_ERROR` | 500 | 予期しないエラーが発生しました。画面を再読み込みしても続く場合は代表者へ連絡してください |  |
| `SERVICE_UNAVAILABLE` | 503 | システムが一時的に利用できません。数分後に再読み込みしてください |  |

## R04: outage

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `DB_UNAVAILABLE` | 503 | システムに接続できません（データベース）。入力した内容は保存されていません。数分後に再読み込みしてください | ヘッダー `Retry-After: 30`。障害画面（データベース）を出す |
| `DB_TIMEOUT` | 503 | データベースの応答が時間内に返りませんでした。入力した内容は保存されていません。数分後にもう一度お試しください | ヘッダー `Retry-After: 30`。障害画面（データベース応答なし）を出す |

## R05: duplicates / idempotency

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `DUPLICATE` | 409 | この番号はすでに登録されています。登録済みの記録を確認してください | `field`（poNumber / code / referenceCode / null）, 閲覧できる案件なら `existing: {entityType, id, projectId, projectCode}` |
| `IDEMPOTENCY_KEY_INVALID` | 400 | 送信の識別キーが正しくありません。画面を再読み込みしてからやり直してください |  |
| `IDEMPOTENCY_KEY_REUSED` | 422 | 同じ送信の識別キーで別の内容が送られました。画面を再読み込みしてからやり直してください | 同じ `Idempotency-Key` で別内容。新しいキーで送り直す |

## not found

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `PROJECT_NOT_FOUND` | 404 | 案件が見つかりません |  |
| `FILM_SUPPLY_ORDER_NOT_FOUND` | 404 | フィルム発注が見つかりません |  |
| `MAKER_PO_NOT_FOUND` | 404 | メーカー発注書が見つかりません |  |
| `MAKER_PO_EVENT_NOT_FOUND` | 404 | メーカー発注書の記録が見つかりません |  |
| `SEVEN_PO_NOT_FOUND` | 404, 422 | セブン化学発注書が見つかりません |  |
| `ARTWORK_REVISION_NOT_FOUND` | 404 | 版が見つかりません |  |
| `DOCUMENT_NOT_FOUND` | 404 | 書類が見つかりません |  |
| `DOCUMENT_VERSION_NOT_FOUND` | 404 | 書類のバージョンが見つかりません |  |
| `PRE_ORDER_REFERENCE_NOT_FOUND` | 404, 422 | 先行発注の参照が見つかりません |  |
| `FILLING_ORDER_NOT_FOUND` | 404 | 充填発注が見つかりません |  |
| `DELIVERY_NOT_FOUND` | 404 | 納品の記録が見つかりません |  |
| `APPROVAL_EVENT_NOT_FOUND` | 404 | 承認の記録が見つかりません |  |
| `FILM_ORDER_LINE_NOT_FOUND` | 422 | 発注の明細が見つかりません |  |
| `FILLING_ORDER_LINE_NOT_FOUND` | 422 | 充填発注の明細が見つかりません |  |

## project

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `PROJECT_UPDATE_INVALID` | 422 | 案件名を入力してください |  |
| `PROJECT_FIELDS_REQUIRED` | 422 | 案件コード・案件名・取引先（顧客・セブン化学・メーカー）を入力してください |  |
| `PROJECT_CODE_INVALID` | 422 | 案件コードは、英数字・日本語と、半角の句点・下線・ハイフンだけの64文字以内で入力してください（空白や斜線は使えません） | 2026-11-25: `POST /api/projects` も Web と同じ共有規則で検査する。コードは入力値を変えずに拒否 |
| `PROJECT_NAME_INVALID` | 422 | 案件名は前後の空白を除いて200文字以内で入力してください | 2026-11-25: 前後の空白を除いた値を保存し、201文字以上は拒否 |
| `PROJECT_ACCOUNT_ROLE_INVALID` | 422 | 取引先の役割（顧客・セブン化学・メーカー）が正しくありません |  |
| `PROJECT_ACCOUNT_INVALID` | 422 | 選んだ取引先は使用できません（無効または削除済み） |  |
| `PROJECT_ACCOUNTS_REQUIRED` | 422 | 顧客・セブン化学・メーカーの3社を別々に選んでください |  |
| `UNSUPPORTED_ROUTE` | 422 | この案件の種類はまだ作成できません（作成できるのはF1案件だけです） |  |
| `ROUTE_IMMUTABLE` | 422 | 案件の種類はあとから変更できません |  |
| `PROJECT_ARCHIVED` | 409 | 使用停止中の案件には書きこめません。代表者が使用を再開してから操作してください | p7/projedit: 共通入口が、開ける役割の発注・書類・承認・納品などの書きこみを止める。名前変更と `PATCH …/activation` は代表者の案件管理として通す |

## R01: payment terms

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `PAYMENT_TERMS_REQUIRED` | 422 | 支払条件を選んでください（前払い・納品後払い・未定） |  |
| `UNKNOWN_PAYMENT_TERMS` | 422 | 支払条件は「前払い」「納品後払い」「未定」から選んでください |  |
| `PAYMENT_TERMS_LOCKED` | 422 | 代表承認済みのメーカー発注書がある、または保留・見直し中のため、支払条件は変更できません | `reason`: `ceo_approved`（承認済み発注書あり。`makerPurchaseOrderId` 付き）/ `order_frozen`（保留・見直し・取消）, `from`（発注状態） |
| `PAYMENT_TERMS_REASON_TOO_LONG` | 422 | 支払条件の変更理由が長すぎます。1000文字以下にしてください |  |
| `PAYMENT_TERMS_REASON_INVALID` | 422 | 支払条件の変更理由が空です。理由を書くか、欄を空のままにしてください |  |
| `PAYMENT_TERMS_CHANGED` | 409 | 承認画面を開いた後に支払条件が変更されました。最新の支払条件を確認してから、もう一度承認してください |  |
| `PAYMENT_GATE_UNSATISFIED` | 422 | 支払条件が「未定」のため代表承認できません。フィルム発注の支払条件を「前払い」または「納品後払い」に変更してから承認してください | `paymentTerms`。「この画面で支払条件を選ぶ」ボタン（PATCH /api/film-supply-orders/:orderId/payment-terms）を置く |
| `PAYMENT_TERMS_UNDETERMINED` | 200 (warnings / attention) | 支払条件が「未定」です。代表承認の前に「前払い」または「納品後払い」を選んでください | 拒否ではない。遷移応答の `warnings[]` と GET /api/projects/:projectId/film-supply-orders の `attention[]` に入る。P4 server2: GET /api/representative-queue の `blocked[].reason` にも同じ `{ code, message }`（作成直後から、`CANCELLED`・`FILM_RECEIPT_ASSUMED_NO_ISSUE` 以外のすべての状態。`attention` と同じ規則 `paymentTermsAttention`） |
| `PAYMENT_CONFIRMATION_ORDER_CANCELLED` | 422 | 取消で終了した発注には、入金確認を新しく記録できません | POST /api/film-supply-orders/:orderId/payment-confirmation。既存記録の取り消しはこの拒否を受けない |
| `PAYMENT_CONFIRMATION_NOT_RECORDED` | 422 | 入金確認の記録がないため、取り消せません | DELETE /api/film-supply-orders/:orderId/payment-confirmation。記録済みに同じ DELETE を繰り返した 2 回目に出る |

## seven purchase orders / pre-order references

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `PO_NUMBER_REQUIRED` | 422 | 発注番号を入力してください |  |
| `REFERENCE_CODE_REQUIRED` | 422 | 参照コードを入力してください |  |
| `OFFICIAL_REGISTRATION_REQUIRED` | 422 | セブン化学発注書の公式登録日が必要です。原本受領日は参考情報のため代わりになりません |  |
| `OFFICIAL_DATE_ALREADY_REGISTERED` | 409 | 公式登録日が別の操作で先に登録されました。画面を再読み込みしてください |  |
| `SEVEN_PO_REQUIRED` | 422 | 発注にセブン化学発注書（確認済み）を紐付けてください |  |
| `SEVEN_PO_NOT_LINKED` | 422 | この参照に紐付くセブン化学発注書がありません |  |
| `SEVEN_PO_NOT_VERIFIED` | 422 | セブン化学発注書の真正性確認（チェックリスト）が完了していません |  |
| `SEVEN_PO_PROJECT_MISMATCH` | 422 | セブン化学発注書がこの案件に見つかりません |  |
| `PO_REVIEW_PENDING` | 422 | 見積とセブン化学発注書の突合レビューが未解決です。レビューを終えてから進めてください |  |
| `CHECKLIST_INCOMPLETE` | 422 | 真正性確認のチェック項目に未記録のものがあります。すべての項目を記録してください |  |
| `CONFIRMATION_REPLY_REQUIRED` | 422 | 判断に迷う点がある場合は、確認の返信内容を記録してください |  |

## film / filling orders and lines

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `ORDER_CODE_REQUIRED` | 422 | 発注コードを入力してください |  |
| `DESCRIPTION_REQUIRED` | 422 | 明細の内容を入力してください |  |
| `INVALID_LINE_NUMBER` | 422 | 明細の行番号は1以上の整数にしてください |  |
| `INVALID_QUANTITY` | 422 | 数量は0より大きい数で、小数は3桁まで入力してください（例 1000 / 12.5）。 | p7/decide: 3桁より細かい小数（12.3456・0.0004・1e-7）は丸めずにことわる。末尾の0（12.3450）は受けとる |
| `UNKNOWN_UNIT` | 422 | 単位を一覧から選んでください |  |
| `UNIT_DOMAIN_MISMATCH` | 422 | この発注では使えない単位です。フィルムと充填の単位を確認してください |  |
| `FILM_ORDER_LINE_REQUIRED` | 422 | 明細を選んでください |  |
| `FILLING_ORDER_LINE_REQUIRED` | 422 | 充填発注の明細を選んでください |  |
| `FILM_SUPPLY_ORDER_PROJECT_MISMATCH` | 422 | 紐付けるフィルム発注がこの案件に見つかりません |  |

## film order state machine

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `UNKNOWN_STATE` | 422 | 進める先の状態が正しくありません。画面を再読み込みしてください |  |
| `INVALID_TRANSITION` | 422 | この状態からは選んだ状態へ進めません。画面を再読み込みして現在の状態を確認してください |  |
| `FILM_ORDER_CANCELLED` | 409 | この発注は取消で終了しているため、変更できません |  |
| `FILM_ORDER_STATE_CHANGED` | 409 | 発注の状態が別の操作で変わりました。画面を再読み込みしてください |  |
| `FILM_ORDER_LOCK_CONFLICT` | 409 | 同じ発注への操作が重なりました。少し待ってからもう一度お試しください |  |
| `MAKER_CHAIN_TRANSITION_FORBIDDEN` | 422 | メーカー発注書の状態は、メーカー発注書の画面（代表承認・送信証跡・受領証跡）からだけ進められます |  |
| `DUAL_APPROVAL_REQUIRED` | 422 | すべてのデザインで顧客とセブン化学の両方の承認が必要です |  |
| `DUAL_APPROVAL_NO_LONGER_VALID` | 422 | 両組織の承認が取り消されたため、この操作は行えません。承認の状況を確認してください |  |
| `HOLD_REASON_REQUIRED` | 422 | 保留にする理由を入力してください |  |
| `HOLD_REASON_TOO_LONG` | 422 | 保留理由が長すぎます。1000文字以下にしてください |  |
| `EVIDENCE_NOTE_TOO_LONG` | 422 | 証跡がないまま進める理由が長すぎます。1000文字以下にしてください |  |
| `ORDER_NOT_ON_HOLD` | 422 | この発注は保留中ではありません。画面を再読み込みしてください |  |
| `HOLD_RELEASE_REASON_REQUIRED` | 422 | 保留を解除する理由を入力してください |  |
| `HOLD_RELEASE_REASON_TOO_LONG` | 422 | 保留を解除する理由が長すぎます。1000文字以下にしてください |  |
| `HOLD_ORIGIN_UNKNOWN` | 422 | 保留前の状態が記録されていないため、戻す先の状態を選んでください |  |
| `HOLD_RELEASE_STATE_CONFLICT` | 409 | 保留の状態が別の操作で変わりました。画面を再読み込みしてください |  |
| `HOLD_RESUME_EVIDENCE_MISMATCH` | 422 | 戻す先の状態に必要なメーカー発注書の証跡がありません |  |
| `HOLD_RESUME_STATUS_INVALID` | 422 | 戻す先として選べるのは保留前の状態だけです |  |
| `ORDER_NOT_IN_CANCELLATION_REVIEW` | 422 | この発注は取消レビュー中ではありません。画面を再読み込みしてください |  |
| `CANCELLATION_REVIEW_RESOLUTION_REQUIRED` | 422 | 取消レビューは、取消レビューの解決操作（代表者）でだけ終了できます |  |
| `CANCELLATION_REVIEW_STATE_CHANGED` | 409 | 取消レビューの状態が別の操作で変わりました。画面を再読み込みしてください |  |
| `CANCELLATION_REASON_REQUIRED` | 422 | 取消レビューを解決する理由を入力してください |  |
| `CANCELLATION_REASON_TOO_LONG` | 422 | 取消レビューを解決する理由が長すぎます。1000文字以下にしてください |  |
| `CANCELLATION_OUTCOME_INVALID` | 422 | 取消レビューの結果は「再開」か「取消で終了」から選んでください |  |
| `CANCELLATION_RESUME_REQUIRED` | 422 | 取消レビュー前の状態が記録されていないため、再開する状態を選んでください |  |
| `CANCELLATION_RESUME_TARGET_INVALID` | 422 | 再開できるのは取消レビュー前の状態だけです |  |
| `CANCELLATION_RESUME_EVIDENCE_MISMATCH` | 422 | 再開する状態に必要なメーカー発注書の証跡がありません |  |
| `PRINTED_CHANGE_ADMIN_APPROVAL_REQUIRED` | 403 | 印刷開始後の変更には代表者の承認が必要です |  |

## change requests

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `CHANGE_REQUEST_REASON_REQUIRED` | 422 | 変更理由を入力してください |  |
| `CHANGE_REQUEST_ORGANIZATION_REQUIRED` | 422 | 変更を依頼した組織（顧客またはセブン化学）を選んでください |  |
| `CHANGE_REQUEST_EVIDENCE_REQUIRED` | 422 | 変更依頼の証跡（書類）を選んでください |  |
| `CHANGE_REQUEST_EVIDENCE_PROJECT_MISMATCH` | 422 | 変更依頼の証跡がこの案件に見つかりません |  |
| `CHANGE_REQUEST_EVIDENCE_BINDING_INVALID` | 422 | 変更依頼の証跡は、この発注・デザインの承認証跡を選んでください |  |
| `CHANGE_REQUEST_IMPACT_SCHEDULE_REQUIRED` | 422 | 納期への影響を入力してください（ない場合は「なし」） |  |
| `CHANGE_REQUEST_LOT_MARKING_REQUIRED` | 422 | ロット変更では新しいロット表示を入力してください |  |
| `CHANGE_REQUEST_NUMERIC_FIELD_REQUIRED` | 422 | 数値の項目を入力してください（ゼロの場合も0と入力） |  |
| `CHANGE_REQUEST_NUMERIC_FIELD_INVALID` | 422 | 数値の項目は0以上にしてください | p7/decide: 影響数量・影響金額・実費の3項目とも（影響金額のマイナスもことわる） |
| `CHANGE_REQUEST_NUMERIC_FIELD_TOO_LARGE` | 422 | 数値が大きすぎます |  |
| `CHANGE_REQUEST_DECIMAL_SCALE_INVALID` | 422 | 小数点以下の桁数が多すぎます |  |

## documents

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `UNKNOWN_DOCUMENT_TYPE` | 422 | 書類の種類を一覧から選んでください |  |
| `UNKNOWN_ISSUER_ENTITY` | 422 | 書類の発行元を一覧から選んでください |  |
| `DOCUMENT_FILE_REQUIRED` | 422 | ファイルを選んでください |  |
| `DOCUMENT_CONTENT_REQUIRED` | 422 | ファイルを選んでください |  |
| `DOCUMENT_FILENAME_REQUIRED` | 422 | ファイル名が必要です |  |
| `DOCUMENT_EMPTY` | 422 | ファイルが空です。中身のあるファイルを選んでください |  |
| `DOCUMENT_TOO_LARGE` | 422 | ファイルが大きすぎます。上限（5MB）以下のファイルを選んでください |  |
| `DOCUMENT_TYPE_REJECTED` | 422 | このファイル形式は登録できません（PDF・画像・EML・テキスト・CSVなど） |  |
| `DOCUMENT_CONTENT_MISMATCH` | 422 | ファイルの中身と選んだ形式が一致しません。正しい形式を選ぶか、元のファイルを選び直してください |  |
| `DOCUMENT_UNREADABLE` | 404 | 保存されている書類ファイルを読み取れません。代表者へ連絡してください |  |
| `DOCUMENT_INTEGRITY_INVALID` | 409 | 書類ファイルが登録時と一致しません。代表者へ連絡してください |  |
| `DOCUMENT_BINDING_CONFLICT` | 422 | 同じ書類がすでに別の発注・デザインに紐付いています。別のファイル名で登録してください |  |
| `INVALID_UPLOAD_PAYLOAD` | 422 | アップロードの内容を読み取れませんでした。もう一度ファイルを選んでください |  |
| `INVALID_VERIFICATION_STATUS` | 422 | 確認結果は「確認済み」か「相違あり」から選んでください |  |
| `DESIGN_KEY_REQUIRED` | 422 | 発注に紐付ける書類にはデザイン（デザインキー）が必要です |  |
| `MAKER_PO_BINDING_MISMATCH` | 422 | 紐付けるメーカー発注書が、この書類の発注に見つかりません |  |

## artwork revisions and approvals

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `ORDER_NOT_PAST_SEVEN_PO_VERIFIED` | 422 | 版はセブン化学発注書の確認が済んだ発注にだけ登録できます |  |
| `INVALID_REVISION_NUMBER` | 422 | 版番号は1以上の整数にしてください |  |
| `REVISION_NUMBER_EXISTS` | 422 | この版番号はすでに登録されています |  |
| `FILE_DOCUMENT_VERSION_REQUIRED` | 422 | 版のファイル（校正ファイル）を選んでください |  |
| `FILE_DOCUMENT_VERSION_INVALID` | 422 | 版のファイルの指定が正しくありません |  |
| `FILE_DOCUMENT_TYPE_INVALID` | 422 | 版のファイルには「校正」の種類の書類を選んでください |  |
| `FILE_DOCUMENT_PROJECT_MISMATCH` | 422 | 版のファイルがこの案件に見つかりません |  |
| `FILE_DOCUMENT_ORDER_MISMATCH` | 422 | 版のファイルは別の発注に紐付いています |  |
| `FILE_DOCUMENT_DESIGN_MISMATCH` | 422 | 版のファイルは別のデザインに紐付いています |  |
| `MAKER_PO_ACTIVE_ARTWORK_REVISION_BLOCKED` | 409 | 有効なメーカー発注書がある間は新しい版を登録できません。発注書を取り消してから版を変更してください |  |
| `UNKNOWN_APPROVAL_ORGANIZATION` | 422 | 承認する組織（顧客またはセブン化学）を選んでください |  |
| `UNKNOWN_APPROVAL_DECISION` | 422 | 承認か承認取消かを選んでください |  |
| `UNKNOWN_EVIDENCE_SOURCE` | 422 | 承認証跡の種類（メール・署名書類・その他確認済み）を選んでください |  |
| `EVIDENCE_DOCUMENT_VERSION_REQUIRED` | 422 | 承認証跡の書類を選んでください |  |
| `EVIDENCE_DOCUMENT_VERSION_INVALID` | 422 | 承認証跡の書類の指定が正しくありません |  |
| `EVIDENCE_DOCUMENT_VERSION_NOT_FOUND` | 422 | 承認証跡の書類が見つかりません |  |
| `EVIDENCE_DOCUMENT_TYPE_INVALID` | 422 | 承認証跡には「承認証跡」の種類の書類を選んでください |  |
| `EVIDENCE_DOCUMENT_UNREADABLE` | 422 | 承認証跡のファイルを読み取れないため確認できません。代表者へ連絡してください |  |
| `EVIDENCE_PROJECT_MISMATCH` | 422 | 承認証跡がこの案件に見つかりません |  |
| `EVIDENCE_ORDER_MISMATCH` | 422 | 承認証跡は別の発注に紐付いています |  |
| `EVIDENCE_DESIGN_MISMATCH` | 422 | 承認証跡は別のデザインに紐付いています |  |
| `EVIDENCE_IDENTIFIER_REQUIRED` | 422 | 承認証跡の識別子（メッセージIDや署名ブロックなど）を入力してください |  |
| `EVIDENCE_IDENTIFIER_TOO_SHORT` | 422 | 承認証跡の識別子は8文字以上で入力してください |  |
| `EVIDENCE_IDENTIFIER_NOT_IN_DOCUMENT` | 422 | 入力した識別子が承認証跡のファイル内に見つかりません。ファイルに実際に書かれている識別子を入力してください |  |
| `EVIDENCE_IDENTIFIER_NOT_EXTRACTABLE` | 422 | 保存されたメール（EML）からメッセージIDを取り出せませんでした |  |
| `EVIDENCE_IDENTIFIER_REUSED_ACROSS_ORGANIZATIONS` | 422 | この識別子はもう一方の組織の承認ですでに使われています。組織ごとに別の識別子を使ってください |  |
| `EVIDENCE_DUPLICATE_REGISTRATION` | 422 | 同じ組織で同じ承認証跡はすでに登録されています。置き換える場合は、置き換える記録を選んでください |  |
| `EVIDENCE_VERSION_NOT_CURRENT` | 422 | メッセージIDを自動で取り出せるのは、承認証跡の最新バージョンだけです |  |
| `EVENT_TIME_REQUIRED` | 422 | 承認された日時を入力してください |  |
| `SUPERSEDED_EVENT_MISMATCH` | 422 | 置き換える承認の記録がこの版に見つかりません |  |
| `EVIDENCE_ISSUER_MISMATCH` | 422 | 承認証跡の発行元が承認する組織と違います。顧客の承認には「顧客作成」、セブン化学の承認には「セブン化学」発行の承認書類を使ってください | `organization`, `evidenceIssuerEntity`, `expectedIssuerEntity`。承認記録時と代表確認（confirmed）時の両方で返る |
| `EVIDENCE_SHARED_ACROSS_ORGANIZATIONS` | 422 | この承認証跡はもう一方の組織の承認にすでに使われています。組織ごとに別の承認書類を登録してください | `organization`, `evidenceIssuerEntity`, `expectedIssuerEntity`。例外は `sharedEvidence: true` + `sharedEvidenceReason` |
| `SHARED_EVIDENCE_ISSUER_INVALID` | 422 | 共有証跡として使えるのは、顧客作成またはセブン化学が発行した承認書類だけです | `organization`, `evidenceIssuerEntity` |
| `SHARED_EVIDENCE_REASON_REQUIRED` | 422 | 両組織で同じ承認証跡を使う理由を入力してください |  |
| `SHARED_EVIDENCE_REASON_TOO_LONG` | 422 | 共有証跡の理由が長すぎます。1000文字以下にしてください |  |
| `SHARED_EVIDENCE_NOT_CITED_BY_OTHER_ORGANIZATION` | 422 | 共有証跡の例外は、もう一方の組織が同じ承認証跡ですでに承認を記録している場合だけ使えます。先にもう一方の組織の承認を記録してください |  |
| `SAME_CONTENT_OTHER_ISSUER` | 401 | 同じ内容の承認証跡が別の発行元ですでに登録されています。組織ごとに別の承認書類を使ってください |  |
| `SHARED_EVIDENCE_FLAG_INVALID` | 422 | 共有証跡の指定が正しくありません。画面を再読み込みしてください |  |

## manual verification (approval evidence / send)

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `UNKNOWN_EVIDENCE_VERIFICATION_RESULT` | 422 | 確認結果は「確認済み」か「相違あり」から選んでください |  |
| `VERIFIER_NAME_REQUIRED` | 422 | 確認者が必要です |  |
| `VERIFIED_AT_REQUIRED` | 422 | 確認日時が必要です |  |
| `VERIFIED_AT_IN_FUTURE` | 422 | 確認日時に未来の時刻は記録できません |  |
| `VERIFIED_AT_OUT_OF_RANGE` | 422 | 確認日時が正しくありません |  |
| `VERIFICATION_REASON_REQUIRED` | 422 | 確認の根拠（原本のどこで何を確認したか）を入力してください |  |
| `EVIDENCE_VERIFICATION_TARGET_INVALID` | 422 | 承認取消の記録は手動確認の対象ではありません |  |
| `EVIDENCE_NOT_PENDING_MANUAL_VERIFICATION` | 422 | この承認は手動確認待ちではありません（確認済みまたは自動確認済み） |  |
| `EVIDENCE_IDENTIFIER_MISSING` | 422 | この承認には識別子が記録されていないため確認できません |  |
| `EVIDENCE_REQUIRES_REPLACEMENT` | 422 | この承認は、もう一方の組織と同じ承認証跡、または別の発行元の証跡で記録されているため数えられません。その組織が発行した承認書類で承認を記録し直してください |  |
| `EVIDENCE_ALREADY_CONFIRMED` | 422 | この承認はすでに確認済みです。訂正する場合は、その組織の承認取消として記録してください |  |
| `EVIDENCE_ALREADY_VERIFIED` | 422 | この承認はすでに手動確認が記録されています。訂正する場合は、その組織の承認取消として記録してください |  |
| `MAKER_PO_SEND_VERIFICATION_TARGET_INVALID` | 422 | 手動確認できるのは送信の記録だけです |  |
| `MAKER_PO_SEND_NOT_PENDING_MANUAL_VERIFICATION` | 422 | この送信は手動確認待ちではありません |  |
| `MAKER_PO_SEND_ALREADY_CONFIRMED` | 422 | この送信はすでに確認済みです。取り消す場合は新しい記録として残してください |  |
| `MAKER_PO_CANCELLED_SEND_CONFIRMATION_BLOCKED` | 422 | 取り消し済みのメーカー発注書の送信は確認できません |  |

## maker purchase orders

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `RECIPIENT_ADDRESS_REQUIRED` | 422 | メーカーの送信先メールアドレスを入力してください |  |
| `RECIPIENT_ADDRESS_INVALID` | 422 | メーカーの送信先はメールアドレスの形式で入力してください（例: order@maker.example.jp）。住所や名前は入力できません | 発注書作成時。R10 以前の発注書は代表承認時にも返る（取り消して作り直す） |
| `INVALID_MAKER_PO_AMOUNTS` | 422 | 金額は通貨と合計金額の両方を入力してください |  |
| `MAKER_PO_NOT_READY` | 422 | メーカー発注書は「メーカー発注準備完了」の発注にだけ作成できます |  |
| `MAKER_PO_ALREADY_EXISTS` | 422 | この発注には有効なメーカー発注書がすでにあります。内容を直す場合は、今の発注書を取り消してから作り直してください | `existingMakerPurchaseOrderId`, `existingStatus`（ある場合） |
| `MAKER_PO_TRANSITION_BLOCKED` | 422 | メーカー発注書の今の状態では、この操作はできません。画面を再読み込みしてください |  |
| `MAKER_PO_STATE_CHANGED` | 422 | メーカー発注書の状態が別の操作で変わりました。画面を再読み込みしてください |  |
| `MAKER_PO_LOCK_CONFLICT` | 409 | 同じ発注への操作が重なりました。少し待ってからもう一度お試しください |  |
| `ORDER_ON_HOLD_MAKER_PO_ACTION_BLOCKED` | 409 | 保留・見直し中の発注のメーカー発注書は進められません。状態を解決してから記録してください |  |
| `FILM_ORDER_CANCELLED_MAKER_PO_ACTION_BLOCKED` | 409 | 取消で終了した発注のメーカー発注書は操作できません |  |
| `MAKER_PO_CANCELLATION_ACK_REQUIRED` | 422 | 送信済みのメーカー発注書が取り消されています。新しい発注書を作る前に、メーカーの取消確認を記録してください |  |
| `MAKER_PO_CANCEL_REASON_REQUIRED` | 422 | メーカー発注書を取り消す理由を入力してください |  |
| `MAKER_PO_CANCEL_REASON_TOO_LONG` | 422 | メーカー発注書を取り消す理由が長すぎます。1000文字以下にしてください |  |
| `MAKER_CANCELLATION_ACK_REASON_REQUIRED` | 422 | メーカーの取消確認の内容（メモ）を入力してください |  |
| `MAKER_CANCELLATION_ACK_REASON_TOO_LONG` | 422 | メーカーの取消確認の内容（メモ）が長すぎます。1000文字以下にしてください |  |
| `MAKER_PO_NOT_CANCELLED` | 422 | 取消確認は、取り消し済みのメーカー発注書にだけ記録できます |  |
| `MAKER_CANCELLATION_ACK_ALREADY_RECORDED` | 422 | この発注書の取消確認はすでに記録されています |  |
| `MAKER_CANCELLATION_ACK_EVIDENCE_INVALID` | 422 | 取消確認の証跡の指定が正しくありません |  |
| `MAKER_CANCELLATION_ACK_EVIDENCE_NOT_FOUND` | 422 | 取消確認の証跡が見つかりません |  |
| `MAKER_CANCELLATION_ACK_EVIDENCE_TYPE_INVALID` | 422 | 取消確認の証跡には「受領証跡」の書類を選んでください |  |
| `MAKER_CANCELLATION_ACK_EVIDENCE_NOT_VERIFIED` | 422 | 取消確認の証跡は、先に文書画面で確認済みにしてください |  |
| `MAKER_CANCELLATION_ACK_EVIDENCE_MISMATCH` | 422 | 取消確認の証跡は、同じ案件・発注・メーカー発注書のものを選んでください |  |
| `MAKER_CANCELLATION_ACK_TIME_FORMAT_INVALID` | 422 | 取消確認の日時が正しくありません |  |
| `MAKER_CANCELLATION_ACK_TIME_BEFORE_CANCELLATION` | 422 | 取消確認の日時は、取消を記録した日時より後にしてください |  |
| `MAKER_CANCELLATION_ACK_TIME_IN_FUTURE` | 422 | 取消確認の日時に未来の時刻は記録できません |  |
| `MAKER_CANCELLATION_ACK_TIME_OUT_OF_RANGE` | 422 | 取消確認の日時が正しくありません |  |
| `UNKNOWN_MAKER_PO_STATUS` | 422 | メーカー発注書の状態を読み取れません。代表者へ連絡してください |  |
| `UNKNOWN_MAKER_PO_EVENT_TYPE` | 422 | メーカー発注書の記録の種類を読み取れません。代表者へ連絡してください |  |
| `UNKNOWN_MAKER_PO_VERIFICATION_STATUS` | 422 | メーカー発注書の確認状態を読み取れません。代表者へ連絡してください |  |
| `SNAPSHOT_VOIDED` | 422 | 発注の内容が代表承認時から変わったため、承認は無効になりました。もう一度代表承認を受けてください |  |

## send evidence

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `SENDER_ADDRESS_REQUIRED` | 422 | 送信元のメールアドレスが必要です |  |
| `RECIPIENTS_REQUIRED` | 422 | 送信先のメールアドレスが必要です |  |
| `SENT_AT_REQUIRED` | 422 | 送信日時が必要です |  |
| `SENT_AT_IN_FUTURE` | 422 | 送信日時が現在より10分以上先です。メールの送信日時を確認してください |  |
| `INVALID_ATTACHMENT_HASH` | 422 | 添付ファイルの記録が正しくありません。元のEMLを選び直してください |  |
| `SEND_RECIPIENT_MISMATCH` | 422 | 送信メールの宛先に、発注書の送信先メールアドレスが含まれていません。正しい送信メールを選ぶか、代表者に確認を依頼してください |  |
| `SEND_EVIDENCE_CONTENT_REQUIRED` | 422 | 送信証跡のEMLファイルを選んでください |  |
| `SEND_EVIDENCE_CONTENT_INVALID` | 422 | 送信証跡のファイルを読み取れませんでした。元のEMLを選び直してください |  |
| `SEND_EVIDENCE_DOCUMENT_VERSION_INVALID` | 422 | 送信証跡の書類の指定が正しくありません |  |
| `SEND_EVIDENCE_DOCUMENT_VERSION_NOT_FOUND` | 422 | 送信証跡の書類が見つかりません |  |
| `SEND_EVIDENCE_DOCUMENT_TYPE_INVALID` | 422 | 送信証跡には「送信証跡」の種類の書類を選んでください |  |
| `SEND_EVIDENCE_DOCUMENT_UNREADABLE` | 422 | 送信証跡のファイルを読み取れないため確認できません。代表者へ連絡してください |  |
| `SEND_EVIDENCE_PROJECT_MISMATCH` | 422 | 送信証跡がこの案件に見つかりません |  |
| `SEND_EVIDENCE_ORDER_MISMATCH` | 422 | 送信証跡は別の発注に紐付いています |  |
| `SEND_EVIDENCE_FROM_CANCELLED_PO` | 422 | この送信証跡は取り消し済みのメーカー発注書の送信メールです。今の発注書を送信したメールのEMLを登録してください | 候補は GET /api/maker-purchase-orders/:poId/send-evidence-candidates（取消分は除外済み、`excludedCancelledCount`） |

## acceptance / delivery evidence

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `ACCEPT_EVIDENCE_REQUIRED` | 422 | 受領証跡の書類を選んでください |  |
| `ACCEPT_EVIDENCE_DOCUMENT_VERSION_INVALID` | 422 | 受領証跡の書類の指定が正しくありません |  |
| `ACCEPT_EVIDENCE_DOCUMENT_VERSION_NOT_FOUND` | 422 | 受領証跡の書類が見つかりません |  |
| `ACCEPT_EVIDENCE_DOCUMENT_TYPE_INVALID` | 422 | 受領証跡には「受領証跡」の種類の書類を選んでください |  |
| `ACCEPT_EVIDENCE_NOT_VERIFIED` | 422 | 受領証跡を先に文書画面で確認済みにしてください |  |
| `ACCEPT_EVIDENCE_PROJECT_MISMATCH` | 422 | 受領証跡がこの案件に見つかりません |  |
| `ACCEPT_EVIDENCE_ORDER_MISMATCH` | 422 | 受領証跡は別の発注に紐付いています |  |
| `ACCEPT_EVIDENCE_PO_MISMATCH` | 422 | 受領証跡は別のメーカー発注書に紐付いています |  |
| `DELIVERY_EVIDENCE_REQUIRED` | 422 | 納品の証跡（受領証跡）を選んでください |  |
| `DELIVERY_EVIDENCE_DOCUMENT_VERSION_NOT_FOUND` | 422 | 納品の証跡が見つかりません |  |
| `DELIVERY_EVIDENCE_DOCUMENT_TYPE_INVALID` | 422 | 納品の証跡には「受領証跡」の種類の書類を選んでください |  |
| `DELIVERY_EVIDENCE_MAKER_PO_BOUND` | 422 | メーカーの受領書（メーカー発注書に紐付いた受領証跡）は納品確認の証跡にできません。お客様の納品受領の証跡を選んでください | P4 server2 review3 M-1（指揮者決定）: POST /api/film-deliveries/:deliveryId/confirmation・/api/filling-deliveries/:deliveryId/confirmation で、`maker_purchase_order_id` のある acceptance_evidence（メーカー発注書の受入証跡＝10段階）を引用した。検証済みでも拒否し（検証より先に判定）、何も書かない。お客様の納品受領の証跡（メーカー発注書に紐付かない acceptance_evidence）だけが根拠になる。再検収4 M-1（指揮者決定）: 紐付きのない証跡でも、内容（SHA-256）が同じ案件のメーカー発注書紐付き文書のどれかの版（取り下げ・差し替え前の版、取消済み発注書の版を含む）と同じなら同じコードで拒否する。範囲は同じ案件だけ（別案件の文書・別発注で使う同じお客様受領書は対象外） |
| `DELIVERY_EVIDENCE_NOT_VERIFIED` | 422 | 納品の証跡を先に文書画面で確認済みにしてください |  |
| `DELIVERY_EVIDENCE_PROJECT_MISMATCH` | 422 | 納品の証跡がこの案件に見つかりません |  |
| `DELIVERY_EVIDENCE_ORDER_MISMATCH` | 422 | 納品の証跡は別の発注に紐付いています |  |
| `DELIVERY_ALREADY_CONFIRMED` | 422 | この納品はすでに確認済みです |  |
| `DELIVERY_ROWS_REQUIRED` | 409 | 納品の記録がないため「納品済み」にできません。納品の明細を記録してから進めてください | p7 Y2（REMAINING.md の推奨案 (a)）: `FILM_DELIVERED` への遷移は納品行が 1 行以上あることを要求する。競合は発注行ロック内で再検査する |
| `DELIVERY_SEQUENCE_EXISTS` | 422 | この納品の連番はすでに登録されています |  |
| `INVALID_DELIVERY_SEQUENCE` | 422 | 納品の連番は1以上の整数にしてください |  |
| `DELIVERY_UNIT_MISMATCH` | 422 | 納品の単位は発注の明細と同じ単位にしてください | `lineUnit`, `deliveredUnit`（単位の値。表示は日本語ラベルに変換） |
| `RECEIPT_ASSUMPTION_ACTION_REQUIRED` | 422 | 「受領確認（問題なしとみなす）」は専用の記録操作でだけ行えます |  |
| `RECEIPT_ASSUMPTION_ACKNOWLEDGMENT_REQUIRED` | 422 | 証跡なしで受領とみなすことへの同意にチェックしてください |  |
| `RECEIPT_ASSUMPTION_NOTE_REQUIRED` | 422 | 問題なしとみなす理由を入力してください |  |
| `RECEIPT_ASSUMPTION_ONLY_FROM_FILM_DELIVERED` | 422 | 受領確認は「フィルム納品済み」の発注でだけ記録できます |  |
| `RECEIPT_ASSUMPTION_STATE_CHANGED` | 422 | フィルム発注の状態が別の操作で変わりました。画面を再読み込みしてください |  |
| `RECEIPT_EVIDENCE_AWAITING_REPRESENTATIVE` | 409 | 受領証跡が代表の確認を待っています。証跡なしでの完了は代表だけが記録できます。代表の確認を待ってください | p6 X5（指揮者決定）: POST /api/film-supply-orders/:orderId/receipt-assumption で、担当者（代表以外）が完了しようとしたとき、この発注に確認されていない納品がある（または納品行が 1 件もない。p6 int round 2 / 検収 L-1）ときに、代表以外が登録した受領証跡（メーカー発注書に紐付かない acceptance_evidence、紐付き文書と同じバイトの写しを除く）がある＝代表の承認箱に「納品の確認」が出ている間は拒否し、何も書かない。判定は注文行のロック後にもう一度行う。代表は従来どおり記録できる（`closureBasis = evidence_free_acknowledgment`）。確認済みの納品にもとづく完了（`delivery_confirmations`）は対象外（未確認の納品がないため）。納品行がない場合は代表の承認箱には出ない（一覧は納品行ごと）。追加項目 `from`（発注の状態）。担当者画面ではこの間「証跡なしで問題なしとして完了する」フォームを出さない |
| `INVALID_RECEIPT_ASSUMED_AT` | 422 | 受領確認の日付が正しくありません |  |
| `INVALID_DATE` | 422 | 日付が正しくありません。日付の形式を確認してください |  |

## P1 R23: automatic steps

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `AUTO_TRANSITION_ONLY` | 422 | この段階は条件がそろうと自動で進みます。手で進める必要はありません | `from`, `to`, `autoAdvanceEndpoint`。P1 R23: 校正ゲラ準備完了・校了確認待ち・製造先発注準備完了は手で押さない（ボタンを出さない） |
| `ARTWORK_REVISION_REQUIRED` | 200 (blockers) | 校正ゲラ（版）がまだ登録されていません。版を登録すると自動で進みます | 拒否ではない。GET /api/film-supply-orders/:orderId/auto-advance の `nextAutomatic.blockers[]` に入る |
| `PROJECT_CONTEXT_MISMATCH` | 409 | 別のタブで案件が切り替わりました。保存していません。画面を再読み込みしてください | P1 の新しい書き込み（auto-advance, return）で本文 `expectedProjectId` が対象の案件と違うとき。Web 側 R03 と同じ文言 |

## P1 R24: approval card / return

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `MAKER_PO_RETURN_REASON_REQUIRED` | 422 | 差し戻しの理由を入力してください |  |
| `MAKER_PO_RETURN_REASON_TOO_LONG` | 422 | 差し戻しの理由は1000文字以下にしてください |  |
| `MAKER_PO_RETURN_ONLY_DRAFT` | 422 | 差し戻しできるのは代表承認前のメーカー発注書だけです。承認済みの発注書は取消の手順を使ってください | `from`（発注書の状態） |
| `MAKER_PO_SNAPSHOT_CHANGED` | 409 | 承認画面を開いた後に発注書の内容（明細・版）が変わりました。最新の内容を確認してから、もう一度承認してください | `expectedSnapshotSha256`, `snapshotSha256`。承認カード（GET …/approval-card）を読み直す |
| `EXPECTED_SNAPSHOT_SHA256_INVALID` | 422 | 承認する発注書の確認値が正しくありません。画面を再読み込みしてください | `expectedSnapshotSha256` は 64 文字の小文字 16 進 |
| `EXPECTED_SNAPSHOT_SHA256_REQUIRED` | 422 | 承認する発注書の確認値がありません。承認カードを開き直してから承認してください | P1 integration: the 代表承認 always carries the approval card's `approvalSnapshotSha256` (required since p1/integration). Checked after the existing refusals (state, payment gate, dual approval) |
| `MAKER_PO_AMOUNTS_ADMIN_ONLY` | 403 | 金額は代表者だけが入力できます。金額なしで下書きを作成してください | P1 integration (P-6): staff may create the DRAFT paper, without `amounts` (amounts are admin-only to read and to write) |
| `MAKER_PO_SNAPSHOT_CHANGED` (also `PATCH /api/maker-purchase-orders/:poId/amounts`) | 409 | 承認画面を開いた後に発注書の内容（明細・版）が変わりました… | P1 review M2: the representative's amount entry on the approval card is pinned to the card's `expectedSnapshotSha256` (required, 422 `EXPECTED_SNAPSHOT_SHA256_REQUIRED` without it; admin only, 403 `CEO_ONLY`; DRAFT only, 422 `MAKER_PO_TRANSITION_BLOCKED`; 422 `INVALID_MAKER_PO_AMOUNTS`). Web wording: 「内容が更新されました。再読込して確認してください」. Review M1: the project-check middleware answers 401 `AUTH_REQUIRED` without a session before reading the target, and 409 only for a project the caller may open |
| `MAKER_PO_AMOUNT_MISSING` | 200 (warnings) | メーカー発注書に金額が記載されていません。担当者に金額の入力を依頼してください | 拒否ではない。承認カードの `warnings[]`（現時点でサーバーは金額なしの承認を拒否しない） |
| `MAKER_PO_SNAPSHOT_DRIFTED` | 200 (warnings) | 発注書の作成後に明細または版が変わりました。承認すると最新の内容で確定します | 拒否ではない。承認カードの `warnings[]` |

## P1 P-4: self-verification

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `SELF_VERIFICATION_FORBIDDEN` | 403 | 自分で登録した証跡は自分で確認できません。代表者または別の担当者に確認を依頼してください | P-4: 担当者が自分で登録した証跡の確認（文書の確認・納品確認）。代表者は自分の証跡も確認できる（応答・監査に `selfVerification: true`）。担当者画面では自分の証跡の確認ボタンを出さない |

## P2: delivery dates / seven PO facts / maker master / language / design data

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `DELIVERY_DATE_INVALID` | 422 | 日付は「年-月-日」（例: 2026-12-01）の実在する日付で入力してください。変更する日付を 1 つ以上送ってください | P2 R30: PATCH /api/film-supply-orders/:orderId/delivery-dates と発注作成の `requestedDeliveryDate`・`plannedDeliveryDate`（`YYYY-MM-DD` / null で消去） |
| `SEVEN_PO_ORDER_FACTS_INVALID` | 422 | セブン化学発注書の数量（0より大きい数で、小数は3桁まで・単位と一緒に）または金額（小数は2桁まで・通貨と一緒に）を正しく入力してください | P2 R30: PUT /api/seven-purchase-orders/:poId/order-facts。数量は `orderedQuantity`+`orderedUnit`、金額は `totalAmount`+`currency` を組で（null の組で消去） |
| `SEVEN_PO_AMOUNT_ADMIN_ONLY` | 403 | セブン化学発注書の金額は代表者だけが入力できます | P2 R30: 担当者・閲覧・監査は金額を読まないので書かない。数量だけ送る |
| `MAKER_ACCOUNT_INVALID` | 422 | 製造先の名前（200 文字まで）を入力してください。取引先コードは 64 文字までです | P2 R33: POST /api/maker-accounts（代表者のみ） |
| `MAKER_ACCOUNT_NOT_FOUND` | 404 | 製造先が見つかりません | P2 R33: 製造先（取引先 役割 maker）が無い・無効 |
| `MAKER_ACCOUNT_DUPLICATE` | 409 | 同じ名前のメーカーがすでにあります（一覧に出ない、削除したメーカーもふくみます）。別の名前にしてください | P7 maker lifecycle: `PATCH /api/maker-accounts/:accountId/identity` で、同じ名前（`name`）のメーカーがすでにある。削除済み（一覧に出ない）のメーカーも数える（DB の一意 `accounts_active_role_name_unique` が削除済みの行もふくむため）。`field` は `name` |
| `MAKER_HAS_OPEN_PROJECTS` | 409 | 終わっていない案件があるため、このメーカーを使用停止にできません | P7 maker lifecycle: `PATCH /api/maker-accounts/:accountId/activation` で `isActive=false` のとき、対象メーカーの削除されていない `DRAFT` か `ACTIVE` の案件がある。`ARCHIVED` と論理削除された案件は数えない |
| `MAKER_RECIPIENT_ADDRESS_INVALID` | 422 | 宛先の表示名は 100 文字まで、既定・使用中は「はい」か「いいえ」で指定してください | P2 R33: 宛先の登録・変更（代表者のみ）。メール形式の誤りは既存 `RECIPIENT_ADDRESS_REQUIRED` / `RECIPIENT_ADDRESS_INVALID`、重複は 409 `DUPLICATE`（`field: email`） |
| `MAKER_RECIPIENT_ADDRESS_NOT_FOUND` | 404 | 宛先が見つかりません | P2 R33 |
| `MAKER_RECIPIENT_ADDRESS_UNAVAILABLE` | 422 | 選んだ送信先は使用できません（この案件の製造先の使用中の宛先ではありません）。送信先を選び直してください | P2 R33: メーカー発注書作成の `recipientAddressId` が、この案件の製造先の使用中の宛先ではない（または手入力の `recipientAddress` と違う）。候補は GET /api/projects/:projectId/maker-recipient-addresses |
| `DISPLAY_LANGUAGE_INVALID` | 422 | 表示言語は「日本語」「日本語＋韓国語（併記）」「韓国語（用語は日本語を併記）」から選んでください | P2 R29: PUT /api/me/preferences の `displayLanguage` は `ja` / `ja-ko` / `ko` / null |
| `ARTWORK_SUBMISSION_ORDER_REQUIRED` | 422 | デザイン入稿データは、セブン化学発注書が紐付いた発注を指定して登録してください | P2 R22: 書類種類 `artwork_submission` は `filmSupplyOrderId` 必須。セブン化学発注書はその発注のものを自動で使う（違う `sevenPurchaseOrderId` は拒否） |

## P2 review: idempotency outcomes, delivery-terms lock, read-only roles

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `IDEMPOTENCY_IN_PROGRESS` | 409 | 同じ送信をまだ処理しています。少し待ってから、同じ画面のままもう一度送信してください | P2 review M-2: 同じ `Idempotency-Key` の最初の送信が処理中。**キーを保ったまま**少し待って同じ内容を再送する（完了していれば最初の応答が再生される）。新しいキーで送り直さない |
| `IDEMPOTENCY_OUTCOME_UNKNOWN` | 409 | 前回の送信の結果を確認できませんでした。画面を再読み込みして、記録されたかどうかを確認してください | P2 review M-1/M-2: 同じキーの最初の送信の結果が分からない（処理中のプロセスが止まった・応答を保存できなかった）。書き込みは二度としない。画面を再読み込みして記録を確かめ、必要なら新しいキーで送る（そのキーは 24 時間この応答） |
| `DELIVERY_TERMS_LOCKED` | 409 | 代表承認済みのメーカー発注書があるため、納期・セブン化学発注書の数量は変更できません。変更する場合はメーカー発注書を取り消して作り直してください | P2 決定: 納期・セブン化学発注書の数量は代表承認でメーカー発注書に固定される。`makerPurchaseOrderId`（承認済みの発注書）。金額は対象外 |
| `READ_ONLY_ROLE` | 403 | 閲覧・監査の権限では案件を登録できません | P2 決定: 閲覧（viewer）と監査（auditor）は書き込みをしない。POST /api/projects |

## P4 server: approval facts (H4①), order-code numbering (H7②), evidence sender domain (N4), assignments (N1)

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `AMOUNT_REQUIRED` | 422 | 金額が入力されていないため代表承認できません。承認画面で金額を入力してから承認してください | P4 H4①: POST /api/maker-purchase-orders/:poId/ceo-approval。`missing: ["totalAmount", "requestedDeliveryDate"?]`（足りない項目すべて）。承認カード・代表の確認待ちの `blockers` にも同じコードが出る。金額は PATCH …/amounts（代表者）で入れる |
| `DELIVERY_DATE_REQUIRED` | 422 | 希望納期が記録されていないため代表承認できません。発注の「希望納期」を入力してから承認してください | P4 H4①: 同上。金額があり希望納期だけ無いとき。希望納期は PATCH /api/film-supply-orders/:orderId/delivery-dates |
| `IDEMPOTENCY_KEY_REQUIRED` | 400 | 発注コードを自動で付けるには送信の識別キーが必要です。画面を再読み込みしてからやり直してください | P4 H7②: 発注作成で `code` を空（省略・null・空白）にしたのに `Idempotency-Key` が無い。自動採番は `{案件コード}-FILM-{3桁}`、応答 `codeSource: "auto"` |
| `EVIDENCE_SENDER_DOMAIN_MISMATCH` | — | 承認証跡メールの差出人のドメインが、発行元として登録されている取引先のドメインと一致しません。発行元を確かめてから確認してください | P4 N4: **拒否ではない**（`senderDomainCheck.status = mismatch`）。**2026-11-23 決定 N4(b)**（`docs/reports/CEO_DECISIONS_20261123.md`）: この承認は自動で数えず、PDF と同じく代表の手動確認待ち（`evidenceIdentifierStatus = pending_manual_verification`、`countsTowardDualApproval = false`）。理由は承認記録の応答 `manualCheckReason`、承認ゲートの確認待ち `pendingManualVerifications[].manualCheckReason`、代表の承認箱の行 `reason` と `detail.manualCheckReason` に `{ code: EVIDENCE_SENDER_DOMAIN_MISMATCH, message: 差出人のドメインが登録先と違います }`。承認記録の応答 `warnings[]`、代表の確認待ち `detail.warnings[]` に `{ code, message, fromDomain, registeredDomain }`。比較結果は `senderDomainCheck`。P4 server2: 承認カード（GET /api/maker-purchase-orders/:poId/approval-card）の `approvals.designs[].organizations.{customer,seven}.evidence.warnings[]` にも同じ形で入る（`senderVerdict`・`declarationLine` 付き、表示のみ） |
| `EVIDENCE_SENDER_UNVERIFIABLE` | — | 承認証跡メールの差出人を確認できません（差出人がない・複数ある・読めない文字のドメイン）。発行元を確かめてから確認してください | P4 検収 L-1: **拒否ではなく警告**。`senderDomainCheck.status` が `from_missing`（From なし・ASCII でないドメイン＝同形異字の可能性）または `multiple_from`（From ヘッダー 2 つ以上・アドレス 2 つ以上）。IP リテラル（`a@[203.0.113.5]`）は `mismatch`。`not_email`（PDF・画像など）は警告なし。P4 server2: 承認カードの証跡ごとの `warnings[]` にも入る |
| `ASSIGNMENT_USER_REQUIRED` | 422 | 割り当てる利用者を選んでください | P4 N1: POST /api/projects/:projectId/assignments の `userId`（UUID）が無い・不正 |
| `ASSIGNMENT_USER_NOT_FOUND` | 422 | 割り当てる利用者が見つかりません（無効化された利用者は割り当てられません） | P4 N1: 存在しない・無効化済みの利用者 |
| `ASSIGNMENT_ROLE_NOT_ASSIGNABLE` | 422 | 代表者はすべての案件を開けるため、割り当ては不要です | P4 N1: 割り当てられるのは staff・viewer・auditor。`role` |
| `PROJECT_ASSIGNMENT_EXISTS` | 409 | この利用者はすでにこの案件に割り当てられています | P4 N1: `existing`（割り当ての表示形）。何も書かない |
| `PROJECT_ASSIGNMENT_NOT_FOUND` | 404 | この利用者はこの案件に割り当てられていません | P4 N1: DELETE /api/projects/:projectId/assignments/:userId |

P4 で既存コードに足した項目（コードは同じ）:
- `DOCUMENT_BINDING_CONFLICT`（422）: `existing: { documentId, orderId, orderCode, designKey, makerPurchaseOrderId }` — 同じ書類（案件・種類・発行元・ファイル名）が紐付いている発注とデザイン（N13）。
- `FILE_DOCUMENT_ORDER_MISMATCH`・`FILE_DOCUMENT_DESIGN_MISMATCH`（422）: `existing: { orderId, orderCode, designKey }`（N13）。
- `CEO_ONLY`（403）: P4 の割り当て API（GET/POST/DELETE …/assignments）でも返す。
- `CEO_ONLY`（403）: P4 server2 の GET /api/assignable-users（担当者の選択肢）でも返す。未ログインは 401 `AUTH_REQUIRED`。
- `PAYMENT_TERMS_LOCKED`: P4 server2 で GET /api/representative-queue の `blocked[]` が、行の PATCH が今通らないときに `paymentTermsEditable: false` と `paymentTermsLock: { code: "PAYMENT_TERMS_LOCKED", reason, message }` を持つ（拒否ではなく表示用。通るときは `true` と `null`）。
- `MAKER_PO_SNAPSHOT_CHANGED`（409）: P4 server2 review2 M-1 から、承認カードの `approvalSnapshotSha256` は**承認証跡の組**（デザイン×組織ごとの最新の承認イベント id・証跡版 id・証跡の SHA-256、固定順）も含む。カードを開いた後に承認・取消が記録されると、そのカードの値での代表承認（POST …/ceo-approval）と金額入力（PATCH …/amounts）は同じ 409 になる。カードを読み直して新しい値で送る。差出人の判定文言（`senderVerdict`・`declarationLine`）は含まない。コード・文言・形は変えていない。
- `Cache-Control: private, no-store`: P4 server2 review2 L-1 で承認カードと GET /api/me にも付けた（200・401・403 すべて）。
- `RECEIPT_ASSUMPTION_ACKNOWLEDGMENT_REQUIRED`（422）: P4 server2（web2a review M-2）から、POST /api/film-supply-orders/:orderId/receipt-assumption で `acknowledgeNoEvidence: true` が必要なのは**証跡なしの完了**（納品なし、または未確認の納品がある）のときだけ。すべての納品が確認済み（検証済みの受領証跡による納品確認）なら不要で、応答・監査は `closureBasis: "delivery_confirmations"`, `evidenceFreeAcknowledgment: false`。判定は注文行ロックの後の事実で行い、待っている間に納品が追加されると証跡なしに戻ってこのコードになる。コード・文言は変えていない。`RECEIPT_ASSUMPTION_NOTE_REQUIRED`・`RECEIPT_ASSUMPTION_ONLY_FROM_FILM_DELIVERED` は両方の完了で同じ。

## P5 int: 却下のあとの差し替え (R1), 取引先の連絡先 (R5)

| code | HTTP | message (ja) | 備考 |
|---|---|---|---|
| `APPROVAL_EVIDENCE_REJECTED` | — | 却下された承認証跡があります。別の承認書類で承認を記録し直してください | P5 R1: 拒否コードではなく、代表の承認箱 `blocked[]` の行（`kind = approval_evidence_rejected`）の `reason.code`。代表が手動確認で「却下」した承認証跡（その組織・版の最新イベント）を、担当者または代表が別の書類で記録し直すまで載る。`detail.rejection` に検証者・日時・理由。金額なし |
| `PARTNER_ACCOUNT_NOT_FOUND` | 404 | 取引先が見つかりません | P5 R5: `PATCH /api/partner-accounts/:accountId/contact-email` の対象が顧客・セブン化学の有効な取引先でない（削除済み・メーカーなど） |
| `PARTNER_CONTACT_EMAIL_INVALID` | 422 | 連絡先はメールアドレスの形式で入力してください（例: approvals@customer.example.jp） | P5 R5: `contactEmail` がない、またはメールアドレスの形式でない。消すときは `null`（空文字も消去として扱う） |
| `PARTNER_ACCOUNT_INVALID` | 422 | 顧客の名前（200 文字まで）を入力してください。取引先コードは 64 文字までです | P7: `POST /api/partner-accounts` と `PATCH …/identity` の `name`（空・200 文字超・制御文字）または `externalCode`（64 文字超）が不正。`PATCH …/activation` の `isActive` が boolean でないときも同じコード。`field` に項目名が入る |
| `PARTNER_PROFILE_INVALID` | 422 | 郵便番号は 7 桁の数字、電話番号は数字とハイフン、住所は 300 文字まで（改行・タブは空白に直す。他の制御文字は不可）で入力してください | P7: 郵便番号（`NNN-NNNN`。ハイフンなし・全角・〒は正規化）、住所（300 文字まで。改行・タブは空白に正規化し、他の制御文字は不可）、電話番号（数字 6〜15 桁）の形式違反。`PATCH …/profile` で 3 項目のどれも指定がないときも同じコード。`field` に項目名が入る。入力値は応答に含めない。p8/small Q6: メーカーの `POST /api/maker-accounts`・`PATCH /api/maker-accounts/:accountId/profile` も同じ形・同じコード |
| `PARTNER_ACCOUNT_DUPLICATE` | 409 | 同じ名前の顧客、または同じ取引先コードがすでに登録されています。一覧で確認してください | P7: 同じ名前の顧客、または同じ `externalCode` がすでにある。`field` は `name` か `externalCode`。p7/seven: `POST /api/partner-accounts/seven` では `field: "name"` = 削除したセブン化学と同じ名前（生きている物は `SEVEN_ACCOUNT_EXISTS`）。web の登録の欄は辞書の文の代わりに「削除されています」の文（ja/ko）を出す |
| `SEVEN_ACCOUNT_EXISTS` | 409 | セブン化学はすでに登録されています。2 つめは登録できません | p7/seven: `POST /api/partner-accounts/seven` で、削除されていないセブン化学の行（使用中・停止中とも）がすでにある |
| `PARTNER_HAS_OPEN_PROJECTS` | 409 | 終わっていない案件があるため、この顧客を使用停止にできません | P7 partner lifecycle: `PATCH /api/partner-accounts/:accountId/activation` で `isActive=false` のとき、対象顧客の削除されていない `DRAFT` か `ACTIVE` 案件が1件でもある。`ARCHIVED` は終了扱い。終わっていない案件の定義は「`projects.deleted_at` が null かつ `projects.status` が `ARCHIVED` 以外」 |

## P5 int round 2: 却下の確定 (L-1), 置き換え済みの承認 (L-2)

| code | HTTP | message (ja) | 備考 |
|---|---|---|---|
| `EVIDENCE_ALREADY_REJECTED` | 422 | この承認証跡はすでに却下されています。却下を確認に変えることはできません。別の承認書類で承認を記録し直してください | P5 round 2（検収 L-1）: `POST /api/artwork-approval-events/:eventId/verification` の `result=confirmed` が、最新の手動確認が `rejected` のイベントに来たとき。同じ書類での「確認」への反転は不可（再度の「却下」は可）。行ロック内でも再判定する |
| `EVIDENCE_VERIFICATION_TARGET_SUPERSEDED` | 422 | この承認はすでに新しい承認に置き換えられているため、確認を記録できません。最新の承認を確認してください | P5 round 2（検収 L-2）: 対象がその組織の、そのデザインの現在の版の最新イベントでない（新しい承認・取消で置き換え済み） |

- P5 round 2（検収 H-1）: `EVIDENCE_SENDER_UNVERIFIABLE` は、取引先に登録連絡先があるときは警告だけでなく**手動確認待ちの理由**にもなる（`manualCheckReason = { code: EVIDENCE_SENDER_UNVERIFIABLE, message: 差出人を確認できません（差出人がない・複数ある・読めない文字のドメイン） }`、`countsTowardDualApproval = false`）。判定は許可リスト方式: 登録連絡先がある取引先では、From がちょうど1つでそのドメイン（小文字化・末尾の点を除く）が登録ドメインと**完全一致**するときだけ自動で数える。サブドメインも手動確認（`mismatch`）。キリル文字・全角＠は正規化しない。
- P5 round 2（検収 H-2）: 却下の理由（`reasonNote`）は代表（admin）の応答にだけ入る。staff・viewer・auditor の応答（承認ゲートの `manualVerification`、監査履歴の `basis`）にはキー自体がない。画面は固定文「却下されました。理由は代表にご確認ください」。

## P5 int round 3: メールでない承認証跡 (再検収 H-R2-1)

| code | HTTP | message (ja) | 備考 |
|---|---|---|---|
| `EVIDENCE_NOT_A_MAIL` | — | メールとして確認できないため、代表の確認が必要です | P5 round 3: 拒否コードではなく、手動確認待ちの**理由**（承認記録の応答 `manualCheckReason`、承認ゲート `pendingManualVerifications[].manualCheckReason`、承認箱の行 `reason`）。発行組織に登録連絡先があり、承認証跡が読めるメールでない（`senderDomainCheck.status = not_email`: ヘッダーのない本文だけの .txt、`> ` で引用した転送文、PDF・画像など）とき。識別子の部分一致（`verified_in_document`）があっても自動では数えない（`countsTowardDualApproval = false`）。登録連絡先がない取引先は従来どおり |

- P5 round 3 の判定（許可リスト）: 登録連絡先がある取引先では「読めるメールで、From がちょうど1つ、そのドメインが登録ドメインと完全一致（`match`）」のときだけ自動で数える。それ以外（`mismatch`・`from_missing`・`multiple_from`・`not_email`）はすべて代表の手動確認。

## P7 users: representative-only user management

Routes (admin only):
- `GET /api/users` — login name, display name, role, active state, assignment count. `Cache-Control: private, no-store`.
- `POST /api/users` — `{ username, displayName, role }`; `role` is staff/viewer/auditor. Returns `user` and `initialPassword` once with `Cache-Control: private, no-store`. An `Idempotency-Key` is refused so the secret cannot be stored/replayed.
- `POST /api/users/:userId/deactivate` — revokes every live session and keeps historical records and assignments.
- `POST /api/users/:userId/resume`
- `POST /api/users/:userId/password-reset` — returns `oneTimePassword` once with no-store, revokes every live session. An `Idempotency-Key` is refused.
- `PATCH /api/users/:userId/role` — between staff/viewer/auditor. Every request re-reads the role and assignments from DB.

Targets that are admin, self-deactivation, and physical deletion are not supported.

| code | HTTP | 意味（サーバー既定の日本語文） | 追加項目・画面での扱い |
|---|---|---|---|
| `USER_NOT_FOUND` | 404 | 利用者が見つかりません | 停止済み・再開済み・パスワード出しなおし・役割変更の対象が有効な staff/viewer/auditor でない |
| `USER_LOGIN_NAME_EXISTS` | 409 | このログイン名はすでに使われています。別のログイン名を入力してください | 大文字・小文字を区別しないで同じとみなす。`POST /api/users` |
| `USER_ONE_TIME_KEY_FORBIDDEN` | 400 | はじめのパスワードは一度だけ表示します。画面からもう一度新しい操作として送ってください | `POST /api/users`・`POST /api/users/:userId/password-reset`・`POST /api/me/password`・`POST /api/me/password/confirm`（p7/seven）に `Idempotency-Key` を付けた |
| `CURRENT_PASSWORD_REQUIRED` | 422 | いまのパスワードを入力してください | p7/seven: `POST /api/me/password` の `currentPassword` が無い・空・文字列でない・1024 文字より長い（`field: currentPassword`） |
| `CURRENT_PASSWORD_INCORRECT` | 422 | いまのパスワードが正しくありません | p7/seven: `POST /api/me/password` のいまのパスワードがちがう。ログインのロックと同じく `LOGIN_FAILED` 1 件に数える（5 件で `LOGIN_TEMPORARILY_LOCKED` 429） |
| `NEW_PASSWORD_MISMATCH` | 422 | 打ちこんだ新しいパスワードが、表示したものと合いません。パスワードはまだ変わっていません | p7/seven fix1: `POST /api/me/password/confirm` で打ち返した新しいパスワードが、1 段めで見せたものとちがう（`field: newPassword`）。ロックには数えない |
| `PASSWORD_CHANGE_TICKET_INVALID` | 409 | この切りかえは使えません。パスワードがこの間に別の操作で変わったか、切りかえの期限が切れました | p7/seven fix1: `POST /api/me/password/confirm` の `confirmToken` が、いまのパスワードのハッシュで確かめられない（別のタブの切りかえ・出しなおしで先に変わった、形がちがう）か、10 分の期限が切れた（`reason: changed_or_invalid` / `expired`、`field: confirmToken`） |
| `USER_ADMIN_TARGET_FORBIDDEN` | 422 | 代表者の停止・役割変更はこの画面では行えません | 対象が admin。admin の追加・昇格・降格の道は P7 では作らない |
| `USER_SELF_DEACTIVATION_FORBIDDEN` | 422 | 自分自身は停止できません | 呼び出した代表が自分を `deactivate` しようとした |
| `USER_INACTIVE` | 422 | 停止中の利用者は、再開してからパスワードを出しなおせます | 停止中の対象に対する `password-reset` |
| `USER_ROLE_UNCHANGED` | 422 | 選んだ役割は、いまの役割と同じです | 役割変更で前後が同じ |
