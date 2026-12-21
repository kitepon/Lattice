# Lattice integration package（現行公開面）

- Updated: 2026-12-21
- 位置づけ: hostや工場へ組み込む公開面の索引。**各契約の正典は参照先ADR**であり、
  本書は所在と編入条件だけを固定する（複製しない）。
- 根拠裁定: [ADR 0051](adr/0051-rc4-phase-gate-support.md)（RC4条件付きsupport・Decision 6のcarry-over）

## 1. runtime CLI 6面の安定契約

正典: [ADR 0044 Decision 8](adr/0044-rc3-runtime-contract.md)。

- 面: `lattice plan compile / plan verify / run start / run observe / run status / event verify`
  （＋既存`--version`。`doctor --json`は[ADR 0052](adr/0052-cli-error-v2-and-doctor-retirement.md)で
  退役＝typed失敗envelopeも`lattice.cli_error.v2`（optional `detail`）へ更新済み）
- stdout=versioned JSONのみ・診断はstderr・exit 0/1/2契約・fail closed・暗黙provider fallbackなし
- envelope schema（`plan_compile_result.v1`等8種）の所有は[ADR 0045 Decision 4](adr/0045-rc3-phase-gate-support.md)
- failure envelopeは`lattice.cli_error.v2`へ統一済みで、optional `detail`を保持する。
- request契約の取得は`plan compile --schema --json`か`run start --schema --json`
  （[ADR 0123](adr/0123-runtime-contract-distribution-and-diagnosability.md)）。
  `INVALID_RUN_REQUEST`は`detail`へ`{ reason, path }`を返す。

## 2. schema一覧

正典: [ADR 0044 Decision 2](adr/0044-rc3-runtime-contract.md)（RC3所有10 schema表）＋
[ADR 0045 Decision 4](adr/0045-rc3-phase-gate-support.md)（CLI envelope 8 schema・genesis sentinel）。

- RC2公開済み継承: `lattice.boundary_verdict.v2`・`lattice.plan_graph.v2`・RC2 artifact manifest系（同名変更禁止）
- 共通規律: exact key・bounded collection・canonical serialization・SHA-256 digest・fail closed。
  field追加・意味変更はversionを上げ新ADRで裁定（in-place拡張禁止）
- 配布されるJSON Schema: `plan_create_input` v1〜v7に加え、`plan_revise_input.v1`、`plan_scope_review.v1`、
  `plan_backchain.v1`、`todo_revision.v2`、`todo_revision_set.v3`、`phase_todo_revision.v3`、
  `todo_extraction` v2〜v4、`todo_structure_*`、`todo_witness_*`、`run_request` v1・v3〜v5（既定 v5）、
  `executor_packet.v1`、`executor_receipt.v1`、`runtime_adapter_registration_input` v1〜v2、
  `runtime_adapter_capabilities.v2`を`docs/schemas/`で同梱する。
  これらのschemaの正本は配布ファイル（`package.json` `files[]`）であり、ADR 0044 Decision 2の表ではない（ADR 0123・0125）。
- TODO工程とruntime実行の相関: `todo bindings [--plan <key>] --json`が
  `lattice.todo_binding_projection.v1`を返す（[ADR 0124](adr/0124-todo-binding-projection.md)）。
  `todo_status_result`とは独立した加算の別面なので、statusの版に関わらず既存hostはそのまま動く。
- TODO工程（現行、コードの定数から確認）: 現行authoringは`lattice.plan_create_input.v7`
  （`plan create`／`plan revise --input`共通、v1〜v3は後方互換維持）、新規planは`lattice.todo_plan.v10`、`plan revise`の
  Phase revisionは`lattice.phase_todo_revision.v5`、statusは`lattice.todo_status_result.v13`を使う。
  event・snapshotの版はstore内部の記録形式で、hostは直接読まない（表示はCLIのJSONかdashboardを使う）。
  版の正本はこの索引ではなく、CLIの`--schema --json`出力と各出力の`schema`欄である。
  seatが使う面は[seat contract](architecture/seat-contract.md)が正本。
