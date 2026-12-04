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

- migration `0035_p7_impact_amount_nonnegative_check` は `ADD CONSTRAINT ... NOT VALID` だけを実行し、既存行の全件検査はしない。
- 既存のマイナスの `impact_amount` 行は読み続けられる。ただし、その行を書きかえるときは新しい CHECK が適用され、マイナスのままの UPDATE は拒否される。
- `VALIDATE CONSTRAINT` は実行しない。古いマイナス行の実データ確認と、検査の実行可否は、あとでオーナーの承認を得てから決める。
- 影響金額の API・画面の既存 0 以上検査は変えていない。この DB 制約は直接 SQL による新しい負値書き込みの追加防止である。
