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
- `BACKUP_GPG_HOMEDIR`: 復元証明用 keyring（秘密鍵あり）。0700 にする。検証 DB にさわる前に、短い文を `BACKUP_GPG_PUBLIC_KEY` で暗号化し、この keyring で復号する往復を 1 回する（ファイルには書かない）。秘密鍵がない keyring は `verification keyring has no secret key`、公開鍵に使える暗号の鍵がない（署名だけ・期限切れ・失効）ときは `BACKUP_GPG_PUBLIC_KEY cannot encrypt a test message (…)`、復号できない（暗号の副鍵の秘密がない・別の鍵・パスフレーズつき）ときは `verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY` で、どれも終了コード 2・失敗の記録と通知で止まる。
- `BACKUP_VERIFY_DATABASE_URL`: `kanei_backup_verify_<suffix>` という名前の_scratch_ DB。毎回 `DROP --force` と `CREATE` を繰り返す。
  - この URL のユーザーには **`CREATEDB` の権限が要る**（`BACKUP_VERIFY_ADMIN_DATABASE`、既定 `postgres` につないで `dropdb`・`createdb` する）。権限が無いと、毎回 `could not reset isolated restore verification database` か `could not create isolated restore verification database`・終了 2 で止まり、新しい成功の印は出ない。本番の前に、このユーザーで `kanei_backup_verify_*` を 1 つ作って消せることを確かめる。

省略時の運用値:

| 項目 | 初期値 |
|---|---|
| バックアップ | 毎日 02:00（代表決定 2026-12-07 Q8） |
| 復元訓練 | 毎月第 1 土曜 03:00（月 1 回。代表決定 2026-12-07 Q8） |
| 日次世代の保持 | 7 世代 |
| 週次世代の保持 | 4 週分 |
| 完全に古い暗号物の削除 | 35 日経過後、ただし保持ルール優先 |
| 空き容量下限 | 一次・二次・work `TMPDIR` それぞれ 1024 MB |
| 異常判定 | 最後の完全成功から 26 時間超 |

頻度・保持数・宛先・通知は環境変数で変える。RPO は代表者の決めごとであるため、26 時間は「毎日 + 2 時間の猶予」にすぎない。

### 2a. 失敗の知らせと毎朝の確認（代表決定 2026-12-07 Q8）

決定の記録は `docs/reports/CEO_DECISIONS_20261207.md`。失敗の知らせは当面、**毎朝の人の目での確認だけ**にする。

- `BACKUP_ALERT_CMD`・`BACKUP_HEALTH_ALERT_CMD` は設定しない（`ops/kanei-backup.env.example` ではコメントのまま）。未設定のときは、結果は状態ファイルと journal にだけ残る（§5）。
- `kanei-backup-failure.service` の `ExecStart` の橋（§11 の placeholder）は置かない。
- 確認する人は、毎朝、点検の timer（08:00）が走ったあとに、次を見る。どれか 1 つでも合わなければ、その日のうちに原因を調べる。
  1. `systemctl status kanei-backup.service kanei-backup-health.service` で、どちらも前回の終わりが失敗（`failed`）でない。
  2. `${BACKUP_STATE_DIR}/last-health.json` の `passed` が `true`、`problems` が空、`checked_at` がその日の朝の点検の時刻（UTC の ISO 形式で書かれるので、日本時間に直して見る）。
  3. `${BACKUP_STATE_DIR}/last-attempt.json` の `status` が `failed`・`retention_cleanup_failed`・`publication_cleanup_failed` でない。
- 復元訓練（月 1 回）の日は、あわせて `DRILL_REPORT` が `passed: true` であることを見る（§8）。
- メール・チャットで知らせるようにするのは、宛先・URL の秘密の置き場所を決めてから（Q8 の (b)(c)、別の承認）。保存先と RPO は、この決定では決まっていない（K19 の残り）。

## 3. systemd unit の導入手順（承認後）

