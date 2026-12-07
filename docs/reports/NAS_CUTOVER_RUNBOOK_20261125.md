# NAS 切りかえ Runbook（実行前定義・2026-11-25/fix）

この文書は手順の定義である。NAS・本番 DB・Docker・systemd・DNS/TLS・既存リバースプロキシへの接続、変更、起動、切りかえは行っていない。実行は代表者の承認が先である。

## 0. 対象と安全の基本

- コード起点は切りかえ用に検収されたコミット/成果物を `CUTOVER_RELEASE_TARGET` として記録して使う。本 fix 作業のブランチは `p7/cutover` である。統合後の最終承認対象と同一でなければ実行しない。
- `scripts/nas-cutover.sh` と `scripts/nas-cutover-rollback.sh` は既定が DRYRUN である。変更する実行の道は `--apply` と、あて先 DB 名/文書パスを打ちこむ確認を両方満たすときだけ動く。確認をとばす旗は追加していない（`--ack-backup-warning` は backup health の warning を人が確かめたと示すだけで、`--confirm-db` の代わりにならない）。
- 保護名は percent-decode と前後空白除去のうえ、大文字小文字を区別しないで `kanei_crm_mvp`、`kanei_crm_mvp_test`、`postgres`、`template0`、`template1` と比較する。DB名に空白・制御文字、URL query、`postgres://`/`postgresql://`以外のschemeは使えない。共通検査は `scripts/nas-cutover-common.sh` である。
- DBを変える `migrate` と `full` の apply は、必ず文書preflight・migration形一致・backup health の後にのみ進む。`BACKUP_MAX_AGE_HOURS` 内の古い成功でも health は通る。書きこみ停止後の backup であることの判定は script の外で代表基準に従う。
- この補助scriptは Docker・systemd・cron・DNS・既存 Caddy を変更しない。Docker起動・traffic切替は operator が各停止点で代表承認に従って行う。
- `<REPO_DIR>`、`<COMPOSE_ENV>`、`<CUTOVER_ENV>`、`<BACKUP_ENV>`、`<HEALTH_ENV>`、`<ROLLBACK_ENV>` は全部 placeholder である。実pathは代表者が決め、secret値は repository/log/端末に出さない。

## 1. 代表者が先に決める値

| 項目 | 変数/場所 | 未決のとき | 備考 |
|---|---|---|---|
| 公開 URL | `PUBLIC_ORIGIN`、公開 health URL | 実行禁止 | Caddy と API の `ALLOWED_ORIGINS` に同じ origin を注入する |
| HTTP/HTTPS bind IP | `HTTP_BIND`、`HTTPS_BIND` | 実行禁止 | compose は `${VAR:-0.0.0.0}:80:80` の形でIPのみ受け入れる。portはこの変数では変えられない。既存 Caddy が80/443を持つNASでは compose Caddyと両立しない |
| 入口方式 | 既存 Caddy route / compose Caddy | 実行禁止 | 両方起動するとport・証明書が競合する |
| 本番 DB URL と論理 DB 名 | `PROD_DATABASE_URL`、`DATABASE_URL`、`CUTOVER_TARGET_DB` | 実行禁止 | queryなし。URL名と独立に打つ名前が一致必須 |
| 切りかえ時間帯と作業枠 | メンテ記録 | 実行禁止 | 開始・終了・延長・連絡基準を決める |
| 書きこみ停止の方法と完了判定 | メンテ記録 | migration実行禁止 | cron/service/UI/外部jobのどれを止めるかと、停止確認方法を決める |
| backup新しさ基準 | メンテ記録 | migration実行禁止 | 書きこみ停止後であることと許容ageを区別して決める。script既定26時間は採用基準にしない |
| 戻すか捨てるか決める時間枠 | メンテ記録 | 実行禁止 | 新書き込み廃棄判断の期限と承認者を決める |
| 通知先と手段 | `BACKUP_ALERT_CMD`、`BACKUP_HEALTH_ALERT_CMD`、連絡先 | 実行禁止 | 決定済み（2026-12-07 Q8、`CEO_DECISIONS_20261207.md`）: 当面は両方未設定、毎朝の人の目での確認（`ops/BACKUP_RESTORE_OPERATIONS.md` §2a）。確認する人を決める |
| NAS上文書ルート | `DOCUMENT_STORAGE_DIR` | 実行禁止 | 実在・空・非 symlink・0700前提 |
| backup宛先・state・鍵 | `BACKUP_ROOT` 等 | 実行禁止 | primary/secondary/state、GPG公開鍵・検証keyring・manifest鍵を決める |
| 初期admin作成 | `p7/bootstrap` の確定手順 | 本番開始禁止 | seed を本番で使わない |
| 最初の admin の作り方 | `docs/operations/BOOTSTRAP_ADMIN.md` の最新手順とオーナー決定 | admin作成・公開禁止 | 新規発行か既存account載せかえか、実行者・確認者、確認方法を決める |
| はじめのパスワードを変える手段 | `docs/operations/BOOTSTRAP_ADMIN.md` の最新手順とオーナー決定 | admin作成・公開禁止 | 代表自身が初回passwordを確実に変更できる経路と、変更完了判定を決める |
| 監視間隔と継続期間 | メンテ記録 | 切りかえ禁止 | 既存tool手動確認のみ |
| 本番DB rollback/promotion手順の承認 | 別承認記録 | rollback実行禁止 | restore drillは証明のみで本番に届かない。手順自体は本書では作らない |

