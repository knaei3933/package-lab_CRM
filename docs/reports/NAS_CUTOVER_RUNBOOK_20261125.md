# NAS 切りかえ Runbook（実行前定義・2026-11-25）

この文書は手順の定義である。NAS・本番 DB・Docker・systemd・DNS/TLS・既存リバースプロキシへの接続、変更、起動、切りかえは行っていない。実行は代表者の承認が先である。

## 0. 対象と安全の基本

- コード起点は切りかえ用に検収されたコミット/成果物を `CUTOVER_RELEASE_TARGET` として記録して使う。本書作成時の作業起点は `p7/cutover` の `e7aaa9223087db27be8f28c023685c48859604ed` であり、統合後の最終承認対象と同一でなければ実行しない。
- `scripts/nas-cutover.sh` と `scripts/nas-cutover-rollback.sh` は既定が DRYRUN である。実行の道は `--apply` と、あて先 DB 名/文書パスを打ちこむ確認を両方満たすときだけ動く。
- `kanei_crm_mvp`、共用テストの `kanei_crm_mvp_test`、`postgres`、`template0`、`template1` は切りかえ/戻し補助のあて先に使えない。本番論理 DB 名は代表者が決め、`DATABASE_URL` と `CUTOVER_TARGET_DB` の一致を script が検査する。
- `DATABASE_URL` に `?sslmode=` 等のクエリは付けない。スクリプトは接続文字列/パスワードを画面・ログ・レポートに出さない。出すのは論理 DB 名、ポート、状態、終了コードだけである。
- この補助スクリプトは Docker・systemd・cron・DNS・既存 Caddy を変更しない。それらは Runbook の各停止点で代表者承認付き operator が実行する。

## 1. 代表者が先に決める値

| 項目 | 変数/場所 | 未決のとき | 備考 |
|---|---|---|---|
| 公開 URL（ドメインと path を含む完全値） | `PUBLIC_ORIGIN`、公開 health URL | 実行禁止 | Caddy と API の `ALLOWED_ORIGINS` に同じ origin を注入する |
| HTTP/HTTPS の bind アドレスとポート | `HTTP_BIND`、`HTTPS_BIND` | 実行禁止 | 省略時 compose は `0.0.0.0:80/443` になるため、必ず明示して競合を避ける |
| 本番 DB URL と論理 DB 名 | `PROD_DATABASE_URL`、`DATABASE_URL`、`CUTOVER_TARGET_DB` | 実行禁止 | クエリなし。password は env ファイル外に出さない |
| 切りかえ時間帯と作業枠 | メンテ記録 | 実行禁止 | 開始・終了・延長判断・連絡基準を決める |
| 通知先と通知手段 | `BACKUP_ALERT_CMD`、`BACKUP_HEALTH_ALERT_CMD`、作業連絡先 | 実行禁止 | 未設定でも backup/health は失敗を状態ファイルに残すが、通知はない |
| NAS 上の文書ルート | `DOCUMENT_STORAGE_DIR` | 実行禁止 | 実在・空・非 symlink・rep 0700 を前提にする |
| backup primary/secondary/state | `BACKUP_ROOT` 等 | 実行禁止 | secondary は NAS/SMB/NFS を事前 mount したローカルパスにする |
| 既存リバースプロキシ/TLS 方式 | 構成記録 | 実行禁止 | 既存 NAS Caddy へ route 追加か、compose の Caddy を使うかは両立できない選択である |
| 初期 admin の作り方 | 未定 | 本番開始禁止 | 後述の「要判断」参照 |
| 監視の実行間隔と継続期間 | メンテ記録 | 既定を決めない | 新しい監視機構は導入しない |

## 2. 前日までの点検

目的: 本番に入る前に、コード・設定・backup・資源・秘密の名前だけを確かめる。

前提: 代表者が `CUTOVER_RELEASE_TARGET`、NAS 上リポジトリ場所、env ファイル場所を承認済み。NAS への読み取り点検は許可済みで、書き込みはしない。