1. リポジトリを `/opt/kanei-crm` に配置し、`scripts/` と `ops/` を同じツリーに置く。`scripts/lib/`（止めの共通の関数 `stop-tree.sh`）も同じツリーに要る。`backup-kanei.sh`・`run-restore-drill.sh`・`restore-verification.sh` は、自分と同じフォルダの `lib/stop-tree.sh` を読む。無いと仕事を始める前に止まる（`backup-kanei.sh` は `refused: the shared stop functions are missing: <パス> …`・終了コード 2 で、状態・作業フォルダ・通知を何も作らない。drill と復元の確かめは終了コード 1）。スクリプトを 1 本だけ別の場所に写す・symlink で別のフォルダから起こす形では動かない。
2. 操作ユーザーを作り、`DATABASE_URL` に対応する Postgres 接続、文書、一次/二次保存先、鍵 ring への最小権限を与える。
3. `/etc/kanei/backup.env` を root 0600 で作る。
3a. `/etc/kanei/backup.env` の `TMPDIR` のフォルダを、操作ユーザーのものとして先に作る（権限 0700）。例: `sudo install -d -m 0700 -o kanei-backup -g kanei-backup /var/lib/kanei/backup-tmp`。フォルダがない・書けないと、`TMPDIR is not a usable directory: <パス>`・終了コード 2 で止まる。パスは 60 文字以内にする（スキーマ preflight の tsx がソケットを作るため。超えると実行の最初に断る）。
4. `ops/systemd/kanei-backup.service` の `ReadWritePaths` を実設定に合わせて狭める。既定の `/var/lib/kanei` は例である。
5. unit と timer を `/etc/systemd/system/` に copy する。
   ```
   sudo cp ops/systemd/kanei-backup-failure.service /etc/systemd/system/
   sudo cp ops/systemd/kanei-backup.{service,timer} /etc/systemd/system/
   sudo cp ops/systemd/kanei-backup-health.{service,timer} /etc/systemd/system/
   sudo cp ops/kanei-restore-drill.env.example /etc/kanei/restore-drill.env
   sudo cp ops/systemd/kanei-restore-drill.{service,timer} /etc/systemd/system/
   sudo systemctl daemon-reload
   sudo systemctl enable --now kanei-backup.timer kanei-backup-health.timer kanei-restore-drill.timer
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
4. 元 DB の表ごと行数を暗号 manifest に記録し、新しい暗号物を、分離 scratch DB に実際に `pg_restore` して manifest の行数・文書 SHA-256・audit の append-only トリガ・アプリの `schema-preflight` と照合する。
5. 二次保存先に `.partial` で書き、三つの暗号物ずつの SHA-256 を primary と一致確認。
6. 一致後に primary に publish し、secondary を rename。この時点以降のみ `last-success.json` を書く。
7. 検証済み現行を除外して primary/secondary を同じ規則で dry-run 計算し、上限つきで削除。
8. 成功通知。

publish 前の失敗では、この実行の final 名・partial 名だけを掃除し、`last-attempt.json` に `status: failed` を書く（ロックで断った実行は §11）。publish 後に retention だけ失敗した場合は、公開済み一次・二次集合を消さず、`last-attempt.json` に `status: retention_cleanup_failed` と `backup_succeeded: true` を書き、通知題名は RETENTION FAILED にする。`last-success.json` は実在する公開集合を指し続ける。それ以前の失敗では古い `last-success.json` を消さない。通知コマンドは stdin に subject と body を受け取る実行可能コマンドで指定する。未設定なら状態ファイルと journal/log のみ。systemd が script 前に止めた場合は `OnFailure=kanei-backup-failure.service` を使う。

二次宛先が mount 切れ・書き込み不可・hash 不一致のときは失敗扱いになり、成功印は書かれない。

## 6. 点検

```
BACKUP_ROOT=/... BACKUP_STATE_DIR=/... BACKUP_MAX_AGE_HOURS=26 \
  /opt/kanei-crm/scripts/backup-health-check.sh
```

`last-success.json` の年齢、primary/secondary 三暗号物の hash、復元証明レポートの `passed` を確認する。健康状態は `last-health.json` に記録する。timer は毎日 08:00 に実行する定義だけを提供する。

## 7. retention

`prune-kanei-backups.sh` は既定が dry-run。削除には次をすべて要求する:

- primary・secondary 両方の実物を見て、現行 timestamp の `last-success.json` が `verified: true` かつ `secondary_copied: true`。
- primary・secondary それぞれ三暗号物の hash が state と一致。
- `.verified` 復元レポートが `passed: true`。
- 現行 timestamp を削除対象に含めない。
- 1 回の削除数が `BACKUP_PRUNE_MAX_DELETE`（初期 100）以下。
- 日次 0・週次 0 という全消し設定を拒否。

新しいバックアップの復元証明が失敗したら publish 前に終了するため、retention は動かない。不完全な古い集合は候補から除外し、意図しない部分削除をしない。

計画だけ:
```
BACKUP_ROOT=/... BACKUP_SECONDARY_ROOT=/... BACKUP_STATE_DIR=/... \
  /opt/kanei-crm/scripts/prune-kanei-backups.sh --timestamp 20261125020000