- 工程表の表示用読取（CLIのJSONだけを読むホスト向け、0.85.5）: `todo display read --json`が
  `lattice.todo_display_read_result.v1`、`todo display source --json`が`lattice.todo_store_display_source.v1`を返す。
  正本は[store display read](architecture/dfd-store-display-read.md)。
- 1件の工程の追加: `todo add`は廃止（Owner決定C、2026-12-05）。`todo add`は`INPUT_INVALID/todo_add_retired`で断り、`next_action`に`lattice plan backchain --template --plan <key> --json`と`--draft`を返す。追加は下書きの`steps[]`で、その結果を必要とする後工程`before`を名指して書く（lane・phase_id・design_memo・done・reason・owns/reads・after・複数のbeforeを書ける）。`--dry-run`の`draft.steps[].already_feeding`が同じ後工程を既に支える工程（title・lane・state）を返す。閉じるのは`todo retire`。`plan show`の各taskに`design_memo`。正本は[plan draft](architecture/dfd-plan-draft.md)。
  旧schemaは既存storeの読取・移行互換としてだけ維持する。

### 2.1 ToDo設計メモと動的工程表

- 新規authoring／抽出／revisionの各ToDoは、非空Markdownの`design_memo`を持つ。ファイル参照だけの本文を
  受理せず、実装方針を持たない時だけ正確なsentinel `NO_PLAN`を受理する。
- authoring入口は「If you have not thought through this ToDo, write exactly `NO_PLAN` in its design memo.」を
  機械可読guidanceへ含める。`NO_PLAN`は空欄を成功に見せるdefaultではなく、無計画を明示する申告である。
- `todo show`と成功する`todo start`は初期設計メモを自動返却する。append-only noteは開始後に増えた
  作業記憶の別層であり、初期設計メモを代替しない。
- 個別ToDo右ペインはあらゆる動的viewerで初期設計メモとappend-only note本文を表示する。面による
  除外は無い（ADR 0153の公開面除外は0.50.0で廃止）。
- 運用表示面は動的dashboardだけとし、project別HTMLやstatus sidecarを生成しない。
  `todo gantt`／`todo gantt status`は`STATIC_GANTT_RETIRED`で正規の動的入口を返す。
- `todo migrate --schema --json`は最新`lattice.todo_extraction.v4`を返し、`--dry-run`は書込なしで
  diagnostics、source inventory、cutover batchを検査する。検証結果は`lattice.todo_verify_result.v4`、
  foreground viewer起動結果は`lattice.todo_gantt_live_result.v3`で返す。

## 2.5 ready frontier dispatch契約

正典: [ADR 0063](adr/0063-ready-frontier-dispatch-contract.md)（frontier投影）・
[ADR 0180](adr/0180-dispatch-round-trips-are-advice.md)（往復強制の廃止）。

- `todo status`の`dispatch_frontier`は`next_ready`全件、推奨同時数、frontier digest、subset理由要否を返す。
- readyが複数でも最初の`todo start`はflagなしで通る。`--parallel-frontier`と`--override-reason`は
  方針・理由の記録であり門ではない。
- hostがagent生成と実dispatchを所有する。Latticeは全件着手完了を成功扱いせず、
  `active_set`と`next_ready`へ実状態だけを投影する。
- Phase、監査回数、task DAGをこの契約から追加・変更しない。

## 3. run store／artifact規約

正典: [ADR 0044 Decision 3](adr/0044-rc3-runtime-contract.md)（event store）・
[Decision 10](adr/0044-rc3-runtime-contract.md)（event／artifact rootの所有境界）。

- 判定・受入は保存bytesから独立再計算可能（RC3検証規律）。artifactはatomic発行・
  manifest digest照合・artifact-only verification（RC4実績: `v4-landing` 19 check green）
- 既知の未解消: `patches_bound_to_accepted_receipts`はpath照合のみ
  （[ADR 0051 Decision 4](adr/0051-rc4-phase-gate-support.md)・maintenance queue移管済み）
