# p7/impact-check 引きつげメモ

## 件名と順番

土台は `p8/fix1` の commit `2ace6ed7b95487bce8603982ff31fb59225c06ed`。枝は `p8/impact-check`。

`git log --reverse --format='%s' 2ace6ed7b95487bce8603982ff31fb59225c06ed..p8/impact-check` の出力:

```text
p7/impact-check setup: accept explicit scratch test databases
p7/impact-check db: guard new impact amounts as nonnegative
p7/impact-check docs: add production handoff notes
p7/impact-check test: use a valid artwork fixture
p7/impact-check test: bind the artwork proof to its PO
p7/impact-check test: complete artwork revision fixture rules
p7/impact-check test: avoid literal credential URL shapes
p7/impact-check docs: list all handoff commits
p7/impact-check tests: share the isolated database guard
p7/impact-check docs: explain final subject omission
```

この順番表は、上記 git コマンドの出力のうち、この NOTES 自身を書きかえる最後の docs commit を除いた物と 1 字もちがわないこと。最後の docs commit は、表を作ったあとに確定するため表に含めない。

## 本番・デモに当てるときの注意

- `packages/db/drizzle/meta/` の snapshot は 0024 から保守していない。`0035_snapshot.json` は 0024 にこの CHECK だけを足した物である。`drizzle-kit generate` は使わない。migration は SQL を手で書き、journal に足す。
- migration `0035_p7_impact_amount_nonnegative_check` は `ADD CONSTRAINT ... NOT VALID` だけを実行し、既存行の全件検査はしない。
- 適用前に負の古い行を数えるときは、オーナーの承認の下で読み取りだけ実行する:
  `select count(*) from artwork_revisions where impact_amount < 0`。
  0 でなくても `NOT VALID` のため migration は当てられる。その行自体は読めるが、UPDATE すると `23514` になる。いまの製品に `artwork_revisions` を UPDATE する道は無い。
- `ADD CONSTRAINT ... NOT VALID` は全行検査をしないが、短い `ACCESS EXCLUSIVE` ロックを取る。このロックを待っている間は、その表へのあとからの読み取りも書き込みも後ろに並んで止まる。本番の当て方は `npm run db:migrate` = `drizzle-kit migrate` であり、drizzle-kit が自ら接続を開くため psql の `SET lock_timeout` は効かない。drizzle-kit で当てるときは env に `PGOPTIONS='-c lock_timeout=5s'` を付ける（pg は `PGOPTIONS` を読む）。時間切れになったら、表への読み書きがすいている時にやりなおす。
- もどすときは、先に `ALTER TABLE artwork_revisions DROP CONSTRAINT IF EXISTS artwork_revisions_impact_amount_nonnegative;` を実行する。つぎに、トランザクションの中で `select count(*) from drizzle.__drizzle_migrations where created_at = 1797027960000;` を実行して **1 であること**を確かめ、1 でなければ止める。1 であるときだけ `delete from drizzle.__drizzle_migrations where created_at = 1797027960000;` を実行する。`max(id)` などで行を決めない。制約を残したまま台帳だけ削除すると、0035 は未適用とみなされ、もう一度当てると重複制約で止まる。このコメントの並びは `0034_p7_account_profile.sql` の rollback コメントに合わせた。
- 既存のマイナスの `impact_amount` 行は読み続けられる。ただし、その行を書きかえるときは新しい CHECK が適用され、マイナスのままの UPDATE は拒否される。
- `VALIDATE CONSTRAINT` は実行しない。古いマイナス行の実データ確認のうえ、負の行が 0 なら、あとでオーナーの承認を得て実行してよい。この検査は表を全部読み、`SHARE UPDATE EXCLUSIVE` を取る。
- 影響金額の API・画面の既存 0 以上検査は変えていない。この DB 制約は直接 SQL による新しい負値書き込みの追加防止である。
