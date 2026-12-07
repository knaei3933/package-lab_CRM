# 代表決定記録 — 2026-12-07

この記録は、2026-12-06 の 24 の問い（`demo-eml/p8-decisions/DECISIONS.md`）への代表の答え「おすすめどおり」のうち、記録だけで終わる Q2・Q3・Q8 をまとめる（指揮者経由）。2026-11-23 の記録（`CEO_DECISIONS_20261123.md`）に続く。金額・実名・認証情報は書かない。ほかの問い（Q1・Q4〜Q7・Q9〜Q24）は、作業や別の承認がいるので、ここには書かない。

## 決定一覧

| Q-ID / 主題 | 決定 | 実装・運用上の意味 |
|---|---|---|
| Q2 (a) / 仮のきまりを正式に | 下の「Q2 の内訳」の各項目を、**いまの動きのまま**正式の決定にする。K14 は保留。 | コードは変えない。各項目の根拠の場所は内訳の表にある。 |
| Q2 / K14（保留） | DB を本番に向ける道具（`scripts/bootstrap-admin.ts` の `--confirm-database`）が、名前だけでなく接続先（host:port）まで確かめるかは、**Q11 の本番の日の通しの練習の結果を見てから決める**。 | いまは名前だけを確かめる。決まるまで変えない。 |
| Q3 (a)-1 / フィルムの納品 0 件を断る（Y2 の (a)） | 納品の行が 0 件の発注は「納品済み」にしない。p7 で入れた形のまま、代表の決定とする。すでに「0 件のまま納品済み」になっている古いデータを代表の承認箱に出す仕組み（Y2 の (b)）は作らない。 | `apps/api/src/app.ts` の状態変更で、`FILM_DELIVERED` へ進める前に `film_deliveries` の行を 1 件読み、無ければ 409 `DELIVERY_ROWS_REQUIRED`（「納品の記録がないため「納品済み」にできません…」）。本番のデータは移行前なので、古い 0 件の納品は無い前提。移行のときに 0 件の納品済みが見つかったら、そのときに代表へ上げる。 |
| Q3 (a)-2 / 同じ承認メール（.eml）の共用の例外（§1 #11） | ふだんは、承認証跡の出し手は承認する組織（顧客・セブン化学）と同じでなければならず、1 つの証跡を両方の組織の承認に使わない（P0 の P-1）。その例外として、記録する人が**理由を書いて共用を申告したときだけ**、同じ証跡を両方の組織の承認に使えることを、いまの形のまま代表の決定とする。申告した承認は、いつも代表の手動確認を待つ。 | 申告は承認の記録の `sharedEvidence: true` と `sharedEvidenceReason`（監査の行には `sharedEvidenceException: { reason }`）。理由が無い・長すぎる・形が違うときは 422 `SHARED_EVIDENCE_REASON_REQUIRED`・`SHARED_EVIDENCE_REASON_TOO_LONG`・`SHARED_EVIDENCE_FLAG_INVALID`。申告の無い、他方の組織がもう使った同じ中身の証跡は手動確認待ち、出し手が違う証跡は算入しない（`apps/api/src/app.ts` の `sameContentEventId`・`issuerBlocked` の判定）。web は `apps/web/src/app/actions.ts` から同じ項目を送る。 |
| Q8 (a) / バックアップの頻度・失敗の知らせ・復元の練習（K19 の一部） | バックアップは毎日 2 時。失敗の知らせは当面、**毎朝の人の目での確認だけ**（メール・チャットの自動の知らせは作らない）。復元の練習は月 1 回。 | 手順書 `ops/BACKUP_RESTORE_OPERATIONS.md` §2 の「失敗の知らせと毎朝の確認」に手順を書いた。`BACKUP_ALERT_CMD`・`BACKUP_HEALTH_ALERT_CMD` は設定しない（`ops/kanei-backup.env.example` ではコメントにした）。`kanei-backup-failure.service` の橋も置かない。timer は変えない（`kanei-backup.timer` 02:00、`kanei-restore-drill.timer` 毎月第 1 土曜 03:00、`kanei-backup-health.timer` 08:00）。保存先と RPO（K19 の残り）はこの決定に入らない。メールやチャットで知らせたくなったら、宛先・URL の秘密の置き場所を先に決める（Q8 の (b)(c)）。 |

## Q2 の内訳

