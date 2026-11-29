# バックアップ暗号鍵の取り扱い手順

## 原則

- 秘密鍵・パスフレーズ・接続情報をリポジトリ、CI 変数、issue、報告書、ログに入れない。
- `ops/kanei-backup.env.example` は鍵の実値を持たない。
- backup 物は GPG 公開鍵で暗号化する。復元には対応する秘密鍵が必要である。
- 鍵 ring は 0700 directory、鍵ファイルは 0600。operator 専用ユーザー以外に読ませない。
- 秘密鍵は OS の disk encryption が有効な領域か、代表者が指定する秘密管理装置に置く。NAS の共有フォルダに平文で置かない。
- 暗号化公開鍵は `/etc/kanei/backup/public-key.asc` のような設定パスで参照する。リポジトリの値としては保存しない。

## だれが持つか

1. 代表者（owner）が鍵の生成・受け渡し・廃棄を承認する。
2. 鍵管理者は最低 2 名のうち 1 名とし、実施者と確認者を分ける。
3. 現在の実装は、backup 実行ごとの自動復元証明のため `BACKUP_GPG_HOMEDIR` に対応秘密鍵があることを必須にする。したがって「秘密鍵を backup host に置かない」は現実装の設定では選べない。これを変える（自動証明を弱めて手動オフライン証明にする、鍵を分離する、retention を手動承認にする）場合は設計変更と代表者の判断が要る。現状では backup host 侵害時の影響が大きくなる点を設計リスクとして記録する。
4. 鍵管理者と backup operator が同じでない場合、backup operator は復元を単独でできないようにする。

## 生成と入れる手順（承認後）

1. 鍵管理者がネットワークから切りはなした作業環境で 4096-bit RSA（または代表者が承認した同等 curve）の鍵対を作る。expiry を設定する。
2. fingerprint を 2 名が別々に読み合わせて記録する。記録には実鍵を含めない。
3. 公開鍵だけ backup host へ持っていく。
4. 検証用秘密鍵が backup host に置かれる場合は、専用 directory を 0700、鍵を 0600 にし、backup service user だけが読めるようにする。パスフレーズ付き鍵を使う場合は systemd 環境に平文を置かず、秘密管理手段を別途承認する。
5. `BACKUP_GPG_HOMEDIR` に対応鍵があることを `gpg --homedir ... --list-keys` / `--list-secret-keys` で fingerprint 単位で確認する。fingerprint を報告に書く場合は意図して公開識別子として扱う。

## 入れかえ

- 毎年、または鍵管理者・backup host の変化・秘密鍵漏えい疑いのときに見直す。
- 新しい鍵対を作る。現在の script の `--recipient-file` は 1 recipient だけである。複数 recipient を使うには script 拡張が必要であり、その前に代表者が設計を承認する。切替までの間は新鍵単独で暗号化・検証する。
- 新しい鍵の backup が実際に復元証明を通ることを分離 DB で確認する。
- 古い鍵の backup は保持期間内に戻せるよう、古い鍵の安全な保存を続ける。
- 全旧鍵 backup が保持期間を過ぎ、復元不要を代表者が確認してから旧秘密鍵を廃棄する。公開鍵の廃棄は緊急性がない限り不要である。

## 鍵をなくしたとき

- 対応する秘密鍵がない backup は実質復元できない。これは仕様であり、回避装置を後から追加しない。
- すぐに新しい鍵対を作り、以後の backup を新しい単一 recipient で暗号化する。
- 既存 backup の保持を続けても、復元不可を代表者に明示する。隠さない。
- 秘密鍵が漏えた疑いがある場合は、既存 backup を信頼できない秘密とみなし、新鍵へ即時切替と保持データの再暗号化/廃棄方針を代表者が決める。
- 監査には日時・fingerprint 種別・承認者・影響 backup の timestamp 範囲を残す。

## 後片づけ