- 評価残（fsync耐久性・並行発行競合・多epoch CLI replay等）はADR 0045 Decision 4の非blocker列挙が正

## 4. executor adapter契約

正典: [ADR 0044 Decision 9](adr/0044-rc3-runtime-contract.md)（adapter境界・opaque handle・
packet帰属）＋[ADR 0050](adr/0050-stage1-executor-isolation-implementation.md)（実装形＝
subagent executor・packet `isolation_contract`・fingerprint境界検証・diff observer）。

- dispatchは`executor_packet.v1`必須・receiptは`packet_digest`帰属・CLIはprovider sessionを所有しない
- 実証済みadapterは`claude-implementer-subagent`のみ（単一provider＝
  [ADR 0051 Decision 2](adr/0051-rc4-phase-gate-support.md)のclaim境界。クロスprovider executorは未実証）
- adapter登録は公開面である（[ADR 0125](adr/0125-public-runtime-adapter-registry-cli.md)）。
  `run adapter register --input <file>`／`run adapter list --json`／`run adapter register --schema --json`。
  digestは利用者に手計算させず、binary・config・capabilities・自己digestをCLIが導出する。
- 決定論的な参照controllerを`lattice-scripted-adapter`として配布する
  （[ADR 0126](adr/0126-distribute-scripted-adapter-controller.md)）。公開CLIと配布binだけで
  `run activate`→実write→receipt受理→`resume`／`close`まで到達する。初回駆動は配布binを
  launch argvへ明示したmanaged runだけに効き、実dispatchの所有者はhostのままである。

## 5. Lattice Sensor同梱契約（完了）

正典: [ADR 0059](adr/0059-lattice-sensor-identity-and-tool-name-cutover.md)。

- MIT license notice・attribution維持（`sensor/LICENSE`・`sensor/NOTICE`・上流同期点の正本は`sensor/UPSTREAM.json`）
- runtimeは配布物内の`./sensor/dist`だけを直接起動し、外部CLI・外部SDKへfallbackしない
- index管理の公開入口は`lattice sensor init|sync [path] --json`、MCP入口は`lattice-mcp`
- project stateは`.lattice/sensor/`だけに作り、別製品のcache/dataを入力・移行元・fallbackとして読まない
- MCP公開toolは`lattice_sensor_*`だけ、設定は`lattice-sensor.json`、環境変数は`LATTICE_SENSOR_*`だけを使う
- standalone installer・upgrade・uninstall・独立binは配布しない

## 製品所有のAI導入入口

初回・再実行・npm更新後は`lattice setup [--host claude|codex|grok|cursor|all] --json`を使う。
host省略時は存在するAI設定directory（Claudeはuser MCP fileも）を検出し、明示hostは新規設定を作る。
`lattice setup status [--host ...] --json`は現在の登録と実接続を診断する。
共通制御は`src/setup-cli.mjs`、AI別pathは`src/setup-hosts.mjs`、JSON/TOML編集は
`src/setup-config.mjs`、stdio確認は`src/setup-mcp-probe.mjs`が所有する。

| AI | MCP設定 | macOS／Linux／WSL2 MCP | Windows native MCP | 製品sensor hook |
| --- | --- | --- | --- | --- |
| Claude | `~/.claude.json` | 対応 | 対応 | POSIX対応、Windows未対応 |
| Codex | `~/.codex/config.toml` | 対応 | 対応 | POSIX対応、Windows未対応 |
| Grok | `~/.grok/config.toml` | 対応 | 対応 | 未対応 |
| Cursor | `~/.cursor/mcp.json` | 対応 | 対応 | POSIX対応、Windows未対応 |

`CODEX_HOME`と`CLAUDE_CONFIG_DIR`はMCPとhookの両方で尊重する。Grokは`GROK_HOME`を尊重する。Windowsのhomeは
`HOME`、`USERPROFILE`、OS homeの順で解決する。MCP登録名は`lattice`を維持し、
Nodeと配布物内`bin/lattice-mcp.mjs`の絶対pathを登録する。Windowsでnpmのcmd shimや
POSIX shellを呼ばず、native Nodeを直接起動する。

