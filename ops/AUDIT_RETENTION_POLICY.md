# 監査の記録を残す方針（audit_events）

代表の決定（2026-12-06、`DECISIONS.md` Q14 (a)、#9）: **監査の記録は、当面すべて残す。最低 1 年は残す。** 消す仕組みは作らない。

## 1. 方針

| 項目 | 決め |
| --- | --- |
| 対象 | `audit_events` の全行。ログイン失敗（`LOGIN_FAILED`）・一時ロック（`LOGIN_TEMPORARILY_LOCKED`）・ロック解除（`LOGIN_GUARD_RESET`）、取引先・メーカー・案件・発注・書類・承認・CSV の書き出しなど、すべての操作の記録 |
| 残す期間 | **最低 1 年**（記録の `occurred_at` から数える）。1 年をすぎても、いまは消さない（当面は全部残す） |
| 消すこと | しない。消す・まとめる・別の場所へ移す仕組みは作らない。1 年より前の記録を消すかどうかは、記録の量と監査の方針を見て、代表があらためて決める（Q14 (b)。仕組みを作ると DB の変更が要るおそれがある） |
| 書きかえ | しない。記録は追記だけ（下の 2） |

わけ: いまの記録の量は小さい。消す仕組みは監査の方針にかかわり、まちがえると取りかえせない（消した記録はもどらない）。

## 2. いまの仕組み（この方針が守られるわけ）

- アプリ（`apps/api`）は `audit_events` に行を足すだけで、書きかえ・削除の道は無い（`tests/p8-small-audit-retention.test.ts` が、アプリ・スクリプトに削除・書きかえの文が無いことを見る）。
- DB の trigger が、行の書きかえと削除をことわる: `audit_events_no_update`・`audit_events_no_delete`（`packages/db/drizzle/0001_audit_immutability.sql`、`audit_events are append-only`）。復元の確かめ（`scripts/restore-verification.mjs`）は、戻した DB にこの 2 つがあることを合格の条件にしている。
- 注意: 行の trigger は `TRUNCATE` と `DROP` を止めない。本番（NAS）の DB では、`audit_events` に `TRUNCATE`・`DROP`・trigger の無効化（`ALTER TABLE … DISABLE TRIGGER`）をしない。どうしても要るときは代表の承認を先にとる（DB の持ち主の権限で、だれでもできてしまうため）。
- 試験は試験用の DB（`kanei_crm_mvp_test`・スクラッチ DB）でだけ `audit_events` を空にする。デモ・本番の DB には向けない。

## 3. バックアップとの関係

- 夜のバックアップ（`scripts/backup-kanei.sh`）は `audit_events` をふくむ DB 全体を取る。バックアップの集合そのものは `ops/BACKUP_RESTORE_OPERATIONS.md` §7 の retention（日次・週次の数）で古い物から消える。**DB の中の監査の記録は、この retention では消えない**（消えるのはバックアップの古い写しだけ）。
- 戻したとき（§12）も、監査の記録は書きかえない。セッションを切るのは `sessions` の表だけ。

## 4. 見なおすとき

- 記録の量を見る（あて先の DB 名を確かめ、代表の承認のある DB でだけ、読むだけ）: `select count(*), min(occurred_at), pg_size_pretty(pg_total_relation_size('audit_events')) from audit_events;`
- 量が問題になったら、消す前に (1) 何年残すか、(2) 消す前に別の場所へ写して残すか、(3) 消すことそのものを監査の記録に残す方法、を代表が決める。そのときは DB の変更（trigger・権限）の検討もふくめ、別の作業として出す。
