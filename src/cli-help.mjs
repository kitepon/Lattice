import { TODO_INDEPENDENCE_WORKFLOW } from './todo-independence-guidance.mjs';

const ROOT_HELP = `Usage: lattice <command> [options]

Commands:
  status [--json]               Discover the current project and next action
  session-context [--json]      Session開始時の現在地を1プロセスで返す（工程状態＋並列可否）
  plan <command>                Create, compile, or verify plans
  run <command>                 Start or observe compiled runs
  event verify                  Verify a runtime event log
  todo <command>                Read and update the canonical TODO store
  sensor <command>              Initialize or synchronize the bundled sensor
  factory-diagnostics --json    Check native factory integration
  runtime-errors <command>      Inspect the local runtime error store
  bridge <command>              Configure the optional network bridge
  hooks <command>               Install and run sensor-awareness hooks
  setup [status]                AI別のMCP登録・製品hook準備・接続確認
  charts <list|source>          LATTICE_CHARTS_ROOT配下の工程表一覧と変更検知（host向け, a101）
  chart <set|repo>              工程表の名前・作成者とコード工程表のrepo（host向け, a101）
  diagrams fetch                工程の図を置くrepoを取り込む（host向け）
  diagrams compare              図のつながりとコードの違いを出す（工程表は要らない）

Environment:
  LATTICE_CHARTS_ROOT + LATTICE_PROJECT_ID  両方あれば <root>/<id> の工程表で動く。
                                            無ければ plan create / chart set が作る（git init込み）

Options:
  -h, --help                    Show help
  --version                     Show the installed version
`;