JSONは既存の`jsonc-parser`、TOMLは位置情報を持つ`toml-eslint-parser`を用い、
起動用の`command`と`args`内の配布入口だけを編集する。`--path`等の追加引数、コメント、他登録、
環境変数、timeout、無効化設定は保持する。
構文破損・重複key、非stdioの同名登録、通常fileでない設定はtyped failureとし上書きしない。
変更前の設定を同じdirectoryの`.lattice-<id>.backup`付きfileへ保存し、置換後のbytesを読戻す。
同一AIへの重複setupは`SETUP_BUSY`で拒否する。プロセスが中断してlockが残った場合は、
実行終了を確認してから結果の対象directory内`.lattice-setup.lock`を除去し再実行する。
異なる製品による共有AI設定の変更とは同時実行しない。

結果は`lattice.setup_result.v1`。`hosts`の各要素が`host`、`mcp`、`hooks`を持ち、
各機能は`verified`、`unsupported`、`disabled`、`failed`を区別する。MCPは設定を読戻して
実行し、`initialize`のLattice identityと`tools/list`のsensor tool群を確認してから`verified`になる。
hookは既存installerの実行とstatus読戻しを完了してから`verified`になる。
Windows hookは`HOST_PLATFORM_UNSUPPORTED`、Grok hookは`HOST_FEATURE_UNSUPPORTED`。
未対応を含む全体結果は`partial`、失敗は`failed`、全機能verifiedだけ`ready`とし、
exitはready／partialが0、failedだけ1、用法違反は2を返す。partialは設計上の未対応と
利用者の無効化だけで、失敗を含まないため、呼び手が失敗と数えないよう0を返す。
利用者のMCP無効化は`USER_DISABLED`で残し、診断目的でも勝手に起動しない。
Grokの`disabled_mcp_servers`による名前単位の無効化も同じように扱う。
一機能の未対応や失敗で他の対応機能を省略しない。

工場はMCP設定編集、製品hook installerの個別呼出し、登録読戻しの代行をこの入口へ置換できる。
dotagentsの`lattice-gantt` hookは工程状態・ガント案内を扱う別機能であり、維持する。
setupはそのhookを移植・統合・削除しない。

## 5.1 hooks導線（sensor気づかせ導線）

対応hostの`UserPromptSubmit`（Cursorは`beforeSubmitPrompt`）で利用者が
「Latticeで工程作って」と依頼した時は、sensor indexの有無や同sessionの既読状態にかかわらず、
最終成果から機能を逆算する`lattice plan backchain --schema --json`と
`lattice plan backchain --input <file> --json`の正規導線を返す。通常のsensor案内は従来の
一回通知を維持する。AIが機能の意味を判断し、Latticeは入力契約と工程状態を所有する。

正典: [設計契約r5](evidence/2026-08-01-sah-p1-design-contract.md)。公開構文は
`lattice hooks <install|status|uninstall|emit> --host <claude|codex|cursor|antigravity|grok>`で、v1はPOSIX専用とする。
native Windowsでは`HOST_PLATFORM_UNSUPPORTED`を返し、設定やstateへ書き込まない。

- `install`はClaudeの`~/.claude/settings.json`、Codexの`~/.codex/hooks.json`、またはCursorの
  `~/.cursor/hooks.json`へ、絶対Node実行体、実在する絶対`bin/lattice.mjs`、
  `hooks emit --host <host>`からなるcanonical commandを1件だけ冪等マージする。ClaudeとCodexは
  `hooks.UserPromptSubmit`の入れ子handler、Cursorは`hooks.beforeSubmitPrompt`のflat
  `{command, timeout}`である。Cursor envelopeをClaude形へ変換せず、工場のsessionStart hookは残す。
  pathはPOSIX shellで
  argvを往復できるようquoteし、NUL・CR・LFを含むsourceは`INSTALL_SOURCE_UNRESOLVED`で拒否する。
  全hostのhandler timeout keyは`timeout: 5`であり、`timeoutSec`は書かない。Codex handlerはさらに
  `async: false`と`statusMessage: null`を持つ。Cursor handlerは`type`を持たない。成功schemaは
  `lattice.hooks_install_result.v1`、stateは`wired|already_wired`である。