## 2. 前日までの点検

目的: コード・設定・backup資源・秘密名・空き容量・journal/SQL一致を、接続や変更なしに確かめる。

```bash
REPO_DIR=<代表者が承認したリポジトリpath>
CUTOVER_ENV=<代表者が決めた0600 env path>
set -a; . "$CUTOVER_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover.sh" full
```

成功: `DRYRUN passed; no state was changed`、journalとSQL数一致、空文書root、backup宛先の空き確認。DRYRUNはDBへ接続せず、backup healthのstate書き込みもしない。

失敗: 足りないenv名、保護DB名、query、scheme、不一致、容量不足、空でない文書root、journal/SQL不一致で止まる。修正まで進めない。

追加点検:

```bash
git -C "$REPO_DIR" rev-parse HEAD
npm --prefix "$REPO_DIR" ci
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" config --quiet
```

`compose config` の標準出力/失敗文を保存しない。証拠は終了コードのみにする。

## 3. DB起動

目的: migrationの前に、compose定義どおりのDBを起動しhealthyにする。本番DBをまだ書きかえない。

前提: §1のDB名・bind・volume方針、§2のcompose config、backup資源、書きこみ停止方法が決定済み。既存CRMのDBを再利用する場合は代表者が接続先と破壊影響を承認済み。

```bash
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" up -d db
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" ps db
```

成功: db healthがhealthy。失敗: API/Web/Caddy起動禁止。logを残し、volume初期化・名前・接続設定を再確認する。戻しはこの段では新serviceをdownすることだが、既存volumeを消さない。

## 4. 書きこみ停止と切りかえ前 backup

目的: 書きこみ停止を確認したうえで、検証済み復元可能な戻し点を作る。

前提: 書きこみ停止方法とbackup新しさ基準が承認済み。backup envに新formの必須名が揃っている。

```bash
BACKUP_ENV=<代表者が決めた0600 env path>
set -a; . "$BACKUP_ENV"; set +a
"$REPO_DIR/scripts/backup-kanei.sh"
"$REPO_DIR/scripts/backup-health-check.sh"
```

成功: `last-success.json` が `status=success`、`verified=true`、`secondary_copied=true`。healthが primary/secondary の DB/documents/manifest hash と復元証明 report を確認する。manifest暗号物も必要である。

