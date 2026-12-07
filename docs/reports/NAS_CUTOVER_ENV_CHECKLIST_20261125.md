# NAS 切りかえ 環境チェックリスト（値は書かない・fix）

実値はrepository/画面/log/証拠に出さない。`<REPO_DIR>`、`<COMPOSE_ENV>`、`<CUTOVER_ENV>`、`<BACKUP_ENV>`、`<HEALTH_ENV>`、`<ROLLBACK_ENV>` は代表決定placeholderである。固定path扱いにしない。

## 1. 置き場所

- 各envは代表者が決めたrepository外path、root/operation user 0600。
- shell履歴・xtrace・report・evidence に値を出さない。
- URLは `postgres://` か `postgresql://`、queryなし、DB名に空白/制御文字なし。

## 2. compose / アプリ

| 名前 | 意味 | 欠けたとき/注意 |
|---|---|---|
| `POSTGRES_PASSWORD` | DB secret | なしでcompose起動前stop。値は端末へ出さない |
| `PROD_DATABASE_URL` | APIコンテナ接続URL | なしでcompose起動前stop |
| `PUBLIC_ORIGIN` | 公開https origin | なしでAPI compose/Caddy確定不可 |
| `HTTP_BIND` / `HTTPS_BIND` | container host portへbindする **IPのみ** | compose仕様は `${VAR:-0.0.0.0}:80:80`。IP:portは不可。既存Caddyが80/443を持つNASではcompose Caddyと両立不可。入口方式が決まるまで実行禁止 |
| `DATABASE_URL` | host側 migration URL | なしでcutover script stop |
| `CUTOVER_TARGET_DB` | URLと独立に打つDB名 | なし/不一致でstop。保護名大文字小文字無視も拒否 |
| `DOCUMENT_STORAGE_DIR` | private文書root | なし・存在しない・symlink・空でない・書込不可でstop |
| `CUTOVER_REPORT_DIR` | preflight report置場 | applyで必須 |
| `CUTOVER_MIN_FREE_MB` | 空き容量下限 | 既定1024。本番値は代表判断 |
| `CUTOVER_RELEASE_TARGET` | 検収済み成果物記録 | 統合後HEAD一致確認に使う |
| `NODE_ENV`, `API_HOST`, `API_PORT`, `TRUSTED_PROXY_CIDRS`, `KANEI_API_BASE_URL`, `KANEI_WEB_BEHIND_TRUSTED_PROXY` | compose固定/導出 | 手入力せずcompose成果物を検査 |

`ALLOWED_ORIGINS` は `PUBLIC_ORIGIN` からcomposeが注入する。

## 3. cutover

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `CUTOVER_MIN_FREE_MB` | 文書・primary・secondary最低空きMB | 既定1024、非整数stop |
| `BACKUP_MAX_AGE_HOURS` | backup health許容age | 既定26。書きこみ停止後基準は別に代表決定 |
| `CUTOVER_REPORT_DIR` | schema preflight report置場 | apply必須 |
| `CUTOVER_MIGRATIONS_DIR` | test専用 fake migrations root | applyでは設定自体拒否 |

## 4. backup現行form

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `DATABASE_URL` | backup対象本番DB URL | backup script stop |
| `DOCUMENT_STORAGE_DIR` | 文書tar対象 | stop |
| `BACKUP_ROOT` | primary暗号物 | stop |
| `BACKUP_SECONDARY_ROOT` | 独立secondary（事前mount path） | stop。prune executeにも必須 |
| `BACKUP_STATE_DIR` | last-success/last-attempt/health state | 本runbookは明示必須 |
| `BACKUP_GPG_PUBLIC_KEY` | DB/文書/manifest暗号recipient | stop |
| `BACKUP_GPG_HOMEDIR` | 復元証明秘密鍵keyring | stop |
| `BACKUP_VERIFY_DATABASE_URL` | isolated scratch URL | stop |
| `BACKUP_VERIFY_ADMIN_DATABASE` | verify DB作成drop用admin DB | 既定postgres。代表決定なら設定 |
| `BACKUP_PGCONNECT_TIMEOUT` | libpq接続timeout | 既定10秒 |
| `BACKUP_RETENTION_DAYS`, `BACKUP_DAILY_KEEP`, `BACKUP_WEEKLY_KEEP`, `BACKUP_MIN_FREE_MB`, `BACKUP_PRUNE_ENABLED`, `BACKUP_PRUNE_MAX_DELETE` | 保持/空き/prune | 既存初期値は運用承認なしには採用しない |
| `BACKUP_ALERT_CMD` | backup通知command | 未設定は通知なし。2026-12-07 Q8 により当面は未設定（毎朝の人の目での確認、`ops/BACKUP_RESTORE_OPERATIONS.md` §2a） |
| `BACKUP_MAX_AGE_HOURS` | health age上限 | 既定26 |
| `BACKUP_HEALTH_ALERT_CMD` | health失敗通知command | 未設定は通知なし。2026-12-07 Q8 により当面は未設定 |
| `PGPASSWORD` | URLにpasswordがない場合のlibpq補助 | 値を端末/logに出さない。必要かはsecret設計判断 |