const NAMESPACE_HELP = Object.freeze({
  plan: `Usage: lattice plan <command> [options]

Commands:
  create --input <file> [--serialization-reviewed]
      # 結果へdispatch_shapeを載せる。--serialization-reviewedは互換のため受理するだけで門ではない
  create --schema --json             # 既定は最新版（v7）のJSON Schemaを返す
  create --schema-version <1|2|3|4|5|6|7> --json
  create --template --json           # 作者が書くkeyだけの最小のv7入力（各taskの purpose＝作業の結果どうなれるか、を最上段に、設計メモ＝そのための作業を書けばplan createが受理する）
  backchain --schema --json         # 最終成果から必要な機能を逆算する入力契約
  revise [--plan <key>] --input <file> [--dry-run] [--json]
      # --planは任意。入力にplan_keyが無ければ補い、違えばplan_revise_plan_key_mismatchで断る
      # 改訂後の計画の全体を、plan createと同じ形で渡す（plan create --template --jsonから始められる）。
      # 継続方針を自分で書くなら {"schema":"lattice.plan_revise_input.v1","desired":<計画>,"continuity":[...]}
  revise --schema --json
  backchain --input <file> [--dry-run] [--json]
      # 各工程の必要・提供機能を照合し、初回又は既存storeへのplan登録まで行う
  backchain --template [--plan <key>] --json
      # ゴール側から書く下書きの雛形。--planを付けると今のplanのtaskと版が入る
  backchain --draft <file> [--dry-run] [--json]
      # 下書きを下流から上流の順に書く（新規は final、既存は steps[].before が起点）。--dry-runで差分・継続・指摘を確認でき、指摘があっても登録できる
  show <plan_key> --json             # task・依存辺・phase・状態をplan本体から1コマンドで投影する
  scope-review --plan-input <file> --review <scope-review.json> --json
      # 書き終えたplanの全taskが持ち主の作業仕様の内にあるかを、登録前に検査する
  scope-review --schema --json       # review入力のJSON Schemaを返す
  compile --request <request.json>
  compile --schema --json            # lattice.run_request.v1 の JSON Schema を出す
  verify --request <request.json> --plan <plan.json>
`,
  run: `Usage: lattice run <command> [options]

Commands:
  start --request <request.json> --executor <adapter>
  start --selection pull --id <id> --plan <key> --equipment detached-worktree
  start --schema --json              # lattice.run_request.v1 の JSON Schema を出す
  intake --run .lattice/runs/<id> --task <task_id>
  intake release --run .lattice/runs/<id> --task <task_id>
  intake attach --run .lattice/runs/<id> --task <task_id> --input <worker.json>
  intake detach --run .lattice/runs/<id> --task <task_id>
  intake intervention --run .lattice/runs/<id> --task <task_id>
  intake accept --run .lattice/runs/<id> --task <task_id>
  adapter register --input <descriptor.json>
  adapter register --schema --json   # 登録入力の JSON Schema を出す
  adapter list --json
  activate --run .lattice/runs/<id>
      # 全waveが完了するまで戻らないforeground driver。別processのobserve/statusは
      # driver_stateとwaiting_onで、駆動中か・何を待っているかを投影する。
  observe --run .lattice/runs/<id>
  status --run .lattice/runs/<id>
  landing --run .lattice/runs/<id>
  resume --run .lattice/runs/<id>
  close --run .lattice/runs/<id>
  abandon --run .lattice/runs/<id> --reason <reason>
  list --json
  seam profile --run .lattice/runs/<id> --finding <digest> --input <symbols.json>
      # 記録済みfindingの切断コスト内訳を投影する（read-only）。変換を試す前の安い観測で、
      # 入力は {"concern_symbols": {"T1": ["symbol"], ...}}。閾値も可否判定も返さない。
  seam resolve --run .lattice/runs/<id> --finding <digest> --input <request.json>
      # 記録済み競合を隔離worktreeで実際に変換し、五条件を通ればseam splitと後継baseを返す。
      # 入力(lattice.runtime_seam_request.v1)へ書くのは、係争fileの中で各TODOが触るsymbolと
      # 新しい面の名前だけ。branchは動かさないので、後継baseへ進めるかは呼び出し側が決める。
`,
  event: `Usage: lattice event verify --run .lattice/runs/<id>
`,
  todo: `Usage: lattice todo <command> [options]

Read commands:
  status [--json]
  show --plan <key> --task <id> --json  # 個別ToDoと最新bounded note contextを追加操作なしで返す
  note list --plan <key> [--task <id>] --json  # note全履歴の診断面（通常read/startでは不要）
  notice list [--lane <lane>] [--include-acked] [--json]  # 着手できるようになった工程の知らせ（既定は未ackだけ。lane省略で全lane）
  blockers [--json]  # ブロック中の工程を全部返す（題・担当・理由の全文・ブロックした時刻と者・外すコマンド。読むだけ。外すのは誰でも todo unblock）
  waiters [--plan <key>] [--task <id>] [--open] [--json]  # 他の工程表から接続でこの工程表の工程を待っている工程の一覧（読むだけ。--open は今も待っているものだけ。LATTICE_CHARTS_ROOT 配下の他の工程表を読む）
  waits [--plan <key>] [--task <id>] [--all-charts] [--json]  # 待ちの全体像（読むだけ）: 待っている工程と根本原因、工程表をまたぐ循環待ち(deadlocks)と壊れた待ち(broken_waits)、各辺を外すコマンド。LATTICE_CHARTS_ROOT 配下の他の工程表を読む
  bindings [--plan <key>] [--json]   # compile_binding付きTaskをTODO identityつきで投影する
  display read [--json] [--compact] [--open]  # host表示用の工程表読取（lattice.todo_display_read_result.v1）。不整合でも断らずstateで返す。--compact は journal を activity、plan_scoped を cross_plan_dependencies に絞った lattice.todo_display_compact_result.v1（大きさは task と生きた線に比例）。--open は --compact を含み、書庫に移っていない全工程表を返し closed {trees, tasks}（書庫の分を含む）を足す lattice.todo_display_open_result.v2（member の revision と、検証済み member の snapshot を持たない。next_ready は state が verified の時だけ todo status と同じ一覧、他は null）
  display history [--json] [--limit <n>] [--before <cursor>]  # 閉じた木の task を終了の新しい順に1ページ返す（lattice.todo_display_history_result.v1。limit 既定50・最大500、next_cursor を --before へ渡して次頁）
  display source [--json]  # 安い変更検知（lattice.todo_store_display_source.v1）。変わった時だけreadする
  independence [--plan <key>] [--json]  # readyを検証済み並列・要直列・未検査へ分けて投影する
  structure --schema --json  # plan定義後に入力する論理dataflow契約をstore非依存で返す
  structure [--plan <key>] --json  # 保存済み構造をsensor再実行なしでfreshness・finding付き投影する
  seam-profile --plan <key> --file <path> [--json]  # 係争fileの切断コスト内訳を投影する（read-only）
  seam-proposal [--plan <key>] [--json]  # 記録済みseam提案をsensor無しで投影する
  verify [--plan <key>] [--archive] [--json]
  snapshot --rebuild --plan <key>
  gantt serve --port <port> [--scope live|all]  # 動的表示。opt-in済みplanは工程図と別の構造検査面を持つ
  phase status --plan <key> [--json]

Write commands:
  notice ack --lane <lane> --notice <id>[,<id>...] [--json]  # 届けた知らせに印を付ける（閉じた知らせはclosedで返す）
  archive [--json]  # 終わった工程表(開いた木の工程・未監査・未確定の構造を持たず、残る工程表と繋がっていないもの)を作業用の置き場から書庫へ移す(消さない。作業用の置き場へ戻す操作は無い)。done などの後にも自動で移る
  archive list [--before <time>] [--json]  # 書庫にファイルがある工程表。<time>はオフセット付きISO 8601
  archive export --plan <key> --to <dir> [--json]  # 1件を空か新しい<dir>へ書き出す（Storeは変えない）
  archive remove --plan <key> (--digest <digest> | --delete --before <time>) [--json]  # 書庫のファイルを消す（--digest: 写しを別に保管した / --delete: 写し無し）
  archive restore --plan <key> --from <dir> [--json]  # 書き出した写しから戻す
  compact [--plan <key>] [--limit <n>] [--json]  # 古い版を中身を失わずに縮める。plan.json・revision.json・snapshot.jsonは後継との差分(compact.json)に、記録(journal)はgzipにする。保管庫へ移した計画も含む（1回の呼び出しで合計40版まで。moreがtrueの間は再実行）
  repair-eol --json  # Git checkoutでCRLF化された既存storeをcanonical LFへ戻し、EOL保護を追加する
  dashboard adopt --json  # 衝突したproject_idの配信元rootを現在repoへ明示的に移す
  dashboard ensure --json  # daemon生存保証の冪等入口（launchd等の周期実行向け）
  dashboard remove <project_id> --json  # 登録簿から1件外す（対象repoの外からも叩ける）
  dashboard stop --json  # 常駐のdashboard（supervisorとdaemon）を止める。次の工程表書込みで再び起動する
  cause --plan <key> --task <id> (--cause <text> | --mitigation <text> --followup <plan/task>) [--json]
      # kind:"bug"のtaskに根本原因（原因: …）か緊急の止血（止血: … / 根治工程: …）をnoteで宣言する
  note --plan <key> [--task <id>] (--message <text>|--input <file>)
      # ToDoへ作業継続に必要な方針・調査結果・注意をappend-onlyで追記する
  migrate --input <extraction.json> [--serialization-reviewed] [--json]
  migrate --input <extraction.json> --dry-run --json [--serialization-reviewed]
      # 既存storeへplanを追加する（extractionからの取り込み。新規planの作成はplan create）。
      # pretty-print・digest未計算・repo内絶対pathは機械が直す。空の設計メモは拒否する。
      # 結果へdispatch_shapeを載せる。--serialization-reviewedは互換のため受理するだけで門ではない
  start --plan <key> --task <id> [--parallel-frontier|--override-reason <text> [--serial-confirmed]]
        # readyならflagなしで着手する。flagの順は問わない。
        # --parallel-frontierと--override-reasonは方針・理由の記録。
        # --serial-confirmedは互換のため受理する。いずれも門ではない
        # --function/--data-flow/--state <ref> を付けると、着手の後に図を記録する（diagrams: {recorded, failures}。着手は断らない）
        # hostがLATTICE_DIAGRAM_SNAPSHOTを渡すと、触るmoduleの図をdiagram_contextで返す
  diagrams set --plan <key> --task <id> --function <ref> --data-flow <ref> --state <ref>
        # ref = [owner/repo@][commit:]path#見出し（送信済みの図だけ）。.c4#<view id>、.c4#stateless、.machine.json#<machine id>、
        # 移し終えたmoduleは module.c4#module を3つとも指せる。記録できるのは着手中の本人（描く工程と記録済みの工程は担当と作成者も）
  diagrams need --plan <key> --task <id> --lane <drawer> [--also a,b] [--join <task>|--new <reason>]
        # 並行する工程がある時に、上流へ「図を描く工程」を1件置いて待つ（着手中の自分の工程はpendingへ戻る）
  diagrams show --plan <key> --task <id>
  retract --plan <key> --task <id> --reason <text>
        # 自分の席が記録したstartを取り消してpendingへ戻す。reopenやimportで開いた工程には
        # 取り消すstartが無いので、doneで閉じる
  block --plan <key> --task <id> --reason <text>
        # ブロックは最後の手段。待っているものが自分の工程表の工程なら predecessor add（前工程）、
        # それ以外で名指しや確認ができるもの（別の工程表の工程、予定表の確認）は connect condition add（他条件に接続）を使う
  unblock --plan <key> --task <id>
  retire --plan <key> --task <id> --reason <text>
        # 1件を閉じる。planは書き直さず、他のtaskの状態とjournalはそのまま
  add ...   # 廃止。工程の追加は plan backchain --template --plan <key> --json の下書きで書く（その結果を必要とする後工程 before を名指し、lane・phase_id・design_memo・done・reason・owns/reads・after は下書きの task / step に書ける）。plan backchain --draft <file> --dry-run --json で、同じ後工程を既に支える工程と指摘を見てから登録する
  done --plan <key> --task <id> [--message <text>] [--test-result <markdown-file>]
        # taskを閉じる。--messageの文が閉じた記録になる（省略すると既定の文）。--evidence <file>は次のminorまでの別名で、fileの文を--messageとして読む。
        # 既にdoneなら何も足さずunchanged:trueで成功する（a12）
        # 監査と構造finalizationは残作業であり、doneの門ではない
  reopen --plan <key> --task <id> --reason <text> [--override-reason <text>]
  start --plan <key> --task <id> --rebind --reason <text>  # 改訂でcarryされたin-progressへ現版のstart束縛を積み直す（ADR 0191）
  predecessor add --plan <key> --task <id> --after <plan>/<task> --reason <text>
  predecessor remove --plan <key> --task <id> --after <plan>/<task> --reason <text>
      # 前工程: 自分の工程表の工程で、先に終わっていなければこの工程に着手できないもの。同じ工程表の工程だけを取る
      # （別の工程表の工程や予定表は predecessor_target_not_same_chart で断り、connect condition を案内する）。
      # 同一plan内の辺はplan本体を軽い改訂で書き換え（plan_versionが変わる）、plan跨ぎは台帳に積む。依存の自動推定は行わない
  connect condition add --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>
  connect condition remove --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>
  connect condition resolve --plan <key> --task <id> --to schedule:<id> --message <evidence>
  connect priority --plan <key> --task <id> [--reason <text>] | --cancel [--json]
      # 接続は2つ。他条件に接続（condition）: 自分の工程表の外の条件が成り立つまで、この工程に着手できない。接続先は別の工程表の工程か、BellTeamの予定。
      # 同じ工程表の工程は condition_target_same_chart で断り、predecessor add を案内する。
      # task: は LATTICE_CHARTS_ROOT/<project_id>/.lattice を読むだけで書かない。その工程が done/retire で成立し、読めない間は接続は開いたまま。
      # schedule: はBellTeamが成立させる（予定のcommandが0で終わったら resolve）。resolve は schedule: だけ。
      # 優先接続（priority）: この工程に着手できるようになったら、いまの作業に割り込んででも知らせてほしい、という印（旧 todo wait）。
      # 知らせにwaitingが載る。記録だけで、何も止めない（着手を止めるのは接続と前工程）
  dependency connect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>
  dependency disconnect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>
      # 廃止予定（次のminorまで別名）。実行のたびに、使う命令を stderr に出す:
      # 同じ工程表なら predecessor add|remove、--from-project なら connect condition add|remove
  wait --plan <key> --task <id> [--reason <text>] | --cancel [--json]  # 廃止予定（次のminorまで別名）: connect priority
  independence mode --plan <key> --set <witness|conversation|enforced> --reason <text>
      # enforced = witness＋未宣言・古い宣言・衝突・参照なしdone・heavy段階の監査なし閉じを止める（ADR 0200）
      # このplanの調整方式（witness検証で並列するか、会話で調整するか）を記録する
  independence compile --plan <key> --input <file>  # witness setとsensorから並列可否を記録する
  independence compile --schema --json  # compileが読むwitness set（lattice.todo_witness_set.v5。read_anchorsを使う計画はv6: docs/schemas/lattice.todo_witness_set.v6.schema.json）のJSON Schema
  independence witness migrate --plan <key>  # revision後の宣言をtask migrationで写す
  independence witness list [--json]  # 未完のある全planの申告・削除予定・図を、完了した工程も含めて読む
  independence witness scaffold --template --plan <key> [--json]  # 未完の工程を並べた下書きのひな形を出す
  independence witness scaffold --schema --json  # 下書き（lattice.todo_witness_draft.v2）のJSON Schema
  independence witness scaffold --plan <key> --input <draft>  # 下書きとfresh観測から宣言を書き出す
  independence witness declare --plan <key> --task <id> [--owns <path>[#<function>][,...]] [--reads <path>[#<function>][,...]] [--writes ...]
      # 1件のtaskの行だけを宣言する（a40）。宣言済みの行でcompileまで行い、未宣言のreadyはwaiting_forに返す
  structure input --plan <key> --input <file> --dry-run --json
      # plan identity・topology・unfinished task coverage・baseline祖先を無変更で検査する
  structure input --plan <key> --input <file>
      # 検査済みplanned sourceをcanonical refへ保存する。compile成功までは有効化しない
  structure compile --plan <key> --input <file>
      # source graph・Git provenance・ToDo DAGを結合する。consistent時だけplanへimmutableに有効化する
  structure realize --plan <key> --task <id> (--planned|--realized <actual-structure.json>) [--commit <HEAD|sha>]...
      # AIはplannedどおりか実体構造だけを判断する。identity・HEAD・履歴鎖・digest・actor・時刻は機械生成する
  structure realize --plan <key> --task <id> --input <file>
      # 完全なrealization envelopeを移送・再生する互換入口
  structure finalize --plan <key> --json
      # 全対象task完了後、最終HEADと全realizationを再結合する。fresh consistentだけterminal受理へ進む
  seam-proposal compile --plan <key>  # 並列可否記録と実sensorからseam提案を記録する
  seam-proposal apply --plan <key>  # 記録済み提案を隔離worktreeで適用し五条件で採否を決める
  seam-proposal land --plan <key> --names <file>  # 採用された変換を本ツリーへ着地させる
  function-split verify --plan <key> --task <id> --commit <sha> [--base <sha>] --map <task>=<path#function>[,...]  # 関数分割工程S: 作業者の切り出しを五条件で検査して記録する
  function-split decline --plan <key> --task <id> --reason <text>  # 分けない: Sを閉じ、先に着手した工程の後ろへ他をつなぐ
  split --plan <key> --input <file>  # in-progress ToDoを抽出群とpending残差へrevisionする
  revise --plan <key> --input <file>
  revise-phase --plan <key> --input <file>
  revise-set --input <file>
  <revise|revise-phase|revise-set|migrate|structure> --schema --json
      # 実際に受理する最新契約のJSON Schemaを返す（storeを読まない）。
      # 入力が契約に合わないときは、違反フィールドのpathがerror detailへ載る
  phase review --plan <key> --phase <id> --reason <text>
  phase accept --plan <key> --phase <id> [--message <text>]
  phase reject --plan <key> --phase <id> --reason <text> [--message <text>]
  phase <accept|reject> --plan <key> --phase <id> --input <file>
  phase reopen --plan <key> --phase <id> --reason <text> [--override-reason <text>]
  phase close-unaudited --plan <key> --phase <id> --reason <text>
      # 監査せず「監査なしで閉じた」として明示的に閉じる(ADR 0148)。前提はgate_readyで、
      # acceptedへは化けない(phase_accept_dependenciesを解錠しない)
  phase baseline --reason <text> [--except <plan_key>]...
      # 現在gate_readyかつphase eventを1つも持たないPhaseを一括でclosed_unauditedへ宣言する。
      # 自動実行はしない(明示コマンドのみ)。--exceptで指定したplanは対象から除外する

Write commandsはLATTICE_TODO_ACTOR_HOST / SESSION / AGENTを受理する。
欠落、またはidentifierとして不正な値はunsetと同じに扱い（拒否しない）、host／session／agentのdefaultを使う。
agentのdefaultはLATTICE_SEAT_IDがあればその席id、なければOSのuser名。

storeだけを書き換えるcommandの末尾へ--commit-storeを付けると、共有Git lockを取得し、
生じた.lattice/todoの変更だけをcommitしてreceiptを返す。
dirtyなsourceとstore外の既存stageは保持し、store自身がdirtyなら拒否する。
ignoredな再生成artifactだけを作るindependence/seam-proposal compileは対象外。

並列可否（依存線の不在は、書き込み境界が干渉しないことを意味しない）:
${TODO_INDEPENDENCE_WORKFLOW.join('\n')}

判定していない工程は「競合が無い」ではなく「未検査」として扱われ、
todo startのadvisoryとtodo independenceの投影が、その状況と次の一歩を返す。
競合の同時起動は助言のまま。並列既定はstatusのdispatch_frontierとnext_actionが案内する。
`,
  sensor: `Usage: lattice sensor <init|sync> [path] [--json]
       lattice sensor diff <rootA> <rootB> [options] [--json]
       lattice sensor resolve <path#symbol>... [--path <root>] [--related] [--json]
       lattice sensor touched <from> [<to>] [--path <root>] [--json]

resolve: path#symbolの関数の行範囲を、維持されている索引から引く（完全一致のみ）。symbolは区切りを.でつないだ
  入れ子の名前（Bar.baz）で、pathとsymbolは最初の#で分ける。外れたらunresolvedに同じファイルの近い名前
  （nearest）と他ファイルの同名（elsewhere）を返し、終了コードは0。--relatedで直接の呼び出し元と先も添える。

touched: <from>..<to>（<to>の既定はHEAD）の差分のhunkを、変えた関数へ写す。touchedは{path, symbol, kind, start_line, end_line}、
  関数に入らない変更（import、トップ階層、消えた関数、改名、バイナリ、索引にない種類のファイル）はunattributedに
  理由つきで返し、ファイル単位の変更として扱う。<to>がHEADで作業木がcleanなら維持された索引を使い、そうでなければ
  <to>の使い捨てworktreeで新しく索引する（未commitの状態は見ない）。

diff options:
  --subtree-a <rel>     # A側をこの部分木だけに絞り、prefixを剥がしてから突き合わせる
  --subtree-b <rel>     # B側の同上（例: Latticeのsensor/とupstreamのrootを揃える）
  --map-a <from>=<to>   # A側のpath改名写像。繰り返し可（最長prefix一致で1回だけ適用）
  --map-b <from>=<to>   # B側の同上
  --limit <n>           # 明細1覧あたりの上限（既定200・0で無制限）。切った量はtruncationへ出る

突き合わせは行番号を含まない自然キー（kind|path|qualified_name|name）で行う。node idは
行番号を含むので、idで比べると数行のズレが全て偽の追加＋削除になる。辺も端点を自然キーへ
解決してから比べる。比較できなかった辺（端点がsubtree外・index不整合）はexcludedへ件数で出る。
両側のextraction versionが違う時はcomparability.statusがdegradedになる——その差分は
codeの変化だけを意味しない。
`,
  'factory-diagnostics': `Usage: lattice factory-diagnostics --json
`,
  'runtime-errors': `Usage: lattice runtime-errors <command> --json

Commands:
  snapshot [--after-cursor <n>] [--limit <n>]
  ack <cursor>
  diagnostics
  resolve <fingerprint>
  reopen <fingerprint>
  compact
  report                        未受領の記録をBugHubの受け口へ送る（送信を有効にした端末だけ）
  reporting <status|disable>
  reporting enable [--key-id <id> [--signer-cwd <dir>] [--url <url>] -- <署名者argv...>]   送信を有効にする（署名者はBugHub-ES256の署名を返すcommand）
  reporting verify              空の報告を1通送り、署名者と受け口までの経路を確かめる（記録には触れない）
`,
  bridge: `Usage: lattice bridge <command> [options] --json

Commands:
  setup --listen <IP> [--port <49152..65535|auto>] [--dashboard|--upstream <URL>] [--hub <URL>|none] [--allow-host <host>...]
  reconfigure [--listen <IP>] [--port <49152..65535|auto>] [--dashboard|--upstream <URL>] [--hub <URL>|none] [--allow-host <host>...]
  status
  disable
  register    # 現在のlisten portをreverse proxy hostへ自己登録する

registerはLATTICE_BRIDGE_REGISTRAR_SSH_HOSTとLATTICE_BRIDGE_REGISTRAR_SCRIPTが
両方設定されている時だけ動く。アドレスは送らず、remote側がssh送信元から決める。
`,
  setup: `Usage: lattice setup [status] [--host <claude|codex|grok|cursor|all>] [--json]

host省略時は既存AI設定を検出する。明示hostは初回設定を作成する。
setupは登録・hook準備・MCP接続確認まで実行する。更新後も同じコマンドを使う。
statusは設定変更をせず登録とMCP接続を診断する。
結果は機能別のverified／unsupported／disabled／failed。ready／partialはexit 0、failedだけexit 1。
Windows製品hookは未対応として返し、MCPは独立して実行する。
`,
  hooks: `Usage: lattice hooks <install|status|uninstall|emit> --host <claude|codex|cursor|antigravity|grok>
`,
});