事実: health は `BACKUP_MAX_AGE_HOURS`（既定26）内の最新成功を通す。書きこみ停止後に取得した backup であるかは見ない。オーナー基準が未決なら migration apply 禁止。

失敗: 新成功印を作らず `last-attempt.json` に理由を残す。ただし `retention_cleanup_failed` と `publication_cleanup_failed` は例外で、公開と成功印は済んでいる（`last-success.json` は書かれる）。`backup-health-check.sh` はこの 2 つを warning にして通す（終了 0）。切りかえの前に人がbackupの置き場を確かめる。古いbackupを消さない。

`backup-kanei.sh` の終了コード 3 は、検証済み backup の保持だけが失敗したときである。この場合は成功印が書かれており、health は warning（`warning: latest backup cleanup failed (...)`）で通る。`nas-cutover.sh` の backup 段は、この warning が出ると止まる（終了 2）。人が置き場を確かめたあと、`--apply --confirm-db ... --ack-backup-warning` をつけて同じコマンドを再実行したときだけ先へ進む。この旗は確認の代わりにはならず、`--confirm-db` も引きつづき必要である。

## 5. 文書置き場

目的: private文書rootを空・実在・非 symlink・書込可能に確認する。scriptはdirectoryを作らない。

```bash
CUTOVER_ENV=<0600 env path>
set -a; . "$CUTOVER_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover.sh" documents --apply --confirm-db "$CUTOVER_TARGET_DB"
```

成功: `cutover helper mode completed: documents`。失敗: API起動もmigration applyも進めない。directoryのowner/permission/mount/symlinkを修正する。

## 6. migration（1回だけ）

目的: 承認DBをこのbuildが要求する schema に合わせる。どの入口から DB変更applyに入っても、直前に backup health を要求する。

```bash
set -a; . "$CUTOVER_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover.sh" migrate --apply --confirm-db "$CUTOVER_TARGET_DB"
```

前提: §3 db healthy、§4 health pass、§5文書root pass。scriptはこの順を内部で強制する。

成功: `drizzle-kit migrate` 後に `run-schema-preflight.mjs` が走り、ledger行数/journal数/SQL数が一致する。reportは `CUTOVER_REPORT_DIR` に残る。

失敗: APIを起動しない。終了コードとpreflight reportを残す。DBを手で直さない。DB状態が途中失敗でどうなるかは本番実測がないため、§4のbackupから承認済みrollback手順へ戻す判断が必要である。その手順自体は未定義であり、決まるまで実行禁止。

## 7. API起動と最初のadmin作成

目的: migration済みDBと検査済み文書rootの上で、外からの通信を通す前に API だけを起動し、その上で最初のadminを安全に作る。

API起動:

```bash
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" up -d api
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" ps api
```

api が healthyになるまで待つ。Web と公開入口はまだ起動しない。

最初のadmin: §6 migration成功のあと、APIコンテナ起動確認のあと、外からの通信を通す前に実行する。migrate前や公開後には作らない。だれが実行するか、実行方法、確認方法は `docs/operations/BOOTSTRAP_ADMIN.md` の最新手順に従う。この標準道は API コンテナ内で端末付きに実行するため、非tty実行にしない。標準出力をパイプやファイルへ流さない。このrunbookから実行者名・CLI引数・確認クエリを複写しない。実行時のあて先は§6と同じ承認DBであり、既定DBに倒れない。

確認: `docs/operations/BOOTSTRAP_ADMIN.md` の最新版が定義する成功条件・終了コード・確認手順をすべて満たす。少なくとも command rc=0、代表者承認の記録、API起動後かつ公開前のadmin login可能確認を残す。そのlogin確認は、後続health段や公開後traffic確認の代わりにしない。失敗したときは、後続Web起動・traffic切替を禁止する。手でSQLを打ってaccountを修復しない。bootstrap手順書が失敗後の再実行・清掃・report保存を定義する場合、その手順に従い、結果を代表者に報告する。admin作成段の戻しは、手順書が定義する清掃と、migration失敗時と同じ承認済みbackup rollback判断に従う。本runbookは自動rollbackを行わない。

