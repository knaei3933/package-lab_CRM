# Kanei CRM バックアップ・復元運用（定義と手順）

この文書は定義と手順だけを扱う。ここにあるコマンドをその場で実行・有効化することは、別の代表者の承認が先である。本タスクでは systemd・cron・NAS・本番 DB を一切変更していない。

## 1. 方式の選択理由

systemd timer を採用した。理由:

- `docker-compose.prod.yml` は API/Web/Caddy の本番構成であり、バックアップ用の鍵・独立宛先・検証用 DB をコンテナに追加すると権限境界が広くなる。
- systemd の unit は OS のユーザー・読み書き範囲・一時領域分離を明示でき、`Persistent=true` で停止中の取りこぼしを実行時に回収できる。
- cron は環境変数・状態分離・hardening の表現が弱く、失敗時の unit 状態と journal の対応も取りにくい。

NAS 上で Docker を使う場合でも、バックアップは host 側の systemd で動かし、Postgres・文書・鍵・保存先を mount して参照する。バックアップ専用コンテナはこの定義では作らない。

## 2. 設定

`ops/kanei-backup.env.example` を `/etc/kanei/backup.env` など root 0600 の環境ファイルへ写し、すべての `<...>` を実値へ置き換える。実値はリポジトリへ書かない。必須:

- `DATABASE_URL`: 論理 dump 対象。
- `DOCUMENT_STORAGE_DIR`: 非公開文書ルート。
- `BACKUP_ROOT`: 一次保存先。
- `BACKUP_SECONDARY_ROOT`: 独立した二次保存先。実在のホスト名・認証情報はリポジトリに書かず、NAS/SMB/NFS などを事前に mount したローカルパスとして与える。
- `BACKUP_GPG_PUBLIC_KEY`: 暗号化用公開鍵。
- `BACKUP_GPG_HOMEDIR`: 復元証明用 keyring（秘密鍵あり）。0700 にする。
- `BACKUP_VERIFY_DATABASE_URL`: `kanei_backup_verify_<suffix>` という名前の_scratch_ DB。毎回 `DROP --force` と `CREATE` を繰り返す。

省略時の運用値:

| 項目 | 初期値 |
|---|---|
| バックアップ | 毎日 02:00 |
| 復元訓練 | 毎月第 1 土曜 03:00 |
| 日次世代の保持 | 7 世代 |
| 週次世代の保持 | 4 週分 |
| 完全に古い暗号物の削除 | 35 日経過後、ただし保持ルール優先 |
| 空き容量下限 | 両宛先それぞれ 1024 MB |
| 異常判定 | 最後の完全成功から 26 時間超 |

頻度・保持数・宛先・通知は環境変数で変える。RPO は代表者の決めごとであるため、26 時間は「毎日 + 2 時間の猶予」にすぎない。

## 3. systemd unit の導入手順（承認後）

1. リポジトリを `/opt/kanei-crm` に配置し、`scripts/` と `ops/` を同じツリーに置く。
2. 操作ユーザーを作り、`DATABASE_URL` に対応する Postgres 接続、文書、一次/二次保存先、鍵 ring への最小権限を与える。
3. `/etc/kanei/backup.env` を root 0600 で作る。
4. `ops/systemd/kanei-backup.service` の `ReadWritePaths` を実設定に合わせて狭める。既定の `/var/lib/kanei` は例である。
5. unit と timer を `/etc/systemd/system/` に copy する。
   ```
   sudo cp ops/systemd/kanei-backup.{service,timer} /etc/systemd/system/
   sudo cp ops/systemd/kanei-backup-health.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now kanei-backup.timer kanei-backup-health.timer
   ```
6. 最初の 1 回は `sudo systemctl start kanei-backup.service` で手動確認する。
7. 状態は `systemctl status kanei-backup.service`、`journalctl -u kanei-backup.service`、`${BACKUP_STATE_DIR}/last-success.json`、`${BACKUP_STATE_DIR}/last-health.json` で見る。

## 4. systemd unit の外す手順

```
sudo systemctl disable --now kanei-backup.timer kanei-backup-health.timer
sudo systemctl disable --now kanei-restore-drill.timer
sudo systemctl stop kanei-backup.service kanei-backup-health.service kanei-restore-drill.service
sudo rm /etc/systemd/system/kanei-backup.timer /etc/systemd/system/kanei-backup.service
sudo rm /etc/systemd/system/kanei-backup-health.timer /etc/systemd/system/kanei-backup-health.service
sudo rm /etc/systemd/system/kanei-restore-drill.timer /etc/systemd/system/kanei-restore-drill.service
sudo systemctl daemon-reload
sudo systemctl reset-failed
```

環境ファイル・鍵・バックアップ物はこの手順では消さない。鍵の廃棄は `ops/BACKUP_KEY_CUSTODY.md` の記録と承認を先にする。

## 5. 成功・失敗と二次保存

`backup-kanei.sh` の順序は:

1. lock、必須設定、鍵 ring、空き容量、宛先の確認。
2. DB を custom-format `pg_dump` で stream し、GPG 公開鍵で暗号化。
3. 文書 tar を stream し、暗号化。平文の dump/tar はディスクに残さない。
4. 新しい暗号物を、分離 scratch DB に実際に `pg_restore` し、表ごとの行数、文書 SHA-256、audit の append-only トリガ、アプリの `schema-preflight` を確認。
5. 二次保存先に `.partial` で書き、三つの暗号物の SHA-256 を一致確認。
6. 一致後に primary に publish し、secondary を rename。この時点以降のみ `last-success.json` を書く。
7. 検証済み現行を除外して retention を dry-run 計算し、上限つきで削除。
8. 成功通知。