```
ただし最初に引数なしで計画を必ず読む。`--execute` は state が現行の証明を満たすときのみ使う。

## 8. 復元訓練

本物のバックアップを、本番 DB とは別の Postgres と一時文書フォルダへ戻す。目的 DB 名は必ず `kanei_restore_drill_<suffix>` にする。

1. `/etc/kanei/restore-drill.env` に既存 backup 三物・source docs・`DRILL_REPORT` を設定する。URL の DB 名は必ず `kanei_restore_drill_<suffix>` にする。
2. `run-restore-drill.sh` 自身が空 drill DB を作り、`restore-verification.sh` の protected-name と空チェックを通して復元する。
   ```
   set -a
   . /etc/kanei/restore-drill.env
   set +a
   /opt/kanei-crm/scripts/run-restore-drill.sh
   ```
   （環境ファイルは root 0600 にする。値をコマンド履歴に貼らない。）
3. 成功・失敗どちらでも、script は drill DB と work/restored folder を cleanup する。失敗時は `DRILL_REPORT` を診断のために残す。訓練の `RESTORE_GPG_HOMEDIR` は、バックアップの鍵束と分ける（§11。訓練は始めと終わりに鍵束の gpg-agent を止める）。
5. 本番規模に近づけるには、まず drill DB を migrate してから `scripts/create-synthetic-restore-data.mjs` を使う。`--projects --documents-per-project --bytes` で大きさを決め、文書を一時 source root に作る。その集合を `backup-kanei.sh` で暗号化し、上記訓練を走らせる。
6. レポートの `rto_seconds` は実行機械の参考値である。本番 NAS の値としては報告しない。本番値を出すには、本番同等の CPU・I/O・データ量・ネットワーク分離で別の承認付き訓練が必要である。

`schema-preflight` は API の実装関数 `checkSchemaPreflight` を経由して確認する。元 manifest の表ごと行数と実際の行数が一致しなければ不合格になる。文書 hash も `DRILL_REPORT` に記録する。旧形式の manifest に `table_rows` がない場合、新しい drill は不合格になる。運用前に、その集合は取りなおす。

## 9. 失敗入れこみ訓練

承認後に最低でも次を試し、各回で非 0 終了・失敗状態・新規成功印なしを確認する:

- `pg_dump` 失敗（`PG_DUMP_CMD` を失敗 wrapper にして試験）。
- 鍵の不一致（別 keyring や壊れた暗号物で復元を拒否）。
- 文書/DB アーカイブの破損・途中切れ。
- 二次保存先の書き込み拒否。
- `BACKUP_DF_CMD` wrapper による空き不足の模擬。
- 同時実行で flock により後着が失敗する。
- 一次だけ / 二次だけの不完全な旧集合は削除しない。prune が警告を出す。

自動テストも同じ結果を検査する。ただし通知先・本番 NAS・本番 DB は使わない。

## 11. 同時実行・スナップショット・停止

- `backup.lock`（`BACKUP_STATE_DIR` 内）を最初に取る。続けて `TMPDIR` 内の `.kanei-backup-tmp.lock` も取る。掃除は `TMPDIR` を単位に作業フォルダを消すため、ロックも同じ単位で持つ（掃除の側を「pid が生きていない・年齢」で絞る案より、実装が単純で、2 つの実行が互いの作業フォルダに触れない保証が強い）。`BACKUP_STATE_DIR` がちがっても `TMPDIR` が同じ後着は、`another backup is using this TMPDIR`・終了コード 2 で断られ、状態・保存先・作業フォルダに何もしない。別の `TMPDIR` を使えば並行できる。ロックのファイル（2 つとも）が別のユーザーの持ち物なら（`TMPDIR` を共有の `/tmp` にしたとき、ほかのユーザーが先に作った場合など）、`refused: <パス> is owned by another user`・終了コード 2 で断る。`TMPDIR` のロックのときは、ほかの断りと同じく失敗として記録し、通知する（静かには断らない）。
- 並行させるなら鍵束も分ける（`BACKUP_GPG_HOMEDIR` も実行ごとに別にする。実行の終わりに鍵束の gpg-agent を止めるため）。並行で鍵束を共有すると `verification keyring has no secret key`・`isolated restore verification failed` で落ちることがある（鍵束はこわれていない。もう一度走らせる）。
- 月例の復元訓練（`run-restore-drill.sh`、`kanei-restore-drill.timer`）の `RESTORE_GPG_HOMEDIR` は、夜のバックアップ（`kanei-backup.timer`）の `BACKUP_GPG_HOMEDIR` と別の鍵束にする（同じ鍵束を使うなら、2 つの timer が重ならないようにする）。`restore-verification.sh` も `backup-kanei.sh` も、はじめにその鍵束の gpg-agent を止めるので、同じ鍵束で重なると互いの agent を止める（次の gpg が `--no-options` で起こしなおすので鍵束はこわれないが、agent に鍵をたのんでいる短い間の復号は落ちうる）。単独の復元の確かめ（訓練の `restore-verification.sh` もふくむ）も、p7/sigterm5 item 6 からは、終わりに鍵束の gpg-agent（`--no-options` で起きた物）を止める（成功・失敗・信号のどれでも。`gpgconf --homedir "$RESTORE_GPG_HOMEDIR" --kill gpg-agent`、その鍵束だけ）。前は終わったあとも残した。走りの終わりに鍵束の gpg-agent を止めるのは `backup-kanei.sh` の `cleanup` と `restore-verification.sh` の `cleanup`（drill は自分では止めず、その中の `restore-verification.sh` が止める）。同じ鍵束で重なると、訓練の終わりの止めもバックアップの agent を止めうるので、鍵束を分けることはいっそう大事になる。
- p7/sigterm6（p7-sigterm5-accept L-4）: `restore-verification.sh` の終わりの止めは、仕事を始める前の断り（終了コード 2。`RESTORE_DATABASE_URL` の形がおかしいかあて先が `RESTORE_TARGET_DB` とちがう・守る DB 名・`RESTORED_STORAGE_DIR` が無いか空でない・復号の入力が読めない・gpg-agent が見つからない）でも走り、`RESTORE_GPG_HOMEDIR` のフォルダがあれば、その鍵束の gpg-agent を止める（何も復号していない回でも）。鍵束を共有していると、断られただけの回も、ほかの job が使っている agent を止めうる。走らない断りは、片づけの trap より前の 3 つだけ（環境変数が足りない・確かめの合言葉がちがう・`TMPDIR` が長すぎる。どれも終了コード 2）。
- ロックのファイルの形による断り（どれも終了コード 2、`backup stage` に進まず、`last-success.json`・保存先・作業フォルダを変えない。`<パス>` は `$BACKUP_STATE_DIR/backup.lock` か `$TMPDIR/.kanei-backup-tmp.lock`）。`TMPDIR` のロックでは `last-attempt.json` に失敗と理由を記録して通知する。`backup.lock` では `BACKUP_ALERT_CMD` へ 1 回だけ通知し（件名 `KANEI backup FAILED <時刻>`、本文に理由と `last-attempt.json was not written`）、`last-attempt.json` は書かない（ロックを持っていないので、走っている実行の記録を上書きしうるため）:
  - `refused: <パス> is a symbolic link` → だれが link を置いたかを調べる（link の先のファイルは変えていない）。link を消し、ふつうのファイルが無い状態にすれば、次の実行が作りなおす。
  - `refused: <パス> is not a regular file` → ディレクトリ・FIFO などが置かれている。中身を確かめてから別の場所へ移す（FIFO は開かずに断るので、待ちつづけない）。
  - `refused: <パス> changed while it was opened` → 確かめてから開くまでのあいだに、パスが別の物に入れかわった。だれかがその場所を書きかえていないか（共有の `/tmp` など）を調べ、そのフォルダを backup service user だけが書ける場所（0700）にする。
  - `refused: <パス> could not be opened for reading` → service user が読めない（例: mode 0200、持ち主の取りちがえ）。`ls -l` で持ち主と mode を見て、service user の 0600 にもどす。
  - `refused: <パス> is owned by another user` → ほかのユーザーのファイル。そのユーザーの実行でないかを確かめ、`TMPDIR` なら service user 専用の 0700 のフォルダを使う。
- ロックを取れなかった後着の説明（以下、同じ `backup.lock` の場合）:ロックを取れなかった後着は、メッセージ `another backup is already running`・終了コード 2 で終わり、他の実行の作業フォルダ・`last-attempt.json`・保存先を何も変えない（作業フォルダも作らない）。SIGKILL 残渣の exact 名の work directory は、ロックを取れた実行だけが消す。
- 行数の記録と `pg_dump` は同じ時点で行う。1 本の `REPEATABLE READ` トランザクションが `pg_export_snapshot()` を取り、その中で表ごとの行数を数え、`pg_dump --snapshot=<id>` が同じ時点を dump する。dump 中も書き込みは止まらず、数えたあとに入った行で不合格にならない。保持用の接続は成功・失敗・SIGTERM/SIGINT・親の SIGKILL（stdin の EOF）のいずれでも ROLLBACK して閉じ、`idle in transaction` を残さない。
- パスワードはファイルに書かない。子プロセスの環境変数（`PGPASSWORD`）だけで渡し、argv にも出さない。`restore-verification.sh` と `run-restore-drill.sh` も同じで、`pgpass` 系のファイルは作らない（`PGPASSFILE` を呼び出し側が渡した場合だけ、そのファイルを使う）。
- `TMPDIR`（作業フォルダの場所）は、一次・二次と同じく `BACKUP_MIN_FREE_MB` で空きを見る。足りなければ、作業フォルダを作る前に `insufficient free space at <TMPDIR>`・終了コード 2 で止まる。`ops/kanei-backup.env.example` に `TMPDIR` を載せた。
- 終了コード: 2 = 設定・前提・公開前の失敗、3 = バックアップは公開済みで、保持（retention）の削除だけ失敗（公開済みの集合は残る。`last-attempt.json` は `retention_cleanup_failed`）。
- dump/document の stream pipe と、隔離した復元の確かめ（`restore-verification.sh`）は、背景の job（それぞれ自分の process group）として `wait` する。SIGTERM・SIGINT・SIGHUP（終了コード 143・130・129、端末を閉じたときは HUP）は、どの時点で来ても pipe や復元の完了を待たずに trap に入り、次の形で止める:
  - このスクリプトの木の全体（子と、その子孫。`/proc` から読む）に TERM を送る。直下の子だけではない（pg_dump を exec しない包み、スナップショット保持の node、復元の確かめの中の gpg・pg_restore・tar もふくむ）。送るのは、一覧に書いたのと同じプロセス（pid と開始時刻が同じ）にだけ。
  - job（pipeline）の起こしの途中に来た信号は、記録だけして、起こし終わってから同じ信号として受けなおす（起こしの途中で trap が走ると、読む人のいない pipe に書く pg_dump を待ってかたまるため）。記録用の trap からもとの trap にもどすあいだも、trap を通らない時はない。
  - 止めの待ちのあいだ、0.5 秒ごとに TERM を送りなおす（bash が fork して、まだ exec していない子に届いた TERM は消えるため。あとから木に入ったプロセスにも送る）。
  - 待ちの長さは `BACKUP_STOP_WAIT_SECONDS`（整数の秒、0〜3600、既定 10。0 = TERM を送って待たない。`1.5`・`10s`・負の数・3600 より大きい数などは使わず、既定の 10 で待ち、stderr に 1 行書く）。時間が来ても残っている物（TERM を聞かない子）は **KILL しない**。`… still running after <秒>s: <pid> …` と stderr に書いて残し、スクリプトは終わる。子は run lock の fd を持たないので、次の回は走れる。残った pid は、何のプロセスかを確かめてから手で止める。止めの待ちの最中に来た 2 回めの信号（別の信号でも同じ信号でも）は、記録するだけ（p7/sigterm4 Low-3）。止めの待ちをもう 1 回することはなく、終了コードと `failure_reason` は最初の信号の物（TERM のあとの HUP でも 143・`terminated by SIGTERM`）。のこる穴: 最初の信号の trap が始まってから、その 1 行め（記録だけにする行）までの、ごく短いあいだに来た別の信号は、その信号の trap を走らせる（その信号のコードで終わる。片づけはどちらでも最後まで走る）。
  - 片づけは 1 回だけ走る（p7/sigterm4 Low-2）。スクリプトが終わる瞬間（`exit` のあと、片づけの 1 行めの前）に来た信号でも、片づけを飛ばさない（前は、その信号の trap の `exit` で、片づけが 1 行も走らずに終わった）。そのときの終了コードは、その信号の物（143・130・129）になる。
  - 止めの木には、job（pipeline・coproc・復元の確かめ）の process group の物もふくむ。job の子が TERM で孫を起こして先に終わった（孫の親が init に移り、木から外れた）ときも、その孫は job の group にいるので、止めは返る前に木と group をもう一度読んで止める。group は番号だけでなく、頭の pid と開始時刻、そのあと一覧に入れた物（pid と開始時刻）で覚え、その物がまだ group にいるあいだ（いなくなってから 2 秒まで。ただし group の番号の pid が、開始時刻のちがう別の頭になっていれば、すぐやめる）だけ、その group の物を job の物とみなす。番号が使いまわされた、関係の無い group には送らない。group の物は、スクリプトと同じ session（`/proc/<pid>/stat` の session の欄）の物だけを job の物とみなす（p7/sigterm4 Low-4。`set -m` の job はかならずスクリプトの session にいる。2 秒の猶予のうちに番号が別の session の `setsid` の物に使われても送らない）。`/proc` が読めないときは、まだ走っている job（`jobs -rp`）の group にだけ送る。
  - SIGKILL は trap できない。systemd のもとでは、止めると cgroup の全部に TERM が行き（`KillMode=control-group`、既定）、`TimeoutStopSec` のあとは cgroup ごと KILL されるので、子は残らない。p7/sigterm4 Low-1: 止めの最長は、既定の設定で `BACKUP_STOP_WAIT_SECONDS` 10 秒 ＋ スナップショット保持 30 秒（`BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS`）＋ その TERM のあとの 5 秒 ＋ 確かめ用 DB の `dropdb` 60 秒（`BACKUP_DROPDB_TIMEOUT_SECONDS`）＋ 失敗の通知 30 秒（`BACKUP_ALERT_TIMEOUT_SECONDS`）＋ 鍵束の gpg-agent の停止 10 秒 ＝ **145 秒**で、systemd の既定の 90 秒をこえる（こえると、通知の最中に cgroup ごと KILL され、失敗の通知がとどかないことがある）。そのため `ops/systemd/kanei-backup.service` に `TimeoutStopSec=180s`（145 秒＋失敗の記録・削除・終わりの 35 秒）を書いた。drill は `BACKUP_STOP_WAIT_SECONDS` 10 秒 ＋ 訓練 DB の `dropdb` 60 秒 ＝ 70 秒で 90 秒の中だが、機械の既定（`DefaultTimeoutStopSec`）が変えられていても足りるよう、`ops/systemd/kanei-restore-drill.service` に `TimeoutStopSec=120s` を書いた。これらの秒を上げるときは、足し算をしなおして `TimeoutStopSec` も上げる。**この unit の変更を本番（NAS）の `/etc/systemd/system/` に入れるのは、代表の承認のあと**（リポジトリのファイルを直しただけで、どの機械にも入れていない）。**systemd の外**（端末・cron・手での実行）で止めるときは、スクリプトの pid に TERM（INT・HUP でもよい）を 1 回送れば足りる（木の全体と job の group は、スクリプトの trap が止める）。KILL は使わない。スクリプトだけに SIGKILL を送ると、pg_dump・gpg（それぞれ自分の group）は残って走りつづける。どうしても強く止めるときは、`systemd-run --scope` で起こしておいた scope ごと止めるか、スクリプトを `setsid` で起こしておき（session の id = スクリプトの pid）、`ps -s <sid> -o pid,pgid,args` で何のプロセスかを確かめてから session ごと（`pkill -KILL -s <sid>`）止める。process group（`kill -- -<pgid>`）では job にとどかない（job は `set -m` で、それぞれ自分の group にいる。スクリプトと同じ session にはいる）。
  - EXIT の片づけ（作業フォルダ・作りかけの保存先の名前の削除、失敗の記録、確かめ用 DB の削除、通知、鍵束の gpg-agent の停止）の最中は、TERM・INT・HUP を受けない（片づけの頭で `trap '' TERM INT HUP`。片づけが起こす `dropdb`・`rm` などにも受けつがれる）。2 回めの信号や、呼んだ側の止めの送りなおしで、片づけが途中で切れることはない。終了コードと `failure_reason` は、片づけの前に決まった物のまま（2・3・143・130・129）。片づけの中で外を待つ手順には上限がある: スナップショット保持の node 30 秒（こえたら TERM を 1 回送り、さらに 5 秒）、確かめ用 DB の `dropdb` 60 秒、`BACKUP_ALERT_CMD` 30 秒、鍵束の gpg-agent の停止 10 秒。**通知の 30 秒は、片づけの失敗の通知だけでなく、成功の通知（`KANEI backup completed …`）と run lock の断りの通知（`refused: … backup.lock …`）にもかかる**（p7/sigterm4 Low-5。どの通知も同じ `send_alert`）。30 秒より遅い中継では `backup alert command still running after 30s (pid <pid>); it was left running` と `backup alert command failed; state and operator log still record the result` が出て、通知のコマンドは残って走りつづける（あとでとどくことがある）。成功の回の終了コード（0）と `last-success.json` は変わらない。こえた物は KILL せず、`<手順の名前> still running after <秒>s (pid <pid>); it was left running`（スナップショット保持は `source snapshot holder still running 5s after TERM (pid <pid>); it was left running`。p7/sigterm5 item 1 からは coproc が node を `exec` するので、この pid も TERM も node そのもの。前は node を待つ包みのシェルで、TERM は包みにだけ行き、node は残り、この行も出なかった。gpg-agent の停止は `keyring gpg-agent stop still running after 10s (pid <pid>); it was left running`）と stderr に書いて残し、片づけを続ける（どれも run lock の fd を持たない。p7/sigterm4 Medium-1: `dropdb` と通知は、上限つきで起こす関数が最後に `exec` するので、残るのはそのコマンドそのもので、stderr の pid もそのコマンドの物。前は、関数を走らせるサブシェルが lock の fd の写しを持ったまま残り、そのコマンドが終わるまで次の回が `another backup is already running` で断られた）。スクリプトが終われば run lock は空き、次の回は lock では断られない。ただし残った物は止まっていない: 残った `dropdb` は確かめ用 DB の DROP を待ちつづけ、そのあいだは次の回の始めの確かめ用 DB の作りなおし（`dropdb`）も同じ DB を待ちうる。残った通知は、あとでとどくか、とどかない（`alert_sent` は false のまま。失敗の記録は `last-attempt.json` にある）。残った物は片づけの `trap ''` を受けついで **TERM・INT・HUP を受けない**（片づけを外の TERM で切らないため。`kill` の TERM では止まらない）。止めるときは、`ps -o pid,ppid,lstart,args -p <pid>` で stderr の pid が何のプロセスか（`dropdb …`・通知のコマンド）を確かめてから、その pid に `kill -KILL <pid>` を送る（DB の側は、そのあと `pg_stat_activity` で残りを確かめる）。止まるまでは、次の回の確かめ用 DB の作りなおしが待ちうる。
  - 上限の秒は、環境変数で変えられる（p7/sigterm4。どれも整数の秒、1〜3600。空・未設定は既定。`0`・`1.5`・`10s`・負の数・3600 より大きい数などは使わず、既定で走り、始めに stderr へ `<変数名> must be whole seconds from 1 to 3600 (digits only); using the default <既定>` と 1 行書く）: `BACKUP_DROPDB_TIMEOUT_SECONDS`（確かめ用 DB と、drill の訓練 DB の `dropdb`。既定 60）、`BACKUP_ALERT_TIMEOUT_SECONDS`（`BACKUP_ALERT_CMD`。既定 30）、`BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS`（スナップショット保持の node の終わりの待ち。既定 30。こえたあとの TERM からの 5 秒と、鍵束の gpg-agent の停止の 10 秒は変えられない）。ふだんは既定のままでよい。上げるときは、systemd の `TimeoutStopSec` も合わせて上げる（上の足し算。p7/sigterm5 item 8: バックアップは `TimeoutStopSec` ≥ `BACKUP_STOP_WAIT_SECONDS` ＋ `BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS` ＋ 5 ＋ `BACKUP_DROPDB_TIMEOUT_SECONDS` ＋ `BACKUP_ALERT_TIMEOUT_SECONDS` ＋ 10 ＋ 35（既定で 10＋30＋5＋60＋30＋10＋35＝180 秒、`ops/systemd/kanei-backup.service` の 180s）、練習は `TimeoutStopSec` ≥ `BACKUP_STOP_WAIT_SECONDS` ＋ `BACKUP_DROPDB_TIMEOUT_SECONDS` ＋ 50（既定で 10＋60＋50＝120 秒、`ops/systemd/kanei-restore-drill.service` の 120s））。
  - **秒の設定の書き方**（p7/sigterm5 item 8、p7-sigterm4-accept 範囲外 4）: 上の 3 つ（`BACKUP_DROPDB_TIMEOUT_SECONDS`・`BACKUP_ALERT_TIMEOUT_SECONDS`・`BACKUP_SNAPSHOT_CLOSE_TIMEOUT_SECONDS`）は **数字だけの 1〜4 けた（前の 0 もけたに数える）で、値が 1〜3600** のときだけ使われる。`0045` は 45 秒。`00045`・`00000001` のような 5 けた以上は、値が 3600 以下でも使われず、既定にもどる（stderr に上の 1 行）。`BACKUP_STOP_WAIT_SECONDS` も同じ 1〜4 けたで、値は 0〜3600。
  - **残った通知のコマンドと出力の受け手**（p7/sigterm5 item 8、p7-sigterm4-accept 範囲外 3）: 上限をこえて残った `BACKUP_ALERT_CMD` は、スクリプトの stdout・stderr を受けついだまま走りつづける。そのため、スクリプトの出力を pipe で受けると（`backup-kanei.sh 2>&1 | logger`、出力を pipe でメールにする cron など）、受け手は、スクリプトが終わっても、残った通知が終わるまで EOF を待つ（run lock は空いているが、cron の 1 回分・`logger` が終わらない）。通知のコマンドの側で出力を閉じる（たとえば `BACKUP_ALERT_CMD='exec >/dev/null 2>&1; <通知のコマンド>'`、または通知のコマンドが自分のログのファイルに書く）か、systemd の unit（journal が受け、残った物は `TimeoutStopSec` のあと cgroup ごと止まる）で動かす運用をすすめる。
  - 止めの関数は `scripts/lib/stop-tree.sh`（3 つのスクリプトの共通）。`backup-kanei.sh` も、自分と同じフォルダの `lib/stop-tree.sh` が無いと、仕事を始める前に `refused: the shared stop functions are missing: <パス> …`・終了コード 2 で止まる（§3 の 1）。
- 復元訓練（`run-restore-drill.sh`）と単独の復元の確かめ（`restore-verification.sh`）も、同じ形で止まる（`scripts/lib/stop-tree.sh`。`BACKUP_STOP_WAIT_SECONDS` も同じ）。drill は、復元の確かめを背景の job として待ち、TERM・INT・HUP で木を止めてから（143・130・129）EXIT の片づけで訓練の DB を消す（復元がまだ走っているうちに DB を消すことはない。`createdb` の最中に来た信号でも、片づけで消す）。`restore-verification.sh` は `gpg | pg_restore`・`gpg | tar` を背景の job として待ち、木を止めてから作業フォルダを消す。作りかけの復元先 DB と `RESTORED_STORAGE_DIR` は、前と同じく呼んだ側の物（drill と `backup-kanei.sh` が消す。単独で走らせたときは手で消す）。systemd の外で止めるときの注意は上と同じ。片づけの最中に信号を受けないことも同じ（drill の訓練 DB の `dropdb` は 60 秒が上限で、`restore drill database cleanup (dropdb) still running after 60s (pid <pid>); it was left running` のあとに作業フォルダを消す。終了コードは成功 0・失敗 1・信号 143/130/129 のまま。`restore-verification.sh` の片づけは作業フォルダの `rm` と、p7/sigterm5 item 6 からは鍵束の gpg-agent の停止（`gpgconf --homedir "$RESTORE_GPG_HOMEDIR" --kill gpg-agent`、その homedir だけ、上限 10 秒。成功・失敗・信号のどの終わり方でも走り、止めの成否で終了コードは変わらない。前は始めにだけ止め、drill のあとにも agent が残った）。この 10 秒は、呼んだ側（drill・`backup-kanei.sh`）の止めの待ち（`BACKUP_STOP_WAIT_SECONDS`）の中で走るので、上の `TimeoutStopSec` の足し算は変わらない）。p7/sigterm5 item 2: 両方のスクリプトとも、EXIT と信号の trap を作業フォルダ（`mktemp -d`）の前に置き、`mktemp` のあいだの信号は名前が変数に入るまで記録だけする。片づけは自分が作ったフォルダだけを消す（まだ作っていなければ何も消さない）。前は、`mktemp` と trap のあいだの TERM で空の `kanei-restore-*`・`kanei-restore-drill-*` が TMPDIR に残った。
- DB client は `pg_dump`・`pg_restore`・`psql`・`createdb`・`dropdb` のすべてで `-w` と接続 timeout を使い、入力待ちにならない。
- 一次だけ・二次だけにある古い集合は削除しない。prune が警告を出す。health は `retention_cleanup_failed`・`publication_cleanup_failed` を警告として表示する。
- `MemoryDenyWriteExecute` は省略している。この機械の Node v20.20.2 で、`PR_SET_MDWE` を子プロセスにだけかけて確かめた結果、`node -e 'console.log(1+1)'` も `import('pg')` も V8 の致命的エラー（rc=133）で落ちた。`node --jitless` は MDWE の下で動くが、`import pg` のあと undici が `WebAssembly is not defined` で終了コード 1 になり（MDWE なしでも同じ）、3e7 回の単純ループは約 10 倍遅い（30 ms → 317 ms）。Node 22 と実 systemd では確かめていない。外すか `--jitless` で残すかは代表者判断である。
- `kanei-backup-failure.service` の `ExecStart` は placeholder であり、リポジトリ実装ではない。代表決定 2026-12-07 Q8 により、当面は橋を置かず、毎朝の人の目での確認（§2a）で失敗を拾う。backup unit と health unit の両方が `OnFailure` を持つため、1 回の障害で通知が複数来る可能性がある。

## 10. CI

CI は重い依存を追加せず、既存の vitest PostgreSQL job 内で shell 構文・unit 定義・運用契約を検査する。systemd unit のインストールや timer 有効化は行わない。

## 12. 戻したあとのログイン（セッション）

代表の決定（2026-12-06、DECISIONS.md Q9 (a)、F8）: バックアップから戻したら、そのときのログイン（セッション）を全部切り、全員にログインしなおしてもらう。

- わけ: バックアップには `sessions` の表も入る。そのまま戻すと、バックアップの時点でログインしていた人（そのあとパスワードを変えて切ったはずのログインもふくむ）が、期限まで入ったままになる。戻すのはまれなので、全員がログインしなおす手間は小さい。
- 戻す手順の段: 戻した DB を API・画面につなぐ**前に**、その DB の全員のセッションを切る。
  1. `scripts/restore-verification.sh`（訓練の `run-restore-drill.sh`、バックアップの中の復元の確かめもこれを使う）で戻したときは、スクリプトが `pg_restore` のすぐあと、書類の段より前に切る。出力に `restore stage: sessions ended (<件数>)` が出る。報告の `sessions` に `ended_at_restore`（切った数）と `not_revoked`（切れていない数）が入り、`not_revoked` が 0 でないと `passed: false`（終了コード 1）になる。
  2. スクリプトを使わずに戻したときは、手で切る（あて先の DB 名を確かめてから）: `docker exec <DB のコンテナ> psql -U <DB の利用者> -d <戻した DB> -c 'update sessions set revoked_at = now() where revoked_at is null'`。通った印は `UPDATE <件数>`。`select count(*) from sessions where revoked_at is null` が 0 であることを見る。
  3. API・画面を戻した DB につないでから、全員（代表もふくむ）にログインしなおしてもらう。パスワードは戻した時点の物（バックアップのあとに変えたパスワードは戻っていない）。
- 切るのは `revoked_at` を入れることで、行は消さない（表ごとの行数はバックアップの manifest とくらべるため。監査の記録も変えない）。ログインの道（`apps/api/src/auth.ts`）は `revoked_at` のある行を使わない。
- 本番（NAS）の DB へ実際に戻す手順そのもの（どの DB に、いつ、だれの承認で）は、まだ決まっていない（`docs/reports/NAS_CUTOVER_RUNBOOK_20261125.md` §12.4。代表の別の承認）。この段は、その手順にかならず入れる。