## 8. Web起動

目的: admin作成とlogin確認が通ったあとに、まだ外からの通信を通さず Web だけを起動する。

```bash
docker compose --env-file <COMPOSE_ENV> -f "$REPO_DIR/docker-compose.prod.yml" up -d web
# web healthy待ち
```

成功: `compose ps` で db/api/web healthy、直近起動logの `error`/`exception` 0。失敗: 後続serviceとtrafficを止める。logと§9 healthを残す。appのみ旧成果物に戻すか、全体停止して§4 backupで承認rollbackするか代表判断。

## 9. health確認

```bash
HEALTH_ENV=<0600 env path>
set -a; . "$HEALTH_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover-health.sh"
```

必須: `CUTOVER_API_HEALTH_URL`、`CUTOVER_WEB_HEALTH_URL`。任意: `CUTOVER_PUBLIC_HEALTH_URL`、timeout、report。APIは HTTP200 + `status=ok` + `db=ok`、Web/publicは200 + `status=ok`。redirectは不合格。API `/api/health` は、DBが落ちている・2秒以内に答えないときは HTTP 503 + `status=error` + `db=down` を返す（ログイン不要。答えは固定の項目だけで、接続文字列・エラー文は含まない）。DBが戻っても、最大5秒は前の答えが残る。

失敗: traffic切替禁止。compose の API healthcheck（`docker-compose.prod.yml`）は、イメージ内の node で同じ `/api/health` を引き、200 + `status=ok` + `db=ok` のときだけ healthy とする。Web の healthcheck は Web の `/api/health`（Web 自身の生存だけ）。このscriptはその外側からの確認で、`compose ps` の healthy と両方を満たすこと。api が healthy にならない間は web・caddy は起動待ちになる（`depends_on: service_healthy`、`start_period` 30秒）。

## 10. traffic切替

承認された入口方式だけを実行する。既存Caddyへroute追加する場合は現行config backup、構文検査、reload、旧route無効化、新route有効化、certificate結果、戻しconfig場所を記録する。compose Caddyを使う場合は既存80/443 listenerと競合しないこと、`HTTP_BIND`/`HTTPS_BIND` がIP-only仕様であること、`caddy_data` 初回性を確認する。

成功: public health、代表承認の実ログイン動作、audit進行。失敗: 検証済み旧入口へ戻し、public healthと旧業務確認で閉じる。

## 11. 見まもり

既存toolと手動確認のみ。新しい監視service/cron/timerは導入しない。

| 時間帯 | 内容 | 間隔 | 成功基準 |
|---|---|---|---|
| 切替直後〜15分 | health script、compose ps、API/Web log、audit最新行 | 代表決定の短間隔 | API db=ok、Web/public ok、error 0、audit進行 |
| 15分〜1時間 | health、承認合成文書upload/download、backup state | 代表決定5〜15分 | 同上、失敗通知0 |
| 当日〜24時間 | backup health、hash、log、public health | 代表決定 | hash一致、health pass、通知確認 |

timer定義の install/enable は別承認。26時間はhealthの既定上限であり監視間隔やRPO承認値ではない。

## 12. rollback

### 12.1 traffic/app

trafficのみ: 旧Caddy configへ戻し、検査後reload。appのみ: web/api停止、承認旧成果物/configで旧手順起動。必要なら新文書書き込みを業務採用しない判断を記録する。

### 12.2 文書

DRYRUNが全確認を先に表示する。applyは `--confirm-path` に現行文書pathを打つ。

```bash
ROLLBACK_ENV=<0600 env path>
set -a; . "$ROLLBACK_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover-rollback.sh" documents
"$REPO_DIR/scripts/nas-cutover-rollback.sh" documents --apply --confirm-path "$DOCUMENT_STORAGE_DIR"
```