失敗では、この実行の final 名・partial 名だけを掃除し、`last-attempt.json` に `status: failed` を書く。古い `last-success.json` は消さない。それは「前回成功」として有益だが、`backup-health-check.sh` が年齢で異常化する。通知コマンドは stdin に subject と body を受け取る実行可能コマンドで指定する。未設定なら状態ファイルと journal/log のみ。

二次宛先が mount 切れ・書き込み不可・hash 不一致のときは失敗扱いになり、成功印は書かれない。

## 6. 点検

```
BACKUP_ROOT=/... BACKUP_STATE_DIR=/... BACKUP_MAX_AGE_HOURS=26 \
  /opt/kanei-crm/scripts/backup-health-check.sh
```

`last-success.json` の年齢、primary/secondary 三暗号物の hash、復元証明レポートの `passed` を確認する。健康状態は `last-health.json` に記録する。timer は毎日 08:00 に実行する定義だけを提供する。

## 7. retention

`prune-kanei-backups.sh` は既定が dry-run。削除には次をすべて要求する:

- 現行 timestamp の `last-success.json` が `verified: true` かつ `secondary_copied: true`。
- primary 三暗号物の hash が state と一致。
- `.verified` 復元レポートが `passed: true`。
- 現行 timestamp を削除対象に含めない。
- 1 回の削除数が `BACKUP_PRUNE_MAX_DELETE`（初期 100）以下。
- 日次 0・週次 0 という全消し設定を拒否。

新しいバックアップの復元証明が失敗したら publish 前に終了するため、retention は動かない。不完全な古い集合は候補から除外し、意図しない部分削除をしない。

計画だけ:
```
BACKUP_ROOT=/... BACKUP_STATE_DIR=/... \
  /opt/kanei-crm/scripts/prune-kanei-backups.sh --execute --timestamp 20261125020000
```
ただし最初に引数なしで計画を必ず読む。`--execute` は state が現行の証明を満たすときのみ使う。

## 8. 復元訓練

本物のバックアップを、本番 DB とは別の Postgres と一時文書フォルダへ戻す。目的 DB 名は必ず `kanei_restore_drill_<suffix>` にする。

1. 空の drill DB を作る。`restore-verification.sh` 自身も空チェックと protected-name ガードを持つ。
2. `RESTORE_DATABASE_URL` を libpq に展開し、`PGDATABASE` を drill DB にする。
3. 既存バックアップを使う訓練:
   ```
   RESTORE_DATABASE_URL=... \
   RESTORE_TARGET_DB=kanei_restore_drill_20261205 \
   RESTORE_CONFIRM_TOKEN=kanei-restore-confirm-20261119 \
   BACKUP_DATABASE_GPG=/.../kanei-database-....dump.gpg \
   BACKUP_DOCUMENTS_GPG=/.../kanei-documents-....tar.gpg \
   RESTORE_GPG_HOMEDIR=/... \
   RESTORED_STORAGE_DIR=$(mktemp -d) \
   RESTORE_SOURCE_STORAGE_DIR=/var/lib/kanei/documents \
   DRILL_REPORT=/var/lib/kanei/backup-state/drill-20261205.json \
   /opt/kanei-crm/scripts/run-restore-drill.sh
   ```
   （実際の URL は環境ファイルから source し、コマンド履歴に貼らない。）
4. `drill DB` と一時文書フォルダを訓練終了後に DROP/削除する。時間・行数・hash 数はレポートに残る。
5. 本番規模に近づけるには、まず drill DB を migrate してから `scripts/create-synthetic-restore-data.mjs` を使う。`--projects --documents-per-project --bytes` で大きさを決め、文書を一時 source root に作る。その集合を `backup-kanei.sh` で暗号化し、上記訓練を走らせる。
6. レポートの `rto_seconds` は実行機械の参考値である。本番 NAS の値としては報告しない。本番値を出すには、本番同等の CPU・I/O・データ量・ネットワーク分離で別の承認付き訓練が必要である。

`schema-preflight` は API の実装関数 `checkSchemaPreflight` を経由して確認する。表ごとの正確な行数と文書 hash も `DRILL_REPORT` に記録する。

## 9. 失敗入れこみ訓練

承認後に最低でも次を試し、各回で非 0 終了・失敗状態・新規成功印なしを確認する:

- `pg_dump` 失敗（`PG_DUMP_CMD` を失敗 wrapper にして試験）。
- 鍵の不一致（別 keyring や壊れた暗号物で復元を拒否）。
- 文書/DB アーカイブの破損・途中切れ。
- 二次保存先の書き込み拒否。
- `BACKUP_DF_CMD` wrapper による空き不足の模擬。
- 同時実行で flock により後着が失敗する。

自動テストも同じ結果を検査する。ただし通知先・本番 NAS・本番 DB は使わない。

## 10. CI

CI は重い依存を追加せず、既存の vitest PostgreSQL job 内で shell 構文・unit 定義・運用契約を検査する。systemd unit のインストールや timer 有効化は行わない。