- 設定更新前には既存bytesのbackupをO_EXCL・0600で作り、fileと親directoryをfsyncする。
  preimage再検証、既存fileのhard-link退避、dev/ino再検証、atomic rename、親directory fsync、
  read-backを順に通す。不在設定は`link(tmp,target)`でno-clobber作成する。通常成功時はbackupと
  displaced preimageを種類ごとに新しい5世代まで残す。commit前失敗では当回artifactだけを回収し、
  commit後に失敗した当回artifactは保持する。復元にも失敗した場合は`RESTORE_FAILED.detail`の
  `backup_path`と`displaced_path`へ両pathを返す。世代回収だけの失敗は成功結果の非致命warning
  `GENERATION_PRUNE_FAILED`として可視化する。
- install identityは`lattice.hooks_install_receipt.v1`のargv完全一致だけで判定する。receiptは
  `$XDG_STATE_HOME/lattice/hooks/installs/<host>.json`（`XDG_STATE_HOME`が絶対pathの時だけ採用し、未指定・
  相対path時は
  `$HOME/.local/state/lattice/hooks/installs/<host>.json`）に0600で置き、entry stateを
  `pending|committed`で管理する。state directoryは同一ownerかつgroup／world書込不可を検証し、
  新規directoryは0700で作る。30秒を超えたreceipt lockだけをstaleとして回収し、lock取得後に
  configを再読してpendingをcommitted化または除去する。receiptに一致しない
  `hooks emit --host <host>`形はforeign candidateとして数えるだけで、所有物と推定しない。
- `status`は`lattice.hooks_status_result.v1`の一行JSONで、`host`、`config_path`、`state`、
  `canonical_command`、`matched_handler_count`、`foreign_candidate_count`、`executable_ok`、
  `next_action`を返す（POSIX hostのみ）。stateは`wired|drift|not_wired|host_absent|unreadable`である。`wired`は現canonical handlerが
  exactに1件、foreign candidateが0件、Nodeとscriptがともに実行可能な時だけである。matchedと
  foreign candidateがともに0件なら`not_wired`、読取可能だがそれ以外なら`drift`、dir／fileを
  安全に読めなければ`unreadable`とする。AIの設定dir自体が無ければ（そのAIがこのHOMEに入っていない）
  `host_absent`とし、`install`も`HOST_NOT_PRESENT`で断るので`next_action`はnullである。
  `unreadable`と`host_absent`はexit 1、その他はexit 0である。
- `uninstall`は現canonical argvとreceiptのcommitted argvに完全一致するhandlerだけを除去し、
  wrapper内のforeign handler、metadata、順序を保持する。成功schemaは
  `lattice.hooks_uninstall_result.v1`で、`removed_count: 0`も成功である。
- 引数・platform・install／uninstallのtyped failureは`lattice.hooks_error.v1`を使う。公開codeは`USAGE`、
  `HOST_PLATFORM_UNSUPPORTED`、`HOST_NOT_PRESENT`、`INSTALL_SOURCE_UNRESOLVED`、
  `CONFIG_SYMLINK_UNSUPPORTED`、`CONFIG_UNREADABLE`、`INSTALL_RECEIPT_UNSAFE`、
  `CONFIG_WRITE_FAILED`、`RESTORE_FAILED`である。`USAGE`はexit 2、その他はexit 1である。