| 番号 | 主題 | いまの動き（正式の決定） | 根拠の場所 |
|---|---|---|---|
| K1 | 発注の記録の一覧（`/records`）の上限 | 1 種類 2000 件まで、古い順。超えた種類は応答の `truncated` に名前を出す。 | `apps/api/src/records-routes.ts` の `RECORDS_PER_TYPE_LIMIT = 2000` と `asc(createdAt)` |
| K2 | 検索の「次のページ」の目印（cursor）の署名 | 署名はつけない。目印は検索・並び・止めた行の選び方に指紋で結びつけ、ほかの目印は 400 で断る（見える範囲は広がらない）。 | `apps/api/src/partner-cursor.ts`・`apps/api/src/audit-cursor.ts` |
| K3・K4 | 古い発注の「保留」の時刻 | その状態に入った監査の行が無い古い発注は、**時刻を出さない**（問いの表の「最後に更新した時刻で代わりに出す」は、いまの動きと違う。`updated_at` を代わりに使うのは p7/search でやめた）。記録の一覧（`/records`）は `occurredAt: null`・人なし、代表の承認箱は `waitingSince: null` で、ホームの「…から」を出さない。監査の行があれば、その時刻（保留の解除・再開で戻った発注は、戻した行の時刻）を出す。 | `apps/api/src/records-routes.ts` の例外状態の遷移の記録、`apps/api/src/app.ts` の承認箱の `waitingSince`（`enteredAt`・`readySince`）、`apps/web/src/screens/HomeScreen.tsx` |
| K5〜K7 | CSV の書き出し | 1 回 10000 行まで（こえたら 422 `EXPORT_TOO_LARGE`、切らない）。同時は 1 人 1 本・全体 3 本（こえたら 429）。止まった相手は 300 秒で切る（全体の上限 15 分）。時刻は世界時（UTC、`toISOString`）。ファイル名の日付も UTC。 | `apps/api/src/csv.ts` の `DEFAULT_EXPORT_MAX_ROWS`、`apps/api/src/export-routes.ts` の `MAX_EXPORTS_PER_USER`・`MAX_CONCURRENT_EXPORTS`・`DEFAULT_SNAPSHOT_IDLE_TIMEOUT_MS`・`stamp()` |
| K9 | 入金確認で「見つからない」と「権限が無い」 | **分ける**（問いの表の「分けない」は、いまの動きと違う）。無い・消した発注は 404 `FILM_SUPPLY_ORDER_NOT_FOUND`、割り当ての無い人は 403 `FORBIDDEN`。監査履歴の入金確認の行は、ほかの承認の記録と同じ見える範囲。 | `apps/api/src/app.ts` の `POST /api/film-supply-orders/:orderId/payment-confirmation` |
| K11 | 断った操作（400 番台）を監査の記録に残すか | 一般の 400 番台の断りは残さない。ただし**ログインの失敗だけは `LOGIN_FAILED` として残す**（ログインのロックに使うため。問いの表の「残さない」は、この例外を書いていない）。 | `apps/api/src/app.ts` の `action: 'LOGIN_FAILED'`（2 か所） |
| K12 | ログアウトで、ほかの端末もまとめてログアウトさせるか | **させる**（問いの表の「その端末だけ」は、いまの動きと違う）。ログアウトは、その人の失効していないセッションを全部失効させる。 | `apps/api/src/app.ts` の `POST /api/auth/logout`（`sessions.userId = user.id` の全行に `revokedAt`） |
| K15 | 数量の確かめを画面と API の両方でするか | 両方でする。どちらも `@kanei/core` の同じきまり（0 より大きく、小数 3 けたまで）を使う。 | `packages/core/src/units.ts` の `validateQuantity`、`apps/web/src/lib/form-validation.ts` の `parseQuantityText` |
| K16 | 長すぎる文字の DB のエラー（22001） | いまは届かない（入力の確かめが先に長さで断る）。届いたときは一般の 500 `INTERNAL_ERROR` で返し、`DB_INPUT_REJECTED` にはしない（問いの表の「一般の『入力を受けつけられません』で返す」は、いまの動きと違う）。`varchar(n)` の列を足すときに見なおす。 | `apps/api/src/app.ts` の `DB_INPUT_SQLSTATES`（22001 を含まない）、`tests/p7-textguard-inputs.test.ts` の `['22001', 500, 'INTERNAL_ERROR']` |
| D27 の残り | 試験用のパスワードの書き方 | いまの書き方のまま。 | `tests/` |

## 実装状態の要点

- コードは変えていない（ブランチ `p8/decisions-docs`、土台 `218d661f`）。変えたのは、この記録と、バックアップの手順書・例の設定・本番の手順書の「知らせ先」の書き方だけ。
- K3・K4・K9・K11・K12・K16 は、問いの表の書き方がいまの動きと違っていた。Q2 (a) は「いまの動きのまま」なので、この記録はいまの動き（コード）の方を正式とする。表の書き方の方にしたいときは、項目ごとに別の作業（S）と承認がいる。