const SUBCOMMAND_USAGE = Object.freeze({
  'setup status': 'setup status [--host <claude|codex|grok|cursor|all>] [--json]',
  status: 'status [--json]',
  'session-context': 'session-context [--json]',
  'plan create': 'plan create --input <file> [--serialization-reviewed] | --schema --json | --schema-version <1|2|3|4|5|6|7> --json | --template --json',
  'plan show': 'plan show <plan_key> --json',
  'plan scope-review': 'plan scope-review --plan-input <plan-create-or-extraction.json> --review <scope-review.json> --json | --schema --json',
  'plan backchain': 'plan backchain --input <file> [--dry-run] [--json] | --draft <file> [--dry-run] [--json] | --template [--plan <key>] --json | --schema --json',
  'plan revise': 'plan revise [--plan <key>] --input <file> [--dry-run] [--json] | --schema --json\n\n'
    + '--input: the whole desired plan in the same shape as `plan create` (start from `plan create --template --json`),\n'
    + 'or {"schema":"lattice.plan_revise_input.v1","desired":<that plan>,"continuity":[{task_id, policy: carry|reset|retire, reason}]}.\n'
    + 'Without continuity the machine computes carry/reset/retire. A plan_key with no active plan is made with `plan create`.',
  'plan compile': 'plan compile --request <request.json> | --schema --json',
  'plan verify': 'plan verify --request <request.json> --plan <plan.json>',
  'run start': 'run start --request <request.json> --executor <adapter>'
    + ' | --selection pull --id <id> --plan <key> --equipment detached-worktree | --schema --json',
  'run intake': 'run intake --run .lattice/runs/<id> --task <task_id>',
  'run intake release': 'run intake release --run .lattice/runs/<id> --task <task_id>',
  'run intake attach': 'run intake attach --run .lattice/runs/<id> --task <task_id> --input <worker.json>',
  'run intake detach': 'run intake detach --run .lattice/runs/<id> --task <task_id>',
  'run intake intervention': 'run intake intervention --run .lattice/runs/<id> --task <task_id>',
  'run intake accept': 'run intake accept --run .lattice/runs/<id> --task <task_id>',
  'run adapter register': 'run adapter register --input <descriptor.json> | --schema --json',
  'run adapter list': 'run adapter list --json',
  'run observe': 'run observe --run .lattice/runs/<id>',
  'run status': 'run status --run .lattice/runs/<id>',
  'run resume': 'run resume --run .lattice/runs/<id>',
  'run landing': 'run landing --run .lattice/runs/<id>',
  'run close': 'run close --run .lattice/runs/<id>',
  'run abandon': 'run abandon --run .lattice/runs/<id> --reason <reason>',
  'run list': 'run list --json',
  'run activate': 'run activate --run .lattice/runs/<id>\n\n'
    + '全waveが完了するまで戻らないforeground driver。別processのrun observe/statusは\n'
    + 'driver_stateとwaiting_onで、駆動中か・何を待っているかを投影する。',
  'run conflict': 'run conflict --run .lattice/runs/<id> --finding <digest>',
  'run hold': 'run hold --run .lattice/runs/<id> --finding <digest>',
  'run recompile': 'run recompile --run .lattice/runs/<id> --input <recompile-request.json>',
  'run reprocess': 'run reprocess --run .lattice/runs/<id>',
  'run finding record': 'run finding record --run .lattice/runs/<id> --checkpoint <digest> --input <candidate.json>',
  'run seam profile': 'run seam profile --run .lattice/runs/<id> --finding <digest> --input <symbols.json>',
  'run seam resolve': 'run seam resolve --run .lattice/runs/<id> --finding <digest> --input <seam-request.json>',
  'event verify': 'event verify --run .lattice/runs/<id>',
  'todo status': 'todo status [--json]',
  'todo show': 'todo show --plan <key> --task <id> --json',
  'todo note': 'todo note --plan <key> [--task <id>] (--message <text> [--message <text>...]|--input <file>) | list --plan <key> [--task <id>] --json',
  'todo cause': 'todo cause --plan <key> --task <id> (--cause <upstream mechanism and evidence> | --mitigation <stopgap> --followup <plan/task>) [--json]  # lattice.todo_cause_result.v1; bug tasks only',
  'todo note list': 'todo note list --plan <key> [--task <id>] [--json]',
  'todo notice': 'todo notice list [--lane <lane>] [--include-acked] [--json] | ack --lane <lane> --notice <id>[,<id>...] [--json]',
  'todo notice list': 'todo notice list [--lane <lane>] [--include-acked] [--json]  # lattice.todo_notice_list_result.v1',
  'todo notice ack': 'todo notice ack --lane <lane> --notice <id>[,<id>...] [--json]  # lattice.todo_notice_ack_result.v1 {acked, already, closed}',
  'todo archive': 'todo archive [--json]  # lattice.todo_archive_result.v1 {archived: [plan_key], skipped: [{plan_key, reason}]}',
  'todo archive list': 'todo archive list [--before <time>] [--json]  # lattice.todo_archive_list_result.v1 {plans: [{plan_key, bytes, finished_at, task_count, in_git}]}',
  'todo archive export': 'todo archive export --plan <key> --to <dir> [--json]  # lattice.todo_archive_export_result.v1 {plan_key, files, bytes, digest}; <dir> is empty or new',
  'todo archive remove': 'todo archive remove --plan <key> (--digest <digest> | --delete --before <time>) [--json]  # lattice.todo_archive_remove_result.v1 {outcome: removed|gone|changed}',
  'todo archive restore': 'todo archive restore --plan <key> --from <dir> [--json]  # lattice.todo_archive_restore_result.v1 {outcome: restored|present, plan_key}',
  'todo compact': 'todo compact [--plan <key>] [--limit <n>] [--json]  # lattice.todo_compact_result.v1 {plans: [{plan_key, compacted, packed, stopped, next_version, archived?}], more}。--limitは1回の合計。moreがtrueの間は再実行',
  'todo waiters': 'todo waiters [--plan <key>] [--task <id>] [--open] [--json]  # lattice.todo_waiters_result.v1 {tasks: [{plan_key, task_id, waiters: [{project_id, plan_key, task_id, kind, state, state_reason, reason, since, event_digest}]}], unread: [{project_id, reason}]}; project/plan/task name the WAITING task',
  'todo waits': 'todo waits [--plan <key>] [--task <id>] [--all-charts] [--json]  # lattice.todo_waits_result.v1 {waiting: [{task_ref, status, lane, title, direct_waits, root_causes}], deadlocks: [{id, cycle, edges, affected_downstream, charts_involved}], broken_waits, unread_charts}',
  'todo blockers': 'todo blockers [--json]  # lattice.todo_blockers_result.v1 {blockers: [{plan_key, task_id, title, lane, reason, blocked_at, blocked_by, unblock_action}]}',
  'todo wait': 'todo wait --plan <key> --task <id> [--reason <text>] | --cancel [--json]  # 廃止予定の別名: todo connect priority',
  'todo bindings': 'todo bindings [--plan <key>] [--json]',
  'todo display': 'todo display read [--json] [--compact] [--open] | history [--json] [--limit <n>] [--before <cursor>] | source [--json]  # host表示用の読取。不整合でも断らずstateで返す',
  charts: 'charts list [--json] | source [--project <id>]... [--json]  # LATTICE_CHARTS_ROOT配下の全工程表を1プロセスで読む',
  'charts list': 'charts list [--json]  # lattice.charts_list_result.v1 {charts_root, charts:[{project_id, name, created_by, created_at, source}], findings}',
  'charts source': 'charts source [--project <id>]... [--json]  # lattice.charts_source_result.v1 {charts:{<id>: <source>|null}}（--project無し=全工程表）',
  diagrams: 'diagrams fetch --repo <owner/repo> [--limit-seconds <n>] [--json]  # lattice.diagrams_fetch_result.v1。LATTICE_DIAGRAM_STORES と LATTICE_DIAGRAM_REPOS はhostが渡す',
  'diagrams compare': 'diagrams compare --model <file> --path <checkout> [--json]  # lattice.diagrams_compare_result.v1 {findings, unjudged}。違いがあってもexit 0。失敗(exit 2): DIAGRAM_MODEL_INVALID | DIAGRAM_COMPARE_INDEX_FAILED',
  'diagrams fetch': 'diagrams fetch --repo <owner/repo> [--limit-seconds <n>] [--json]  # 全branchを取り込む（初回は全履歴で制限なし、2回目からは25秒）。失敗: DIAGRAM_UNREADABLE（呼び直す）| DIAGRAM_REPO_AUTH_FAILED（hostの資格情報）| DIAGRAM_REPO_NOT_LISTED',
  chart: 'chart set [--name <text>] [--created-by <id>] [--no-code-lane <lane>[,<lane>...]] [--json] | repo bind --url <url> --branch <branch> [--json] | repo sync [--json]',
  'chart set': 'chart set [--name <text>] [--created-by <id>] [--no-code-lane <lane>[,<lane>...]] [--json]  # lattice.chart_set_result.v1（1つ以上。--no-code-lane はコードを触らない工程のlaneで、enforcedの着手の関門1-3を外す（空文字で消す）。名前は1-40字・制御文字なし。--nameが無ければ名前はそのまま。--created-byは作成者が空の時だけ）',
  'chart repo': 'chart repo bind --url <url> --branch <branch> [--json] | sync [--json]  # lattice.chart_repo_result.v1',
  'chart repo bind': 'chart repo bind --url <url> --branch <branch> [--json]  # コード工程表のrepoを記録する',
  'chart repo sync': 'chart repo sync [--json]  # depth-1 fetch、accepted_tipからだけ前進（reset/forceしない）、その後sensor。status current|synced|dirty|diverged|failed',
  'todo display read': 'todo display read [--json] [--compact] [--open]  # lattice.todo_display_read_result.v1（state: verified|unverified|last_verified|unavailable）。--compact: lattice.todo_display_compact_result.v1（journal→activity、plan_scoped→cross_plan_dependencies）。--open: lattice.todo_display_open_result.v2（--compact を含み、closed {trees, tasks}（書庫の分を含む） + next_ready。revision と検証済み member の snapshot は出さない）',
  'todo display history': 'todo display history [--json] [--limit <n>] [--before <cursor>]  # lattice.todo_display_history_result.v1 {state, verified_at, source, inconsistency, dropped_members, closed:{trees,tasks}, tasks:[{tree_id, plan_key, task_id, title, lane, phase_id, parent_task_id, design_memo, done_condition, status, done_at, finished_at, activity:{changed_at, started}}], next_cursor}（閉じた木だけ。finished_at の新しい順。limit 既定50・最大500。不正な cursor は INVALID_ARGUMENTS）',
  'todo display source': 'todo display source [--json]  # lattice.todo_store_display_source.v1（安い変更検知。変わった時だけreadする）',
  'todo independence': 'todo independence [--plan <key>] [--json] | mode --plan <key> --set <witness|conversation|enforced> --reason <text>'
    + ' | compile --plan <key> --input <file> | compile --schema --json | witness migrate --plan <key>'
    + ' | witness list [--json] | witness scaffold --template --plan <key> [--json] | witness scaffold --schema --json | witness scaffold --plan <key> --input <draft>'
    + ' | witness declare --plan <key> --task <id> [--owns <path>[#<function>][,...]] [--reads <path>[#<function>][,...]] [--writes ...]',
  'todo independence mode': 'todo independence mode --plan <key> --set <witness|conversation|enforced> --reason <text>',
  'todo structure': 'todo structure --schema --json | [--plan <key>] --json | input --plan <key> --input <file> [--dry-run --json] | compile --plan <key> --input <file> | realize --plan <key> --task <id> (--planned|--realized <actual-structure.json>) [--commit <HEAD|sha>]... | realize --plan <key> --task <id> --input <full-realization.json> | finalize --plan <key> --json',
  'todo seam-profile': 'todo seam-profile --plan <key> --file <path> [--json]',
  'todo seam-proposal': 'todo seam-proposal [--plan <key>] [--json] | compile --plan <key>',
  'todo function-split': [
    'todo function-split verify --plan <key> --task <id> --commit <sha> [--base <sha>] --map <task>=<path#function>[,...]',
    'todo function-split decline --plan <key> --task <id> --reason <text>',
  ].join('\n       lattice '),
  'todo function-split verify': 'todo function-split verify --plan <key> --task <id> --commit <sha> [--base <sha>] --map <task>=<path#function>[,...]  # ADR 0205: behaviour, tests, fresh, overlap, parallel on the commit',
  'todo function-split decline': 'todo function-split decline --plan <key> --task <id> --reason <text>  # 分割しない（ADR 0205）',
  'todo verify': 'todo verify [--plan <key>] [--archive] [--json]  # --archive: 書庫の工程表も検査する（無ければ archived_unchecked に未検査の数）',
  'todo repair-eol': 'todo repair-eol --json',
  'todo snapshot': 'todo snapshot --rebuild --plan <key>',
  'todo gantt': 'todo gantt serve --port <port> [--scope live|all]  # 動的表示のみ。静的HTML生成は廃止',
  'todo gantt serve': 'todo gantt serve --port <0..65535> [--scope live|all]  # loopback動的viewer',
  'todo dashboard': 'todo dashboard adopt --json | ensure --json | remove <project_id> --json | stop --json'
    + '  # 配信元rootの衝突を明示的に解消／登録簿から1件外す／常駐dashboardを止める',
  'todo dashboard adopt': 'todo dashboard adopt --json  # 現在repoをproject_idの配信元として明示採用',
  'todo dashboard remove': 'todo dashboard remove <project_id> --json  # 登録簿から1件外す（対象repo不在でも可）',
  'todo dashboard stop': 'todo dashboard stop --json  # 常駐のdashboard（supervisorとdaemon）を止める（次の工程表書込みで再び起動）',
  'todo phase': 'todo phase <status|review|accept|reject|reopen|close-unaudited> --plan <key> [options]'
    + ' | baseline --reason <text> [--except <plan_key>]...',
  'todo phase status': 'todo phase status --plan <key> [--json]',
  'todo phase review': 'todo phase review --plan <key> --phase <id> --reason <text>',
  'todo phase accept': 'todo phase accept --plan <key> --phase <id> [--message <text>]',
  'todo phase reject': 'todo phase reject --plan <key> --phase <id> --reason <text> [--message <text>]',
  'todo phase reopen': 'todo phase reopen --plan <key> --phase <id> --reason <text> [--override-reason <text>]',
  'todo phase close-unaudited': 'todo phase close-unaudited --plan <key> --phase <id> --reason <text>',
  'todo phase baseline': 'todo phase baseline --reason <text> [--except <plan_key>]...',
  'todo start': 'todo start --plan <key> --task <id> [--parallel-frontier|--override-reason <text>] [--function <ref> --data-flow <ref> --state <ref>]',
  'todo diagrams': ['todo diagrams set --plan <key> --task <id> --function <ref> --data-flow <ref> --state <ref>',
    'todo diagrams need --plan <key> --task <id> --lane <drawer> [--also a,b] [--join <task>|--new <reason>]',
    'todo diagrams show --plan <key> --task <id>'].join('\n'),
  'todo diagrams set': 'todo diagrams set --plan <key> --task <id> --function <ref> --data-flow <ref> --state <ref>  # lattice.todo_diagrams_result.v1。ref = [owner/repo@][commit:]path#見出し',
  'todo diagrams need': 'todo diagrams need --plan <key> --task <id> --lane <drawer> [--also a,b] [--join <task>|--new <reason>]  # lattice.todo_diagrams_need_result.v1 {drawing_task_id, created, waiting, without_set}',
  'todo diagrams show': 'todo diagrams show --plan <key> --task <id>  # lattice.todo_diagrams_show_result.v1',
  'todo retract': 'todo retract --plan <key> --task <id> --reason <text>',
  'todo block': 'todo block --plan <key> --task <id> --reason <text>'
    + '  # ブロックは最後の手段。待っているものが自分の工程表の工程なら todo predecessor add（前工程）、それ以外で名指しや確認ができるものは todo connect condition add（他条件に接続）を使う',
  'todo unblock': 'todo unblock --plan <key> --task <id>',
  'todo retire': 'todo retire --plan <key> --task <id> --reason <text>',
  'todo update': 'todo update --plan <key> --task <id> [--title <text>] [--design-memo <text>] --reason <text>  # pending task only; at least one of --title / --design-memo',
  'todo add': 'todo add  # retired: lattice plan backchain --template --plan <key> --json, then --draft <file> [--dry-run] --json',
  'todo done': 'todo done --plan <key> --task <id> [--message <text>] [--note <text>] [--test-result <markdown-file>]',
  'todo reopen': 'todo reopen --plan <key> --task <id> --reason <text> [--override-reason <text>]',
  'todo predecessor': [
    'todo predecessor add --plan <key> --task <id> --after <plan>/<task> --reason <text>',
    'todo predecessor remove --plan <key> --task <id> --after <plan>/<task> --reason <text>',
  ].join('\n       lattice '),
  'todo predecessor add': 'todo predecessor add --plan <key> --task <id> --after <plan>/<task> --reason <text>  # 前工程（同じ工程表の工程だけ）',
  'todo predecessor remove': 'todo predecessor remove --plan <key> --task <id> --after <plan>/<task> --reason <text>',
  'todo connect': [
    'todo connect condition add --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>',
    'todo connect condition remove --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>',
    'todo connect condition resolve --plan <key> --task <id> --to schedule:<id> --message <evidence>',
    'todo connect priority --plan <key> --task <id> [--reason <text>] | --cancel [--json]',
  ].join('\n       lattice '),
  'todo connect condition': [
    'todo connect condition add --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>',
    'todo connect condition remove --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>',
    'todo connect condition resolve --plan <key> --task <id> --to schedule:<id> --message <evidence>',
  ].join('\n       lattice '),
  'todo connect condition add': 'todo connect condition add --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>  # 他条件に接続（自分の工程表の外だけ）',
  'todo connect condition remove': 'todo connect condition remove --plan <key> --task <id> --to task:<project>/<plan>/<task>|schedule:<id> --reason <text>',
  'todo connect condition resolve': 'todo connect condition resolve --plan <key> --task <id> --to schedule:<id> --message <evidence>  # schedule: の接続だけ',
  'todo connect priority': 'todo connect priority --plan <key> --task <id> [--reason <text>] | --cancel [--json]  # 優先接続（旧 todo wait）。lattice.todo_connect_priority_result.v1 {state: prioritized|startable_now|not_pending|cancelled}',
  'todo dependency': [
    'todo dependency connect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>',
    'todo dependency disconnect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>',
  ].join('\n       lattice '),
  'todo dependency connect': 'todo dependency connect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>  # 廃止予定の別名: predecessor add / connect condition add',
  'todo dependency disconnect': 'todo dependency disconnect [--from-project <id>] --from-plan <key> --from-task <id> --to-plan <key> --to-task <id> --reason <text>  # 廃止予定の別名: predecessor remove / connect condition remove',
  'todo split': 'todo split --plan <key> --input <file>',
  'todo revise': 'todo revise --plan <key> --input <file> | --schema --json',
  'todo revise-phase': 'todo revise-phase --plan <key> --input <file> | --schema --json',
  'todo revise-set': 'todo revise-set --input <file> | --schema --json',
  'todo migrate': 'todo migrate --input <extraction.json> [--serialization-reviewed] [--json] | --input <extraction.json> --dry-run --json [--serialization-reviewed] | --schema --json',
  'sensor init': 'sensor init [path] [--json]',
  'sensor sync': 'sensor sync [path] [--json]',
  'sensor resolve': 'sensor resolve <path#symbol>... [--path <root>] [--related] [--json]',
  'sensor touched': 'sensor touched <from> [<to>] [--path <root>] [--json]',
  'sensor diff': 'sensor diff <rootA> <rootB> [--subtree-a <rel>] [--subtree-b <rel>]'
    + ' [--map-a <from>=<to>] [--map-b <from>=<to>] [--limit <n>] [--json]',
  'runtime-errors snapshot': 'runtime-errors snapshot [--after-cursor <n>] [--limit <n>] --json',
  'runtime-errors ack': 'runtime-errors ack <cursor> --json',
  'runtime-errors diagnostics': 'runtime-errors diagnostics --json',
  'runtime-errors resolve': 'runtime-errors resolve <fingerprint> --json',
  'runtime-errors reopen': 'runtime-errors reopen <fingerprint> --json',
  'runtime-errors compact': 'runtime-errors compact --json',
  'runtime-errors report': 'runtime-errors report --json',
  'runtime-errors reporting': 'runtime-errors reporting <status|enable [--key-id <id> [--signer-cwd <dir>] [--url <url>] -- <signer argv...>]|disable|verify> --json',
  'bridge setup': 'bridge setup --listen <IP> [--port <49152..65535|auto>] [--dashboard|--upstream <URL>] [--hub <URL>|none] [--allow-host <host>...] --json',
  'bridge reconfigure': 'bridge reconfigure [--listen <IP>] [--port <49152..65535|auto>] [--dashboard|--upstream <URL>] [--hub <URL>|none] [--allow-host <host>...] --json',
  'bridge status': 'bridge status --json',
  'bridge disable': 'bridge disable --json',
  'bridge register': 'bridge register --json',
  'hooks install': 'hooks install --host <claude|codex|cursor|antigravity|grok>',
  'hooks status': 'hooks status --host <claude|codex|cursor|antigravity|grok>',
  'hooks uninstall': 'hooks uninstall --host <claude|codex|cursor|antigravity|grok>',
  'hooks emit': 'hooks emit --host <claude|codex|cursor|antigravity|grok>',
});