- `emit`は最大64KiBのJSON stdinへ非空のsession識別子と絶対作業directoryを要求する。
  Claude/Codexは`session_id`と絶対`cwd`、Cursorはそれらに加えて`conversation_id`と
  `workspace_roots[0]`を受理する。payload全体をClaude形へcanonicalizeしない。
  `LATTICE_HOOKS=off`ならstateを作らず沈黙する。git repoかつ`.lattice/sensor/` directoryがある時だけ、
  session×repoで1回だけ通知する。通知markerは7日で回収されるため、同一session×repoでも7日経過後は
  再表示されうる。Claudeは
  `INFO: このrepoにはLattice sensor index（.lattice/sensor/）があります。コード構造の調査はsensor入口（MCP: lattice_sensor_explore 等／CLI: lattice sensor）を優先できます。`
  をplain 1行、Codexは`hookSpecificOutput.hookEventName: "UserPromptSubmit"`と同じ文の
  `additionalContext`を持つ一行JSON、Cursorは`{"additional_context": <同じINFO>}`の一行JSONで返す。
  Grokは`hookSpecificOutput`形（Codexと同じ）で返す。Antigravityは`injectSteps[0].systemMessage.systemMessage`
  に同じ文を持つ`PreInvocationHookResult`（`terminationBehavior: ""`のほか上位keyを持たない）で返し、
  何も通知しない時も`{}`を返す（unknown keyは出力全体を無効にするため）。
  通知stateは同じ`$XDG_STATE_HOME/lattice/hooks`配下に置き、`.shown`は7日、`.claim`は1時間を超える
  Lattice所有名だけ回収する。非git・index不在は沈黙する。不正stdin／出力失敗は`errors.log`へ記録して
  沈黙し、記録失敗時だけ一行診断へfallbackする。git／sensor／claim／shown／回収処理の判定不能は
  記録を試みたうえで常に一行診断を出す。state root自体が利用不能なら記録せず一行診断を出す。

### 5.1.1 Antigravity・Grok

- **Antigravity**: `~/.gemini/config/hooks.json`（`HOME`に従う）のtop-level group `"lattice"`の
  `PreInvocation`へ、flatな`{type: "command", command, timeout: 5}`を1件だけ置く。他productのgroup
  （`aiterm-native`・`throughline`・`ratchet`等）とforeign handlerには触れない。stdinは
  `conversationId`（session識別子）、`cwd`（無ければ`workspacePaths[0]`）、`lastUserInput`（prompt）、
  `invocationNum`で、`PreInvocation`はmodel呼出しごとに発火するため`invocationNum === 0`の時だけ通知する。
  `lattice setup`はAntigravityを扱わない（MCP登録の対象外）。
- **Grok**: `~/.grok/hooks/lattice.json`（`GROK_HOME`に従う）へClaude形の`hooks.UserPromptSubmit`
  入れ子handlerを置く。`lattice setup --host grok`もこのhookを準備する。実機（grok 1.0.106）の確認:
  stdinは`sessionId`/`session_id`・絶対`cwd`・`prompt`等をcamelCaseとClaude形snake_caseの両方で持つ。
  **Grok 1.0.106は`UserPromptSubmit`の許可応答のstdout/`additionalContext`を捨てる**
  （公式docs 10-hooks.md「UserPromptSubmit blocks, with one gap」）ため、sensor案内はまだモデルへ届かない。
  配線は対称性のために先に置き、Grokが配送するようになった時点で効く。
  `[compat.claude] hooks`が既定（有効）のGrokは`~/.claude/settings.json`の`UserPromptSubmit`も
  同じ発話で発火する（実測: `hook_count=2`）。両方に配線されていても、通知は`session_id × repo`の
  `.claim`/`.shown`で1回に畳まれ、後に走った方は沈黙する。

実装・CLI helpとの一致と上記安全則は[test/hooks-cli.test.mjs](../test/hooks-cli.test.mjs)の51件で固定する。

## 5.5 native factory diagnosticsとruntime error store（工場必須要件・実装済み）

- diagnostics: `lattice factory-diagnostics --json`（schema `lattice.native_factory_diagnostics.v1`・
  check 5本・overall failed→exit 1・read-only・秘密なし）。正典は`src/factory-diagnostics.mjs`