```bash
# NAS で実行。env 値は画面・ログに出さない。
set -a
. /etc/kanei/cutover.env
set +a
/opt/kanei-crm/scripts/nas-cutover.sh full
```

成功: 最後に `DRYRUN passed; no state was changed`、35 migration、承認 DB 名、空の文書ルート、両 backup 宛先の空き容量確認。

失敗: 非 0 で止まる。足りない変数名、保護 DB 名、URL query、容量不足、空でない文書ルート、35 以外の migration 数を修正してから再実行する。DRYRUN は接続・作成・書き込みをしない。

追加点検:

```bash
git -C /opt/kanei-crm rev-parse HEAD
npm ci
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml config --quiet
```

`config` の標準出力/証拠保存をしない。出力には解決済み secret が現いうる。`--quiet` でも失敗文に値が入る可能性があるため、証拠は終了コードのみとする。

## 3. 切りかえ前 backup

目的: DB・文書・schema・secondary copy・復元証明が揃った現時点の戻し点を作る。

```bash
set -a; . /etc/kanei/backup.env; set +a
/opt/kanei-crm/scripts/backup-kanei.sh
```

成功: `last-success.json` に `status=success`、`verified=true`、`secondary_copied=true`。直後に `backup-health-check.sh` が成功し、DB/documents/manifest 三つの primary/secondary hash が一致する。

失敗: 新しい成功印を作らず、`last-attempt.json` に理由を残す。古い backup は消さない。失敗原因を取り除くまで切りかえ禁止。

## 4. DB 準備

目的: 承認された本番論理 DB を API が要求する 35 migration に合わせる。

```bash
set -a; . /etc/kanei/cutover.env; set +a
/opt/kanei-crm/scripts/nas-cutover.sh migrate --apply --confirm-db "$CUTOVER_TARGET_DB"
```

`CUTOVER_TARGET_DB` は URL 内 DB 名と一致し、`--confirm-db` に同じ名前を operator が打ちこむ。成功すると drizzle migrate の後に `run-schema-preflight.mjs` が走り、35/35 と内容一致を確認して report を `CUTOVER_REPORT_DIR` に置く。

失敗: API を起動しない。report と migrate の終了コードを残し、DB を手で直さない。必要なら §9 の backup 復元へ戻る。

## 5. 文書置き場

目的: private 文書ルートを空・実在・非 symlink・rep 0700 として用意する。

operator が先に directory を作成/permission を設定する。スクリプトは directory を作らない。

```bash
set -a; . /etc/kanei/cutover.env; set +a
/opt/kanei-crm/scripts/nas-cutover.sh documents --apply --confirm-db "$CUTOVER_TARGET_DB"
```

成功: 空チェック、realpath、読み書き実行権限が通る。失敗: API は起動前に同じ検査で落ちるため、修正まで起動しない。

## 6. 起動

目的: migration済み DB と空文書ルートの上で、DB → API → Web の順に起動する。

```bash
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml up -d db
# db health が healthy になるまで待つ
set -a; . /etc/kanei/cutover.env; set +a
/opt/kanei-crm/scripts/nas-cutover.sh migrate --apply --confirm-db "$CUTOVER_TARGET_DB"
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml up -d api
# api health が healthy になるまで待つ
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml up -d web
```

成功見分け:

```bash
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml ps
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml logs --no-log-prefix api web
```

`ps` は db/api/web が healthy、api/web log の直近起動区間に `error`/`exception` がないことを目視する。traffic をまだ切りえないため、利用者にはまだ見えない。

失敗: 後続 service を起動しない。logs と health script の終了コードで止めた service だけ特定し、設定修正は report に残す。

## 7. ヘルス確認

目的: HTTP 200 だけでなく、API から見た DB `ok`、Web health、公開入口を確かめる。

```bash
set -a; . /etc/kanei/health.env; set +a
/opt/kanei-crm/scripts/nas-cutover-health.sh
```

必要な環境名: `CUTOVER_API_HEALTH_URL`（NAS 内 API 直）、`CUTOVER_WEB_HEALTH_URL`（NAS 内 Web 直）、省略可能な `CUTOVER_PUBLIC_HEALTH_URL`、`CUTOVER_HEALTH_TIMEOUT_MS`、証拠用 `CUTOVER_HEALTH_REPORT`。