manifestは現行backup formで必須成果物であり、`BACKUP_MANIFEST_GPG` としてrestore drillに渡す。

## 5. health

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `CUTOVER_API_HEALTH_URL` | API直health | stop |
| `CUTOVER_WEB_HEALTH_URL` | Web直health | stop |
| `CUTOVER_PUBLIC_HEALTH_URL` | 公開入口health | 未設定ならpublic確認skip。切替判定には必須にするべきか代表判断 |
| `CUTOVER_HEALTH_TIMEOUT_MS` | request timeout | 正数以外stop。redirectは不合格 |
| `CUTOVER_HEALTH_REPORT` | JSON report path | 任意 |
| `BACKUP_HEALTH_ALERT_CMD` | health失敗通知 | 未設定通知なし。2026-12-07 Q8 により当面は未設定 |

## 6. rollback restore drill（現行form）

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `DATABASE_URL`, `CUTOVER_TARGET_DB` | 現行本番宛先と確認名 | stop/不一致。保護名拒否 |
| `DOCUMENT_STORAGE_DIR` | 現行文書root | stop |
| `CUTOVER_DOCUMENT_BACKUP_DIR` | 同parent backup文書root | stop/空ならstop |
| `CUTOVER_ROLLBACK_REPORT_DIR` | documents rollback report | apply必須 |
| `RESTORE_DATABASE_URL` | `kanei_restore_drill_*` target URL | stop/prefix不一致stop。drillがtargetをURLから作り終了時DROP |
| `RESTORE_CONFIRM_TOKEN` | 既存復元確認token | stop |
| `BACKUP_DATABASE_GPG` | DB暗号物 readable | stop |
| `BACKUP_DOCUMENTS_GPG` | 文書暗号物 readable | stop |
| `BACKUP_MANIFEST_GPG` | manifest暗号物 readable | **stop。現行form必須** |
| `RESTORE_GPG_HOMEDIR` | 復元keyring | stop |
| `RESTORE_SOURCE_STORAGE_DIR` | hash突合元 | stop |
| `DRILL_REPORT` | 失敗時report path | stop。成功時は残らないことがある |
| `RESTORE_DB_ADMIN_DATABASE` | drill作成drop用admin DB | 既定postgres |
| `BACKUP_PGCONNECT_TIMEOUT` | libpq timeout | 既定10秒、非整数はcutover前提でstop |
| `TMPDIR` | drill work root | 任意。先に権限0700で作る。60文字まで。こえると復元の確かめが終了2で止まる。短い権限限定path推奨 |

`PG_RESTORE_CMD`・`PG_DUMP_CMD`・`PGPASSFILE` の 3 つだけは、cutover が受けついだ `PG*` を消すとき（`clear_postgres_environment`）にも残り、rollback の復元（`restore-verification.sh` の任意の上書き）にそのまま効く。ほかの `PG*`・`PG_*`（`PGHOST`・`PG_PSQL_CMD` など）は消えるので、宛先は URL だけで決まる。

`RESTORE_TARGET_DB` と `RESTORED_STORAGE_DIR` は現行 drillのcaller envではなくなった。設定してもcutover rollbackは前提として要求しない。

## 7. 承認前に決まっていなければならないこと

- 書きこみ停止の方法と完了判定。
- backupが書きこみ停止後であることを示す新しさ基準。
- 本番DB rollback/promotion手順そのものとその承認。
- 新書き込みを廃棄するか残すか決める時間枠。
- 入口方式、bind IP、公開URL、監視間隔（バックアップの通知先は 2026-12-07 Q8 で決定済み: 当面は毎朝の人の目での確認）。
- 初期adminは `p7/bootstrap` 確定後。

## 8. 欠落時共通

- DRYRUNは設定不足・保護名・query・scheme・不一致・journal/SQL不一致で非0、変更0。
- applyは全confirmと前提を、最初の変更前に検査する。
- migrate/fullはbackup health passの前にDB変更へ進まない。
- restore drillはscratch targetを成功でも失敗でもDROPする。
- URL/接続文字列/passwordは出力しない。