現行は `*.rollback-<timestamp>` に退避し、backup directoryを元pathへrenameする。2回のrename失敗では exit 18 と退避path・手動戻し案内を出す。退避削除は代表判断後。

### 12.3 backup復元証明（本番DB変更はしない）

この段は「backupが復元できることの証明」までである。新しい `run-restore-drill.sh` は `kanei_restore_drill_*` DBを作り、成功でも失敗でも必ずDROPする。成功時に `DRILL_REPORT` を残さないことがある。`BACKUP_MANIFEST_GPG` 必須である。`RESTORE_TARGET_DB` と `RESTORED_STORAGE_DIR` は caller envではない。

DRYRUNは全確認と前提を先に検査する。applyは URL内の restore DB名を `--confirm-db` に同じ名前で打つ。

```bash
set -a; . "$ROLLBACK_ENV"; set +a
"$REPO_DIR/scripts/nas-cutover-rollback.sh" restore-db
"$REPO_DIR/scripts/nas-cutover-rollback.sh" restore-db --apply --confirm-db <kanei_restore_drill_承認suffix>
```

成功基準は command rc=0 と、作られた場合の drill出力/失敗時report。scratch DBはdrillが消す。本番DBは変わらない。`full --apply` は復元証明後に文書だけ旧へ戻る可能性があるため、DB新・文書旧の中間状態になる。これは代表者が明示に受理した場合だけ使う。両確認はdrill呼出前に検査する。

### 12.4 本番DBを古い状態へ戻す

手順は未定義であり、このbookでは実行しない。必要項目は「本番DB rollback/promotion手順の承認」である。drill証明だけでは本番は戻らない。書きこみ停止後の新DB書き込みを破棄する判断、停止・退避・promotion・接続切替・起動・health・trafficを含む手順を代表承認付きで別に確定するまで禁止。

p8/small Q9（代表の決定 2026-12-06）: その手順を決めるときは、戻した DB を API につなぐ前に全員のセッションを切る段をかならず入れる（`ops/BACKUP_RESTORE_OPERATIONS.md` §12。`restore-verification.sh` で戻せば自動）。

### 12.5 戻せない点

- backup後の新書き込みは復元時に失われる。
- 0034は実値入力後の列削除で値を失う。部分rollbackを手で組まない。
- 0019/0031などのenum追加の下向きrollbackは単純に定義されていない。
- 初回backup前の本番データは戻せない。
- 本番DB promotion手順が未定のため、backup証明だけでは業務 DB を旧時点へ戻せない。

## 13. 時間見積り

本番NAS実測はない。以下は「分からない」を採用する。

| 段階 | 見積り | 根拠 |
|---|---|---|
| migration | 分からない | journal/SQL数は確認したが、本番データ量・I/O・途中失敗実態は未測定 |
| backup/復元 | 分からない | 旧合成RTO約1秒は本番規模・機械が違い、採用しない |
| Docker image/start | 分からない | 旧資料は成功のみで所要時間根拠がない |
| health/traffic | 分からない | DNS/Tunnel/既存Caddy実構成未確認 |
| NAS作業用空き容量 | 分からない | work・backup・image・DB volumeの実測未取得 |

## 14. 要判断

- 初期admin: `p7/bootstrap` の確定を待つ。
- 入口方式と `HTTP_BIND` IP-only仕様: compose変更の要否を含めオーナー決定。
- 書きこみ停止方法と backup新しさ基準。
- rollback/promotion手順と、新書き込み廃棄判断の時間枠。
- API healthとcompose healthの乖離: `p7/health` で解消（API は DB down で 503、compose の API healthcheck は `db=ok` も必須）。caddy の healthcheck と入口方式は未決のまま。
- 監視間隔・継続期間・当番。
- 本番DB名とcompose `POSTGRES_DB=kanei_crm_mvp` 固定、volume初期化方針。
- `p7/ops` 89543e5との統合後結合試験（このbranchには実物新版がない）。