成功: 全チェック `ok`。API は HTTP 200、`status=ok`、`db=ok` を要求する。Web/public は HTTP 200 と `status=ok` を要求する。response body は script が保存しない。

失敗: traffic 切りかえ禁止。API `db=down` は DB 依存の失敗として扱う。

既知の注意: compose の API healthcheck は `/api/health` の JSON `status:"ok"` だけを見る。DB が down でも endpoint は `status:"ok"` と `db:"down"` を返しうるため、health script の `db=ok` が別に必要である。

## 8. traffic 切りかえ

目的: 点検済み Web へ利用者入口だけを移す。

代表者が選んだ方式ごとに、次を事前記録する。本書は両方を同時に実行しない。

1. 既存 NAS Caddy に CRM route を追加する: 現行 config backup、構文検査、reload、旧 route の無効化、新 route 有効化、certificate 発行結果、戻し config の場所。
2. compose の Caddy を使う: 既存 80/443 listener との競合がないこと、`HTTP_BIND`/`HTTPS_BIND`、`PUBLIC_ORIGIN`、`caddy_data` volume を初回のみ使い、`docker compose ... up -d caddy`。

traffic 切りかえはこの helper の対象外である。実行前に §7 の health が通り、戻し config と §9 の戻し点があることを確認する。

成功: `CUTOVER_PUBLIC_HEALTH_URL` が ok、代表者承認の実ログイン動作確認、audit `occurred_at` が進む、旧入口に新 URL への明示案内が必要なら表示される。

失敗: 新 route/config を無効化し、検証済み旧 config に戻す。公開 health と実ログイン確認が通るまで再切りかえしない。

## 9. 戻し

優先順は「traffic → app → documents → DB data」ではなく、確認できる最後の正常点から戻す。

### 9.1 traffic だけを戻す

対象: 新 route/TLS が悪いが DB・文書書き込みを破棄したくない。

手順: 事前保存した旧 Caddy config に戻し、構文検査後 reload。必要なら新 CRM route を無効化する。公開 health と旧業務確認で閉じる。

### 9.2 app だけを戻す

対象: コード/build の問題で、新しい DB 書き込みをまだ業務データとして採用しない。

```bash
docker compose --env-file /etc/kanei/compose.env -f /opt/kanei-crm/docker-compose.prod.yml stop web api
# 承認済み旧成果物/config に戻してから、旧 runbook の起動手順を使う
```

### 9.3 文書を戻す

対象: 新文書ルートの書き込みを業務採用しない。`CUTOVER_DOCUMENT_BACKUP_DIR` は同一 parent の実 directory で、切りかえ前文書を含む。

DRYRUN:

```bash
set -a; . /etc/kanei/rollback.env; set +a
/opt/kanei-crm/scripts/nas-cutover-rollback.sh documents
```

実行:

```bash
/opt/kanei-crm/scripts/nas-cutover-rollback.sh documents --apply \
  --confirm-path "$DOCUMENT_STORAGE_DIR"
```

成功: 現行を `*.rollback-<timestamp>` として先に退避し、backup directory を rename して元 path に置く。失敗時は退避を戻す。完全に不要になった退避の削除は代表者判断後である。

### 9.4 DB を戻す

対象: 新 DB 書き込みを破棄して、§3 の検証済み backup 時点に戻す。それ以降の DB/文書データは失われる。

既存の `scripts/run-restore-drill.sh` を作り直さず呼ぶ。DRYRUN:

```bash
set -a; . /etc/kanei/rollback.env; set +a
/opt/kanei-crm/scripts/nas-cutover-rollback.sh restore-db
```

実行（空の `kanei_restore_drill_<suffix>` に対する復元と検証）:

```bash
/opt/kanei-crm/scripts/nas-cutover-rollback.sh restore-db --apply --confirm-db "$RESTORE_TARGET_DB"
```