- runtime error store: `lattice runtime-errors <snapshot|ack|diagnostics|resolve|reopen|compact> --json`
  （schema `lattice.runtime_errors.v1`。Caveat同型の工場契約）。**opt-in**＝工場共有config
  `~/.config/dotagents/factory-reporter.json`の`collection.enabled`か、Lattice自身の送信設定（下）の
  どちらかが有効な時だけ収集する。storeそのものは外部送信しない。
  固定catalog 5 code・fingerprint集約・cursor/ack・resolved+ack済み30日compact・owner-only検査で
  fail closed。正典は`src/runtime-errors.mjs`
  - owner-only検査: storeは本人だけが触れる形でしか使わない。確かめられなければ`store_unsafe`で止める。
    POSIXはフォルダ0700・file 0600・所有者が本人。Windows（ADR 0194）は、DACLが本人・SYSTEM・Administratorsへの
    許可だけで出来ていること（`icacls /save`のSDDLで読む。正典は`src/windows-owner-only.mjs`）。
  - 置き場: `${XDG_STATE_HOME:-~/.local/state}/lattice/runtime-errors.json`。Windowsは
    `%LOCALAPPDATA%\Lattice\runtime-errors\runtime-errors.json`で、このフォルダは継承を切って本人・SYSTEM・
    Administratorsだけに絞る。他のaccountが触れる形で中身があるフォルダは、絞らずに止める。