- 試験用鍵は一時 directory で作り、試験終了後に directory ごと消す。
- `scripts/backup-kanei.sh` の gpg は、ダンプ・文書・マニフェストの暗号化、鍵 ring の確かめと往復、復元の確かめのどれも `gpg --homedir "$BACKUP_GPG_HOMEDIR"` を使う。operator の既定 `~/.gnupg`・`GNUPGHOME` とその `gpg.conf`（`encrypt-to` など）は読まず、backup 用に汚さない（service の `ProtectHome=true` で HOME が書けなくても動く）。gpg はこの keyring の中に書くことがある（gpg-agent のソケット・ロックのファイルなど）ので、`BACKUP_GPG_HOMEDIR` は service user が書ける場所（`ReadWritePaths` の中）に置く。
- `BACKUP_GPG_HOMEDIR` そのものの `gpg.conf` も、バックアップと復元の確かめの gpg では読まない: `scripts/backup-kanei.sh` の gpg（秘密鍵の確かめ・鍵 ring の往復の暗号化と復号・ダンプ・文書・マニフェスト）と `scripts/restore-verification.sh` の gpg（3 つの復号）はどれも `--no-options` を付ける。そのため、そこに `recipient`・`hidden-recipient`・`recipient-file`・`hidden-recipient-file`・`encrypt-to`・`symmetric`・`passphrase` などがあっても、受け手は `BACKUP_GPG_PUBLIC_KEY` の鍵だけで、パスワードで開ける包みも足されない（keyring に無い鍵の `recipient`・`encrypt-to` があっても、そのために止まらない）。暗号化は `--no-encrypt-to` も付ける。gpg に要る設定（`--homedir`・`--batch`・`--trust-model always`・`--recipient-file`）は、どれもコマンドの引数で渡す。鍵 ring の `gpg-agent.conf` も読まない: `gpg-agent.conf` に `log-file` と `debug-level`（`guru` など）があると、agent が復号のたびに秘密鍵の値とセッション鍵をそのファイルに書き、`pinentry-program` があると、パスフレーズつきの鍵の復号がその program を待つため。2 つのスクリプトは、ロックを取ったあと（`scripts/restore-verification.sh` は鍵 ring を確かめたあと）、gpg を呼ぶ前に、まずその鍵束の gpg-agent だけを止め（`gpgconf --homedir` で。ほかの鍵束の agent は止めない。並行の走りは別の鍵束、`BACKUP_RESTORE_OPERATIONS.md` §11）、答えなくなるまで待ち（止まらなければ走らない）、どの gpg にも `--agent-program '<gpg-agent>|--no-options'` を付ける。そのため、前から動いていた agent は使われず、gpg が起こす agent は `--no-options` で起き、`gpg-agent.conf` を読まない。scdaemon・dirmngr は、この gpg（鍵 card も鍵 server も使わない）では起きないので、`scdaemon.conf`・`dirmngr.conf` も読まれない。パスフレーズつきの鍵を使う日が来ても、パスフレーズは `gpg.conf`・`gpg-agent.conf` ではなく、gpg の引数（`--pinentry-mode loopback` と `--passphrase-fd` など）で渡す。いまは、パスフレーズつきの鍵を置くと、復号する gpg（`scripts/backup-kanei.sh` の鍵 ring の往復の復号と、`scripts/restore-verification.sh` の 3 つの復号）が `--pinentry-mode error` を付けるので、端末から走らせても pinentry を出さず、すぐに断る（バックアップは `verification keyring cannot decrypt a test message encrypted to BACKUP_GPG_PUBLIC_KEY`、単独の復元の確かめは gpg の `decryption failed: No secret key` で止まる。この文は、受け手の秘密鍵が鍵束に無いとき（鍵束のまちがい）にも、秘密鍵にパスフレーズがあるときにも、同じに出る（stderr も rc もちがわない）。どちらかは `gpg --homedir "$RESTORE_GPG_HOMEDIR" --list-secret-keys` で受け手の秘密鍵があるかを見て分ける（あればパスフレーズ、無ければ鍵束のまちがい）。ここの英語の文は `LANG=C` のときの物で、locale によっては訳された文が出ることがある。database の段で断ると、そのあとに `pg_restore` の `input file is too short` が続く（gpg が何も渡さなかっただけで、ダンプのこわれではない）。終わりの rc は 1 か 2 になる（database の段で断ると `pipefail` で `pg_restore` の 1、manifest の段で断ると gpg の 2）。drill（`scripts/run-restore-drill.sh`）から呼ぶと、そのあとに `restore drill failed; report remains for diagnosis` が出て、rc はどちらの段でも 1 になる。このとき `DRILL_REPORT` のレポートは書かれていない（文は「残る」と言うが、断ったのは復号の段なので、まだ何も書かれていない）。パスワードと鍵の値は出さない）。暗号化と秘密鍵の一覧はパスフレーズを求めないので、`--pinentry-mode error` は暗号化と秘密鍵の一覧には付けない。
- 鍵指紋・鍵管理者名・本番保管場所そのものをこのリポジトリに書かない。実保管記録は承認された秘密管理台帳で持つ。