成功: drill report の `passed=true`、`schema_preflight.ok=true`、文書 hash 不一致 0、audit append-only trigger あり。scratch DB と復元文書を消さない。

scratch の本番への載せかえは補助 script が行わない。手順を別記録として確定し、代表者承認の上で app 停止、現行 DB の安全退避、承認済み scratch の本番名への付け替え、接続設定確認、API 起動、health、traffic 戻しを行う。ここで行を手で merge しない。

### 9.5 戻せない/追加判断が要る点

- 一時停止中以外の新 DB 書き込みがあった後の backup 戻しは、その書き込みを失う。業務承認記録を先に取る。
- 0034 は空欄のままなら列/制約削除の SQL が migration comment にあるが、実値が入った後は削除で値を失う。部分 rollback を手で組まない。
- 0019/0031 の enum value 追加や過去 migration の完全な下向き rollback は単純に定義されていない。DB レベルの部分 rollback はしない。
- 初回 backup より前に入った本番データはこの Runbook では戻せない。

## 10. 見まもり

既存物だけを使う。新しい監視 service、cron、systemd timer、外部 tool はこの手順では導入しない。

| 時間帯 | 何を | 間隔 | 成功基準 | 持ち場 |
|---|---|---|---|---|
| 切りかえ直後〜15分 | health script、`compose ps`、API/Web log、audit 最新行 | operator が決めた短い間隔で手動 | API `db=ok`、Web/public ok、unhandled error 0、書き込み audit が進む | 切りかえ担当 |
| 15分〜1時間 | health script、文書 upload/download 試験（承認合成データ）、backup state | 5〜15分の代表者決定値 | 同上、失敗通知 0 | 切りかえ/運用 |
| 当日〜24時間 | `backup-health-check.sh`、primary/secondary hash、log、公開 health | 代表者が決める | backup 26時間以内（設定値による）、hash 一致、`last-health.json.passed=true` | 運用 |

既存 timer 定義は backup 本体 02:00、health 08:00、復元訓練第1土曜 03:00 だが、NAS への install/enable は別承認である。実行間隔を「決まった初期値」として採用しない。

## 11. 時間見積り

本番 NAS の実測はない。正確な見積りは「分からない」として扱う。

| 段階 | 見積り | 根拠 |
|---|---|---|
| migration | 本番データ量/I/O 未知のため分からない | 35件の内容と既存 scratch テストの存在は確認したが、本番実測値はない |
| backup/復元 | 本番規模実測は分からない | 既存資料の合成復元 RTO 約1秒は本番規模と機械が違うため採用しない |
| Docker image build/start | 分からない | R2 資料は build 成功のみ記録し、所要時間の根拠がない |
| health/traffic | 数秒〜TLS 状況によるが分からない | DNS/Tunnel/既存 Caddy の実構成が未確認 |

## 12. 要判断

- **初期 admin**: production 用の最初の admin 作成手順がない。`packages/db/src/seed.ts` は合成/テスト用であり、既知の初期パスワードを持つため本番で使わない。安全な初回 admin 発行、一時パスワード受け渡し、初回変更強制の設計が必須である。
- **入口の方式**: 既存 Caddy route 追加と compose Caddy 起動は選択が必要。両方を重ねて port 競合/証明書競合を起こさない。
- **API health**: `/api/health` が HTTP 200 のまま `db:"down"` を返す現仕様と、compose healthcheck の `status:"ok"` のみ検査は乖離がある。アプリ/ compose を直すか、外部 health script を必須にするか決める。
- **DB scratch 載せかえ**: 名前付け替えと接続先切替の正確な SQL/手順は、NAS の Postgres 権限・停止手順が確定してから承認付きで定義する。
- **監視の間隔/継続期間**: 既存 tool だけで実施するが、自動起動は導入しないため、operator の当番と間隔を決める。
- **本番 DB 名と volume 再初期化**: 既存 compose の `POSTGRES_DB` は `kanei_crm_mvp` 固定である。代表者が別名を決めた場合、空の新 volume で初期化するか compose 成果物を変えるかが必要である。既存 volume の DB 名後付け変更はしない。