function requestedNamespace(argv) {
  if (argv.length === 2 && ['-h', '--help'].includes(argv[1])) return argv[0];
  if (argv.length === 2 && argv[0] === 'help') return argv[1];
  return null;
}

function requestedSubcommand(argv) {
  if (argv.length >= 3 && ['-h', '--help'].includes(argv.at(-1))) {
    return argv.slice(0, -1).join(' ');
  }
  if (argv.length >= 3 && argv[0] === 'help') return argv.slice(1).join(' ');
  return null;
}

export function renderCliHelp(argv) {
  if (argv.length === 1 && ['-h', '--help', 'help'].includes(argv[0])) return ROOT_HELP;
  const subcommand = requestedSubcommand(argv);
  if (subcommand !== null) {
    const usage = SUBCOMMAND_USAGE[subcommand];
    return usage === undefined ? null : `Usage: lattice ${usage}\n`;
  }
  const namespace = requestedNamespace(argv);
  if (namespace === null) return null;
  // namespaceを持たない1語コマンド（status等）は、SUBCOMMAND_USAGEへ落ちる。
  // 落とさないと「存在するのに使い方を知る手段が無い」コマンドになる。
  if (NAMESPACE_HELP[namespace] !== undefined) return NAMESPACE_HELP[namespace];
  const usage = SUBCOMMAND_USAGE[namespace];
  return usage === undefined ? null : `Usage: lattice ${usage}\n`;
}
