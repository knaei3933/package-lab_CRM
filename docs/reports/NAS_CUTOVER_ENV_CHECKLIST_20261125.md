# NAS 切りかえ 環境チェックリスト（値は書かない・2026-11-25）

この一覧は名前・意味・作り方・置き場所・欠落時挙動だけを扱う。実値はリポジトリに書かず、画面/ログ/証拠にも出さない。

## 1. 置き場所

- compose 用: `/etc/kanei/compose.env`、rep 0600、repository 外。
- cutover/rollback 用: `/etc/kanei/cutover.env` と `/etc/kanei/rollback.env`、rep 0600、repository 外。
- backup 用: 既存の手順どおり `/etc/kanei/backup.env`、rep 0600。
- health 用: `/etc/kanei/health.env`、rep 0600。
- shell 履歴に値を貼らない。`set -a; . file; set +a` のとき xtrace を有効にしない。

## 2. compose / アプリ

| 名前 | 意味 | 作り方/置き場所 | 欠けたとき |
|---|---|---|---|
| `POSTGRES_PASSWORD` | DB 初期化/接続用 secret | 高 entropy を secret 台帳で発行し、compose env のみへ | compose が起動前に止まる |
| `PROD_DATABASE_URL` | API コンテナの `DATABASE_URL` となる URL | host/service ポートと承認論理 DB 名を secret 台帳で作る | compose が起動前に止まる |
| `PUBLIC_ORIGIN` | 公開 https origin | 代表決定 URL を env へ | API compose が止まる；Caddy は有効な site address を持てない |
| `HTTP_BIND` / `HTTPS_BIND` | 80/443 の bind | 代表決定の競合しない bind/port を env へ | 省略すると `0.0.0.0:80/443` になり既存 listener と競合しうる |
| `DATABASE_URL` | host 側 migration/preflight の接続先 | compose URL と同じ承認 DB を指す | cutover script が止まる |
| `CUTOVER_TARGET_DB` | URL と照合する論理 DB 名 | URL から手で独立に書く | script が止まる |
| `DOCUMENT_STORAGE_DIR` | API の private 文書ルート | NAS 上に空の非 symlink directory を用意 | API と script が止まる |
| `CUTOVER_REPORT_DIR` | preflight/report 置場 | NAS の権限限定 directory を用意 | `--apply` が止まる |
| `CUTOVER_MIN_FREE_MB` | 3つの検査 path の最低空き MB | 代表決定。未設定は1024 | 非整数なら止まる |
| `NODE_ENV` / `API_HOST` / `API_PORT` / `TRUSTED_PROXY_CIDRS` / `KANEI_API_BASE_URL` / `KANEI_WEB_BEHIND_TRUSTED_PROXY` | compose が固定または導出する runtime 設定 | 手で設定しない；compose 成果物を検査する | prod guard で起動しない/内部疎通が壊れる |

`ALLOWED_ORIGINS` は compose が `PUBLIC_ORIGIN` から注入する。別名で重複設定しない。

## 3. backup

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `DATABASE_URL` | backup 対象本番 DB URL | backup script が止まる |
| `DOCUMENT_STORAGE_DIR` | tar 対象文書ルート | backup script が止まる |
| `BACKUP_ROOT` | 暗号物一次保存先 | 止まる |
| `BACKUP_SECONDARY_ROOT` | 独立二次保存先（事前 mount path） | 止まる |
| `BACKUP_STATE_DIR` | `last-success.json` 等の状態 | 未設定なら root/state を作る運用定義になるが、Runbook では明示必須 |
| `BACKUP_GPG_PUBLIC_KEY` | 暗号 recipient 公開鍵 path | 止まる |
| `BACKUP_GPG_HOMEDIR` | 復元証明用秘密鍵 keyring | 止まる |
| `BACKUP_VERIFY_DATABASE_URL` | 隔離 scratch DB URL | 止まる |
| `BACKUP_RETENTION_DAYS`, `BACKUP_DAILY_KEEP`, `BACKUP_WEEKLY_KEEP` | 保持 | 既存初期値は35日/7代/4週；運用採用は代表判断 |
| `BACKUP_MIN_FREE_MB` | 宛先最低空き | 初期1024 |
| `BACKUP_ALERT_CMD` | subject/body を stdin で受ける通知 command | 通知なしで状態/journalのみ |
| `BACKUP_MAX_AGE_HOURS` | health の上限時間 | 初期26 |
| `BACKUP_HEALTH_ALERT_CMD` | health 失敗通知 command | 通知なし |

秘密値の作り方: GPG 対は backup 用専用 keyring で作る。fingerprint/保管記録は承認された秘密管理台帳へ置く。DB URL は query なし。検証 scratch DB 名は既存 restore drill の prefix 規則に従う。

## 4. health

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `CUTOVER_API_HEALTH_URL` | API 直 `/api/health` | health script が止まる |
| `CUTOVER_WEB_HEALTH_URL` | Web 直 `/api/health` | 止まる |
| `CUTOVER_PUBLIC_HEALTH_URL` | 公開入口 health（任意だが切りかえ判定には推奨） | public 確認を skip する |
| `CUTOVER_HEALTH_TIMEOUT_MS` | request timeout | 初期5000；非正数なら止まる |
| `CUTOVER_HEALTH_REPORT` | JSON report path | report なしで stdout/終了コードのみ |

## 5. rollback / 既存復元 drill

| 名前 | 意味 | 欠けたとき |
|---|---|---|
| `CUTOVER_DOCUMENT_BACKUP_DIR` | 切りかえ前文書の同 parent backup | rollback script が止まる |
| `CUTOVER_ROLLBACK_REPORT_DIR` | documents rollback 記録 | `--apply` が止まる |
| `RESTORE_DATABASE_URL` | scratch 復元先 URL | restore drill が止まる |
| `RESTORE_TARGET_DB` | `kanei_restore_drill_*` | 止まる/prefix 検査で拒否 |
| `RESTORE_CONFIRM_TOKEN` | 既存固定 confirmation token | 止まる |
| `BACKUP_DATABASE_GPG`, `BACKUP_DOCUMENTS_GPG` | 戻す暗号物 path | 止まる |
| `RESTORE_GPG_HOMEDIR` | 復元秘密鍵 keyring | 止まる |
| `RESTORED_STORAGE_DIR` | 空/非 symlink の一時復元文書 directory | 止まる |
| `RESTORE_SOURCE_STORAGE_DIR` | hash 突合元 | 止まる |
| `DRILL_REPORT` | 復元 drill report path | 止まる |

## 6. 欠落時の共通挙動

- DRYRUN は設定不足や保護名で非 0 になり、変更加えない。
- `--apply` は confirm 値不一致で非 0 になり、変更加えない。
- URL query 有無の検査失敗時は URL/パスワードを出さず非 0。
- backup health は hash/age/report を検査し、失敗時 `last-health.json` を残す。
