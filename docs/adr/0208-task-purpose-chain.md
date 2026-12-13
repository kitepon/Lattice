# ADR 0208: 各工程に目的（purpose）を記録し、着手・操作時にゴールまでの目的の数珠繋ぎを示す

- Status: accepted
- Relates: [製品思想](../../PLAN.md)、[ToDo設計メモ必須化](0150-todo-design-memo-is-required.md)、[最終成果からの機能逆算](0199-backward-feature-authoring.md)、[目的の数珠繋ぎDFD](../architecture/dfd-purpose-chain.md)

## Context

Latticeの長所は、計画時にやるべきこと（ToDoと設計メモ）を記録しておくことで、AIの会話文脈が流れても後から作業を忘れない点にある。しかし現行の工程スキーマ（`taskV9`まで）が持つ散文欄は`title`（題名）、`design_memo`（作業内容・設計メモ）、`done_condition`（完了条件）の3つだけであり、**工程ごとの目的（`purpose`）がどこにも記録されていない**。さらに`plan_create_input.v4`〜`v6`の説明文にはスコープ逸脱防止の意図で`"without adding a product purpose"`と書かれており、目的を書かない方向へ誘導していた。

その結果、次の問題が起きやすい構造になっていた。

1. **着手時に目的を忘れたまま手だけ動かす。** 作業内容（What/How）は理解していても、その作業の結果どういう状態を実現したいのか（Why）が見えないため、仕様の行間を局所最適で埋めてチグハグな成果になりやすい。
2. **統括自身も工程の消化に躍起になり、目的を見失う。** 工程追加時や計画改訂・検収時に考えていたはずの目的が工程自体に記録・引き継がれないため、カードを`done`へ進めること自体が目的化する。
3. **別建ての機能契約だけでは工程ごとの目的の線にならない。** ADR 0199（`plan backchain`）は計画全体の`goal.purpose`と機能単位の`capability`を持つが、`plan create`／`plan revise`では記録されず、また各工程の目的がゴール工程まで一本の線として繋がって見える形にはなっていない。

役割別の複雑な権限制御や新しい別グラフを増やすのではなく、**誰もが作業着手時と工程操作時に「ゴールまでの目的の数珠繋ぎ」を一本の線で見られる**シンプルな仕組みが必要である。

## Decision

1. **全工程の登録時に`purpose`（目的）を必須とする。** 計画の新規作成（`plan create`）、逆算・工程追加（`plan backchain --draft|--input`）、計画改訂（`plan revise`）、最新の取り込み（`todo migrate`）のすべてで、各工程（`task`）に非空テキストの`purpose`を必須とする。`design_memo`の`NO_PLAN`のような無目的の逃げ値は設けない（目的の無い工程は作らない）。旧版（`todo_plan.v1`〜`v9`）の既存ストアはそのまま読めるよう維持し、旧工程は投影時に`purpose: null`とする。
2. **書く順番を「目的 → 作業」にし、問いを「実現したい状態」で対比させる。** AIが作業を先に決めてから目的欄へ作業の言い換えを書くのを防ぐため、`plan create --template`・`plan backchain --template`およびスキーマ案内では**`purpose`を最上段、その下に`title`・`kind`・`design_memo`・`done_condition`**の順で並べる。2つの欄の役割を明確に対比させる。
   - `purpose`: **作業が終わった結果、次の工程や利用者がどうなれる状態にしたいか（これが無いと何が困るか。作業手順ではなく実現したい状態）**
   - `design_memo`: **その状態を作るために行う具体的な作業**
   併せて、`plan_create_input`／`todo_extraction`スキーマ説明文の`"without adding a product purpose"`を改め、「オーナーの作業仕様外の勝手なスコープ追加は禁じるが、各工程の目的は明記する」表現へ正す。
3. **作業名（`title`）の丸写し・語尾変えを決定的に拒否する。** `purpose`が`title`（または`design_memo`）と正規化後に同一である場合や、末尾に「〜するため」「〜すること」「〜のため」「to ...」「for ...」等の定型語尾を足しただけの言い換えである場合、authoring入口で決定的に拒否（`INPUT_INVALID` / `purpose_restates_work`）し、「何をするかではなく、作業の結果どうなれる状態にしたいかを書いてください」と案内する。Lattice内にAI推論や自然言語推定は持ち込まない。
4. **既存の依存線を下流へ辿り、ゴール工程までの目的の数珠繋ぎ（`purpose_chain`）を一本の線で見せる。** 新しいグラフは作らない。計画内の既存依存関係（`from -> to`）を対象工程から下流（`to`側）へ辿り、終端のゴール工程（下流を持たないsink工程）に至る各工程の`purpose`を**`この工程の目的 → 次の工程の目的 → … → ゴール工程の目的`**として導出する。
   - **着手・参照時（作業員・統括共通）**: `lattice todo start`および`lattice todo show`の結果へ`purpose`と`purpose_chain`を同梱する。
   - **工程作成・追加・改訂・確認時（統括の工程操作）**: `lattice plan create`、`lattice plan backchain`（`--dry-run`含む）、`lattice plan revise`（`--dry-run`含む）、`lattice plan show`で作成・変更工程の`purpose_chain`を返す。登録や`dry-run`の時点で数珠繋ぎがそのまま見えるため、作業手順を書いてしまった場合の因果の不自然さが一目で浮き、工程操作時も常に目的を引き継げる。
   - **表示面**: Gantt／Dashboardの詳細ペイン最上段（設計メモより上）に目的の数珠繋ぎを表示する。

## Consequences

統括も作業員も、工程を作るとき・操作するとき・着手するときのすべてで「この作業の結果どういう状態を実現し、それが次の工程と最終ゴールへどう繋がるか」を一本の線で確認できるようになる。既存の依存DAGをそのまま使うため二重のグラフ管理は生じず、旧版ストアの後方互換も保たれる。具体的な層別契約とデータフローは[目的の数珠繋ぎDFD](../architecture/dfd-purpose-chain.md)が所有する。