- runtime errorの送信（ADR 0193）: `lattice runtime-errors report --json`と
  `lattice runtime-errors reporting <status|enable|disable|verify> --json`。Lattice自身が、未受領の記録を
  BugHubの製品報告の受け口へ送る。正典は`src/runtime-error-reporting.mjs`
  - **既定では通信しない。** 署名者を設定して有効にした端末だけが送る（ADR 0207）:
    `reporting enable --key-id <key_id> [--signer-cwd <dir>] [--url <url>] -- <署名者のargv...>`
    （設定は`${XDG_CONFIG_HOME:-~/.config}/lattice/runtime-error-reporting.json`）。署名者が無ければ`signer_missing`で、
    networkへ触れない。`--key-id`と署名者のargvは対で、無ければ今の署名者を引き継ぐ。dotagentsの設定は読まない。
    宛先に既定は無い。`--url`で受け口を指定する。無ければ`not_configured`、不正なら`invalid_url`で、署名者もnetworkも動かさない。
  - Windowsの置き場は、設定が`%LOCALAPPDATA%\Lattice\runtime-error-reporting.json`。Windowsで収集を有効にするのは
    この送信設定で、dotagentsがWindowsで使う設定の置き場は読まない。
  - 端末に秘密は無い（合鍵のfileは読まない）。署名の鍵は認証仲介の中だけにあり、署名者commandを介して使う。
    Latticeは`<ts>\n<本文のSHA-256の16進>`を、storeのフォルダに置いたfileから署名者の標準入力へ渡し（pipeは使わない）、
    exit 0の標準出力（base64の生r‖s、または生の64バイト）を`Authorization: BugHub-ES256 key_id=…, ts=…, sig=…`に付ける。
    exit 1は`signer_refused`、それ以外・30秒の時間切れ・形の違う出力は`signer_failed`。署名できなければ送らず、
    記録は残り、届かなかった送信と同じく後から送り直す。
  - 本文は`schema_version`・`report_id`・`product_id`・`installed_version`・`observed_at`・`runtime_errors`・
    `resolutions`の7項目で、各記録は`snapshot`が出す項目のまま。端末名は入れない。
  - `observed_at`は、送る時刻と、載せる記録の`last_seen`・`resolved_at`のうち最も後の時刻（ADR 0195）。
    BugHubは、記録の時刻が`observed_at`より後の報告を断る。秒へ切り捨てない。
  - `reporting verify`は、記録を載せない空の報告を1通送って、署名者・署名・受け口までの経路を確かめる。
    storeの記録と受領の印には触れない。受け口は受領を記録するだけで、issueも通知も動かさない。
    受領まで確かめられた時だけ`verified`・exit 0。受け口は端末×製品ごとに1分に1回まで受ける。
  - 受領済み（storeのack）にするのは、200・`accepted: true`・`report_id`一致・`sig_alg: "ES256"`・応答の`sig`が
    BugHubの応答用公開鍵（製品に組み込む定数）で`report_id + "\n" + received_at`に合うこと、がそろった時だけ。
    そろわなければ未受領のまま残し、後から新しい`report_id`でその時点の累計を送り直す。
  - 送る時機: 故障を記録した直後と、以後のCLI実行（`hooks`を除く）の終わりに、切り離した子processで送る。
    1分に1回まで、同じ中身の送り直しは1時間に1回まで。手で打つ`report`はこの制限を見ない。
  - `LATTICE_RUNTIME_ERROR_REPORTING=0`は、既定の置き場の送信設定を読まない（試験と自動化の口）。
  - `diagnostics.collection`は`enabled`・`disabled`・`unsupported`の3値。`unsupported`は「このOSでは収集に
    対応しない」という製品の答えで、storeを本人だけに絞る方法を持たないOS（macOS・Linux・Windows以外）が返す。
    送信も`unsupported`と答える。設定が有効でも記録は作らない。`status`・`cursor`・配列・`diagnostics`の
    キーは`disabled`の時と同じ形（`not_applicable`・すべて0・空）。受け側の前提はdotagents `49709de`以降。
  - 各記録は任意の`safe_context`を持つ: `command_kind`（落ちたCLIの面。`run.list`・`todo.start`等、
    Latticeが持つ一覧の語だけ。無ければ`other`）、`error_kind`（例外の種類。一覧に無ければ`other`）、
    `cause_code`（Nodeが付けるerror code。無ければ`none`）。付ける時は3つを必ずそろえる。
    message本文・path・引数の値・stackは載せない。
    MCP起動例外の`command_kind`は`mcp.import`（内蔵server読込）、`mcp.construct`（server生成）、
    `mcp.start`（server起動）を区別し、`product_version`は配布packageの版を記録する。
    起動前のusage違反とNode版拒否、確立済みsessionのツールエラーはこの起動例外に含めない。
  - fingerprintは、`safe_context`を持つ記録では
    `sha256(product \0 component \0 error_code \0 message_template \0 command_kind \0 error_kind \0 cause_code)`、
    持たない旧記録では前の4要素だけ。dotagentsのadapterが同じ式で再計算して照合する。
  - typed契約の外へ漏れた例外（`INTERNAL_FAILURE`）は、run系と`todo`の両方で`LATTICE.CLI_INTERNAL_FAILED`として記録する。
  - 通信の失敗の扱い（[ADR 0196](adr/0196-communication-failure-classification.md)）:
    - 処理している通信の失敗（hubへの配達、BugHubへの送信、heartbeat、health確認）と取消は、記録しない。
      結果はそれぞれのreceipt・`unconfirmed`・状態の値として返す。
    - typed契約の外へ漏れた通信の失敗は、内部故障と分けて`LATTICE.CLI_TRANSPORT_UNHANDLED`として記録する。
      製品が通信の失敗を型つきで返せなかった、という対処不良の記録で、回線の修理を求めるものではない。
    - その`severity`は落ちた面で決まる。何も書き換えないと確かめた面（`run.list`・`todo.status`・`todo.verify`）は
      `warn`、ほかは`high`。ほかのerror codeは`high`。

## 6. 編入の前提条件（残余リスク恒久化・回帰条件）

正典: [ADR 0051 Decision 5](adr/0051-rc4-phase-gate-support.md)＋
[ADR 0050 Decision 5](adr/0050-stage1-executor-isolation-implementation.md)。

- subagent executor形態の適用範囲は**公開repo内容を扱うcampaignのみ**。秘匿情報を扱う場合は
  隔離HOME回帰（オーナーによる認証用意）を前提条件とする
- RC4のclaim境界（単一provider・仕様渡し再実装・小粒patch・実timeout/reject/rollback未観測）を
  引用せずに能力を語らない（ADR 0051 Decision 2）

## 7. dotagents側導入planに委ねる項目（本repoは所有しない）

core product編入後のhost/product matrix、install/verify、BugHub source登録、将来のhost移行はdotagentsが所有する。
Lattice本体のPhase、revision、Gantt、sensor公開契約は本repoのproduct contractとADRを正本とする。
