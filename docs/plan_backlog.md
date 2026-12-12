# 保守・裁定待ちbacklog

会話やhandoffに置くと次のsessionで消える「次の一手」を、Lattice storeの工程として保持する台帳。
ここにあるのは**まだ着手していない**課題であり、着手時にscopeを裁定してから進める。
大物（campaign級）は着手時に専用planを起こし、ここのToDoはその起票をもって完了とする。

工程状態の正本はLattice storeの`backlog` plan。本書は各課題の背景と入口を持つ。

## 課題の背景

### 1. plan_lattice_ganttの残checkbox 8件の裁定

[docs/plan_lattice_gantt.md](https://github.com/kitepon/Lattice/blob/3cf648edf5ee13df9cd1d7a434ef0a00ac953bff/docs/archive/plan_lattice_gantt.md)に未消化checkboxが8件残っているが、
対応するstore plan（`phase-control-live-gantt`）は35 task全done。8件はcutover前の古い記述で、
storeに存在しない。中身は「authoring CLI実装」「SessionStart hook接続」「cutover gate」など、
**現在は実在する機能**が多く、別campaignで実現済みなのに文書だけ残った疑いが濃い。
「dotagents側アクセス配線」はdotagents所有の可能性がある。1件ずつ実態と照合し、
完了済みは完了へ、dotagents所有はdotagentsへ、未実現だけを残す裁定が要る。裁定後は
文書をarchiveへ退避する。

### 2. 実変換campaignの起票（PLAN.md第4層の後半）

`seam_candidate → code transform → re-analyze → new plan version`の**実変換**
（隔離worktreeでの実行）。seam-binding campaignで実データの`seam_candidate`が出せる状態に
なったので着手条件は揃った（[実行記録](evidence/2026-07-27-concern-declaration-first-candidate.md)）。
campaign級なので、着手時に専用planを起こす。`bounded-seam.mjs`のcaller assertion問題の解消も
このcampaignが所有する（plan_seam-proposal非目標より持越し）。

### 3. evidence receiptの複数path解決（ADR 0133 Open question 1）

同名symbolが複数fileにあると、`lattice.seam_proposal.v1`の`evidence.queries[]`が
`resolved_path`を単数しか持てないため`unknown`へ潰れ、`within`で絞る余地が無い。
実データで`tio-009:summarizeIndependence`が該当。解くには公開contract（evidence契約）の
版上げが要る。頻度を見てから、と裁定済みだが、2件目が出たら着手する。

**裁定済み（2026-07-27・[ADR 0134](adr/0134-ambiguous-symbol-receipt-narrowed-by-declared-resource.md)）。**
「2件目まで待つ」を改めて実施した。詰まっているのは頻度ではなく、正直な宣言から候補が出る
唯一の実例がこの1件で、ここが通らない限り実変換campaignの入力が探り宣言に依存し続けるためである。
`lattice.seam_proposal.v2`の`candidate_paths`で曖昧さを記録し、宣言した資源で絞る。
[実行記録](evidence/2026-07-27-honest-declaration-first-candidate.md)。

### 4. bridge daemonのdescriptor読み取りretry

bridge daemonのdescriptor読み取りにretryが無く、起動と同時に読むとraceで落ちる。
maintenance級の欠陥修理。

### 5. ADR 0132 Open questions 2〜4の再裁定

複数の非劣位候補を持つ`candidate_set` v2（OQ2）、`verification` digestを契約側で締めるか（OQ3）、
新規fileだけを作るToDoの独立性判定（OQ4）。いずれも「実データの蓄積後に裁定」と決めてある。
OQ4は新module・新doc・新test追加という実開発ToDoのかなりの割合が判定対象外になる実害があり、
再裁定の優先候補。

**裁定済み（2026-07-27・[ADR 0135](adr/0135-readjudicating-seam-proposal-open-questions.md)）。**
OQ2は保留を維持しつつ発火条件を「`multiple_incomparable_candidates`が実データで1件出たら着手」へ
明文化。OQ3は同型問題を所有する実変換campaign（課題2）へ移した。OQ4は判定対象にすると決め、
自動導出でなく宣言とした——実装は下記`creation-boundary`工程が持つ。
測定中に判定反転の欠陥を1件見つけて修理した（[実行記録](evidence/2026-07-27-bk-005-open-question-readjudication.md)）。

### 6. sensor気づかせ導線のinstall契約新設

旧Codegraphはinstall時にUserPromptSubmit hook（`codegraph prompt-hook`）を配線し、AIへsensorの存在を
気づかせていた。Codegraph吸収時にsensor本体（`lattice-mcp`）と工程表のSessionStart hookは継承したが、
この導線だけは契約化も退役処理もされず、dotagents側の端末で死に配線として発見された。そのため、
Spotterを導入していないLattice単体ユーザーにはsensorへの気づき導線が無い。

**裁定済み（2026-08-01・オーナー裁定）。** Latticeがinstall時に自前の導線を配る。参照モデルは
製品自身がhookを所有・管理するSpotter方式とし、`lattice hooks install --host claude|codex`が導線hookと
permissions断片を端末settingsへ冪等マージし、`lattice hooks status`で検証できる契約を候補とする。
Spotter併載端末で提案が二重になることは許容し、住み分け設計は行わない。契約の正典は
`docs/01_integration-package.md`に置く。dotagents側のonboardingとverify-installの追従はdotagents側waveが
所有し、本課題の範囲外とする。campaign級なので、着手時に専用planを起こし、backlogのToDoはその起票を
もって完了とする。

### 7. 宣言の膨張を観測してAIへ分割を促す（完了済み）

実装、release、終端監査まで完了。構想と受入条件は[完了履歴](https://github.com/kitepon/Lattice/blob/3cf648edf5ee13df9cd1d7a434ef0a00ac953bff/docs/archive/plan_todo-scope-expansion.md)を参照する。

## 工程

工程の状態・依存・完了証拠はLattice storeの`backlog` planが正本。以下は対応表である。

- [x] plan_lattice_ganttの残checkbox 8件を実態と照合して裁定する
- [x] 実変換campaignを起票する
- [x] seam evidence receiptの複数path解決を裁定する
- [x] bridge daemonのdescriptor読み取りへretryを入れる
- [x] ADR 0132 Open questions 2〜4を再裁定する
- [x] sensor気づかせ導線のinstall契約を専用campaignとして起票する（`sensor-awareness-hooks`）

## 導線

- 製品思想: [PLAN.md](../PLAN.md)
- 直近の裁定: [ADR 0133](adr/0133-concern-anchor-binding.md)

---

# 自己記述面のparity（ADR 0130の履行漏れ）

工程状態の正本はLattice storeの`self-description-parity` plan。

0.16.0で`concern_anchors`という能力を足したのに、**Latticeの自己記述面へ足さなかった**。
[ADR 0130](adr/0130-lattice-describes-its-own-parallelism-surface.md)は「Latticeが自分の
並列化面を自分で説明する／案内文言の単一正本」を決めており、これはその履行漏れである。

具体的に欠けているのは2箇所:

1. `TODO_INDEPENDENCE_WORKFLOW`（`lattice todo --help`とMCP instructionsへ出る宣言手順）が
   `owns／reads／writes／affected_tests`しか挙げておらず、`concern_anchors`が載っていない。
2. guidanceカタログに束縛失敗の項目が無い。`SEAM_PROPOSAL_GUIDANCE_CODES`は記録の鮮度
   （unrecorded／superseded／stale／verified）だけで、`semantic_owner_binding_missing`や
   `concern_anchor_unresolved`が出た時に次の一歩を返す口が無い。

**一番必要な瞬間——機械が「束縛できませんでした」と言った瞬間——に解決法を知らせない。**
ToDoのtitleが読めるのに入口が無かったのと同じ構図で、能力はあるのに案内が無い。
AGENTS.mdには書いたので人（AI）側のcontextには入るが、機械が黙っている状態は
ADR 0130が禁じたものそのものである。

## 工程

- [x] 宣言手順の単一正本へconcern_anchorsを載せる
- [x] 束縛失敗のunknownへguidance codeとnext_actionを与える

---

# 創作境界（新規fileだけを作るToDoの独立性判定）

工程状態の正本はLattice storeの`creation-boundary` plan。

[ADR 0135](adr/0135-readjudicating-seam-proposal-open-questions.md) Decision 3で方向を確定した。
まだ存在しないpathの`owns`は、`path_state: absent`という**決定的な観測**（filesystemのlstat結果）を
持ちながら判定対象外に落ちている。新module・新doc・新test追加という実開発ToDoのかなりの割合が
並列可否を持てない。

自動導出にはしない。観測から機械的に創作境界と読むと、pathのtypoが「必ず止まるエラー」から
「黙って通る創作境界」へ変わるためである。よって`owns`側へ創作の意思を宣言させ、宣言がある
pathだけを、fresh absentかつ`affectedTests`が空という条件の下で構造的裏付けありとして扱う。
宣言の無いabsent pathは従来どおりfail closedのままにする。prefix形（末尾`/`）は`affected`が
`unresolved`を返すため対象外とし、file単位に限る。

判定を行うのはfront endであり、front endは`lattice.run_request.v1`の`manual_witness`しか読まない。
したがって創作宣言は`lattice.todo_witness_set`（v3）と`lattice.run_request`（v2）の両方へ届く必要が
ある。後者は83箇所・30ファイルから参照される入力契約であり、campaign規模である。

## 工程

- [x] 創作宣言を入力契約へ足す（witness set v3・run_request v3）
- [x] front endが創作境界を裏付けありとして判定する
- [x] 実データで新規fileを含むplanの並列可否を出し、releaseまで通す

---

# holdからの再開（請求項7・8の後半）

工程状態の正本はLattice storeの`hold-resume` plan。

**この工程が独立して存在するのは、`io-sentinel`のst-004を定義を満たさないまま閉じたためである。**
st-004のtask定義は「実repoで早期検知から**再開**までを通し検出遅延を実測する」であり、実際に
行ったのは検知と実測だけで、再開は手つかずだった。しかも閉じた時点では実測も未了で、証拠文書
自身がそう書いていた。

差し戻そうとしたが、storeは`reopen_has_started_successor`で正しく拒否した——後継のst-005が既に
走った以上、前提が完了しなかったことにはできない。**overrideで整合gateを潰さず、未達分を新しい
工程として前へ運ぶ。** 記録された当時の判断を書き換えないのは、証拠blobの時と同じ規律である。

**停止は作ったが、再開が無い。** holdはworkerをSIGSTOPして静止を証明するところまで通る
（[ADR 0143](adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md) Decision 9）。だが
**止めたworkerの行き先が「破棄」しかない**。請求項7は「一方を停止し、他方を確定し、停止した方を
再開する」、請求項8は「双方を停止し、限定的な変換を施し、双方を再開する」と述べており、
再開はどちらの構成要件でもある。

これに気づいたのは、run終了時に停止済みworkerが残留したためである。**そこを「終了時に殺す」で
塞ごうとしたのが誤りだった**——殺すのはcleanupであって、閉じ方ではない。停止したworkerの
正しい行き先は次の二択であり、cleanupはそのどちらでもない。

| 行き先 | 意味 | 現状 |
|---|---|---|
| 再開 | 競合を解いた後、SIGCONTして続きを走らせる | **無い** |
| 破棄 | 成果を捨てる決定として終了させ、そう記録する | abandonで実装済み |

`close`は完走したrunの終了なので、そこにworkerは生きていない（`closeRunIfComplete`が全TODO
acceptedを要求するため、held workerが居ればcloseへ来ない）。daemonがsignalで落ちる経路の回収は
**事故処理であって正しい閉じ方ではない**。

再開に要るもの: SIGCONT、`epoch_rebound`との接続（rebind operationはcontrollerに在る）、
carry-over witnessとの整合、再開後のwrite lease再発行。

## path競合には直列化の道が無い（2026-07-28に判明）

**実行時に観測されるpath競合は、再計画できない。** `routeConflictTreatment`はpath findingを
既定で`intentional_serial`へ振るのに、そのtreatmentが受け付けない。

| 面 | 事実 |
|---|---|
| routing | path findingを`intentional_serial`へ振る（実測） |
| treatment契約 | `resource_id`に識別子を要求する。`null`は受けない（同一requestで変数1つだけ変えて実測） |
| recompile handler | `finding.resource_id === treatment.resource_id`を要求する |
| path finding | `resource_id`は**必ずnull**（finding契約が、path形はresource_id nullと定めている） |

したがってpath競合の行き先は`seam_transform`だけで、それも事前宣言済みtreatmentがpathを
覆う時にしか選ばれない。**請求項7の「一方を停止し、他方を確定し、停止した方を再開する」は、
実行時に見つかるpath競合に対して現状たどれない。**

**設計は存在していて、繋がれていない。** `runtime-hold-recompile.mjs`にpathを受け取って
資源idを作る`sha16`が定義されているが、どこからも呼ばれていない。動いている版は
`runtime-seam-resolve.mjs`にあり、資源idの形は`own-<kind>-<sha16(target)>`である。
front-endも同じ形を使う（実データで`own-path-f613918e7d7e237c`）。

**解決済み（2026-07-28）。** handlerがpath findingの時だけ、係争pathからfront-endと同じ形で
資源idを導出して照合するようにした。導出値との一致を要求するので、資源idを捏造できないという
元の保証は保たれる。finding契約（path形はresource_id null）は変えていない。

## scope違反は、そもそも止める事象ではなかった（2026-07-28に裁定）

**宣言境界は計画時の予測であって、workerを閉じ込める制約ではない。** 範囲内へ無理に押し込めると
workerの自由度が落ち、成果の品質が下がる。だから自由に書かせ、**実際の足跡が他の走行中TODOと
ぶつかった時にだけ**止めて処置する——請求項7と請求項8はそのための構成である。

よって単独のscope警報——誰の領分とも重なっていない宣言外の書き込み——はhold経路へ運ばない。
競合ではなく、**予測が実態より狭かったという情報**である。記録は残るので再計画の材料としては
失われない。

**scope違反に処置が無いのは欠落ではなく、止めるべき事象ではないことの現れだった。**
止めるべきでないものを止めていたので、当てる処置が無かった。第三のmodeを足そうとしていたのは
逆方向である。

なお、正しくコンパイルされた並列planではoverlapは必ずscope違反を伴う（宣言が互いに素だから
こそ並列に走れるので、他人のscopeへ書くなら必ず自分のscopeの外になる）。両方立つ時、処置が
あるのはoverlapの側である。

## rebindを実runで通した（2026-07-28）

`epoch_rebind`——走っているworkerを後継epochへ繋ぎ直す面——には実runの被覆がゼロだった。
契約もcodeも揃っていたが、通した実績が無かった。通そうとして、いずれも一度も実行されて
いなかったために露出していなかった欠陥が2件出た。

| 症状 | 原因 |
|---|---|
| `Cannot read properties of null (reading 'packet_digest')` | rebind ackが`task.receipt`を読んでいた。**holdされたworkerにreceiptは無い**——作業を終えていないから止められている |
| `durable Direct OS binding不足: unknown` | `resolveObservationBinding`がrunning bindingしか受けなかった。rebind経路は`kind: 'rebind'`でackだけを渡す |

実runの結果（[受入test](../test/integration/hold-resume.integration.mjs)）:

```
finding: observed_write_conflict | T1,T2 | src/alpha.mjs
epoch_rebind_acknowledged
workers_resumed: {"resumed_todo_ids": ["T3"]}
epoch_rebound, intake_resumed

T1 Ts（停止のまま）  T2 Ts（停止のまま）  T3 消滅（再開して完走）
```

**請求項7の「一方を停止し、他方を確定し、停止した方を再開する」が実runで成立した。**

## seam変換は、実行時競合の形を受け取れない（2026-07-28に判明）

請求項8（双方停止・限定的変換・双方再開）を実runで通そうとして、宣言の段階で止まった。

`lattice.runtime_seam_request.v1`は各TODOが係争fileの中で触るsymbolを`concern_symbols`で
宣言する。これは`concern_anchors`へ写り、その`within`は**自分が`owns`で主張している資源に
限る**（`todo-independence-contracts.mjs`。「所有していない資源の内側に担当を主張させない」）。

**ところが実行時のpath競合は、片方がその資源を所有していないから起きる。** 宣言外へ書いた側は
係争fileを`owns`に持たないので、`concern_anchors`を宣言できない。よって
`witness_set_invalid`で止まる。

| レーン | 想定している競合 | 実行時競合では |
|---|---|---|
| seam変換（請求項8） | 両者が係争資源を**宣言している**（計画時に見える競合） | 片方が宣言していない → 宣言不能 |
| 直列化（請求項7） | 資源idで束ねる | path findingに資源idが無い → 導出で解決済み |

**seam変換は計画時に見えている競合のために作られている。** 両者が同じ資源を宣言し、compileが
競合と判定し、それを分割する——という流れである。実行時に発覚する競合は、その前提を満たさない。

### 裁定が要ること

実行時competitionへ請求項8をどう届かせるか。

| | 案 | 論点 |
|---|---|---|
| A | 変換の前に、違反側の宣言を実態へ広げた後継requestを作る | 広げた時点で計画時競合になるので、既存のseam経路がそのまま使える。ただし「宣言を書き換える」のは誰の権限か |
| B | `concern_anchors`の所有規則を、実行時に観測された書き込みでも満たせるようにする | 観測は所有の主張ではない。規則の意味が変わる |
| C | 実行時競合は直列化（請求項7）だけで閉じ、変換は計画時競合に限る | 請求項8の適用範囲を狭める。製品目標の後退になりうる |

Aが素直に見える。実際に触ったことは観測で裏付けられているので、宣言を実態へ寄せるのは
「予測が狭かったのを直す」であり、捏造ではない。ただし後継requestを誰が組むか（AIか装置か）は
所有境界の話になる。

## 工程

- [x] holdしたworkerをSIGCONTで再開する経路を作る
- [x] rebindを実runで通し、その後にcarry-over workerが再開することを確かめる
- [ ] 実行時競合へ請求項8を届かせる道を裁定し、停止→変換→再開を実runで通す

---

# 実行時競合を装置が扱える形へ翻訳する

工程状態の正本はLattice storeの`runtime-conflict-translation` plan。

競合した時の処置は2つある——請求項7（片方を止め、他方を確定し、止めた方を再開する）と
請求項8（双方を止め、限定的な変換を施し、双方を再開する）。請求項7は2026-07-28に実runで
通った。**請求項8は、実行時に見つかった競合の形を受け取れない。**

理由は宣言の規則である。変換の宣言（`concern_anchors`）の`within`は自分が`owns`で主張して
いる資源に限られるが、実行時のpath競合は**片方がその資源を所有していないから起きる**。
よって宣言が原理的に書けない（`witness_set_invalid`）。

## 翻訳であって、3つ目の処置ではない

```
実行時に競合を検出
      ↓
観測された実態へ宣言を合わせる    ← 翻訳。処置ではない
      ↓
計画時競合として見える
      ↓
   請求項7 か 請求項8
```

**「違反」ではない。** 境界は計画時の予測であり、超えたのは予測が狭かったからである。だから
操作は「破った側を直す」ではなく「**宣言と観測を突き合わせる**」であり、対称である——どちらの
足跡が予測を超えたかは観測が決める。作業は正当なので捨てない。

広げた結果、両者が同じ資源を宣言することになれば計画時競合になり、既存のseam変換／直列化が
そのまま適用できる。

## 語彙を改めた（2026-07-28に裁定・実施）

findingの種別名は`scope_violation`、警報は`io_scope_warning`だった。**codeが「違反」と言って
いた。** 予測を超えた観測であって違反ではないので、語彙が誤解を再生産する。実際、この課題を
起票する過程で自分でも「違反側の宣言を直す」と書き、指摘されるまで気づかなかった。

| 旧 | 新 |
|---|---|
| `scope_violation` | `undeclared_write` |
| `io_scope_warning` | `io_undeclared_write_warning` |

**破壊的変更である。** `lattice.runtime_conflict_finding.v1`の種別集合に触るので、旧名を持つ
findingは検証を通らない。採った理由は、語彙が実際に設計判断を誤らせた実例があること。公開
schema（`docs/schemas/*.json`）には出ておらず、run storeのfindingはrunごとの一時資産なので、
移行の負担より誤解の再生産を止める利益が上回ると判断した。

**同じ文字列が4つの別空間にあった。** 一括改名で全部巻き込んだ。

| 空間 | 実体 | 扱い |
|---|---|---|
| 製品のfinding種別 | `RUNTIME_CONFLICT_KINDS` | 改名 |
| RC1/RC2の変換拒否理由 | `TRANSFORM_REJECTION_KINDS`・`seam-transform.mjs` | **旧名**。`research/campaigns/`の成果物へ焼き込み済み |
| RC3 campaignの条件名 | `rc3-scripted-campaign.mjs`の`condition` | **旧名**。凍結manifestの**directory名**でもある |
| RC3 campaignの期待finding | 同ファイルの`expected.finding_kinds` | 改名（製品に追従） |

同一ファイル内で条件名だけ据え置き、期待値だけ追従する箇所がある。**grepの単位と空間の
単位が一致しない。**

`src/seam-transform.mjs`はtestをすり抜けた。出力が`TRANSFORM_REJECTION_KINDS`で検証される
のに新名を出すようになり、artifact検証が落ちる状態だったが、**unit testにscope拒否の経路が
無く**、覆っているのは`test/integration/`だけだった。1082 greenは境界の正しさを意味しない。

**改名の前に、同名が別空間に無いかを確かめる。** 不変記録（研究成果物・凍結manifest・
evidence・ADR）は追従させない。書き換えると当時の記録が嘘になる。

**残る category の問題。** `undeclared_write`は依然として`RUNTIME_CONFLICT_KINDS`に属する。
だが予測超過は競合ではない——単独では処置できず（`intentional_serial`は2者以上を要求する）、
`finding_record`はそれを候補として受理するので、**hostが投げれば処置できないfreezeを作れる**。
名前は直したが、種別の所属は直していない。ct-002で翻訳段を入れる時に、単独の予測超過を
conflictとして受理しない形まで持っていく。

## 翻訳段（2026-07-28に実装・実CLIで通過）

`reconcileWitnessToObservation`。観測された係争pathを、関与TODOの宣言へ足す。操作は対称で、
広げる対象は観測が示した資源だけである。合わせた内容は`lattice.runtime_seam_resolution.v2`の
`reconciled`に残す。

**宣言は3つ同時に広げる。** 実装の途中で2回、半分だけ広げて詰まった。

| 広げたもの | 足りないと何が起きるか |
|---|---|
| `owns`・`writes` | （これだけだと）`sensor_unbound`でcompileが`BOUNDARY_UNKNOWN`へ落ちる |
| `sensor_provenance`の束縛 | 同上。所有の主張に裏取りが無い |
| `affected_tests` | `AFFECTED_TEST_DRIFT`。宣言と観測がTODO単位でexact一致を要求される |

非dispatchableだと競合が投影されないので、**翻訳したのに競合辺が立たず、変換の便益が測れない**
（実測で`parallelism_improved:no_gain:1->1`に当たった）。装置が「証明できない宣言」を正しく
拒否しているのであって、拒否を回さずに通す道を作ってはいけない。裏取りに使えるqueryがrunに
無ければ、広げずに`observation_unbacked`を返す。

**affected test driftの比較単位も変えた。** 束縛ごとに宣言全体とexact比較していたので、
affectedの異なる2 pathを所有するTODOは原理的に成立しなかった。全affected束縛の観測の**和**と
比較する。1面しか持たないTODOでは結果が変わらない。

**既に所有と書き込みを宣言している側は触らない。** 観測が予測の内側にあるなら合わせるものが
無い。翻訳が手を入れてよいのは、観測が予測を超えた分だけである。

## 予測超過はfreezeへ運べなくした（2026-07-28・実daemonで確認）

`undeclared_write`は`RUNTIME_CONFLICT_KINDS`に属したまま`finding_record`が受理していたので、
**hostが投げれば処置できないfreezeを作れた**。処置は2つとも2者を要求する——直列化は
`todo_ids.length >= 2`（`validateRuntimeIntentionalSerial`）、seam変換は2つの面へ切る——ので、
1者しか名指していないfindingでfreezeするとlegalなrecompileを作れないまま止まる。

`conflict`操作が`todo_ids.length < 2`を`FINDING_NOT_A_CONFLICT`で拒否する。記録は残るので
予測が外れた事実は捨てない。正しい応答は次のcompileで宣言を実態へ合わせることである。

**ADR 0044を覆す**（[ADR 0144](adr/0144-prediction-excess-is-not-a-conflict.md)）。0044は
「offender＋affected closure hold」と定めたが、その後に固まった再計画契約が2者を要求する
ようになり、両立しなくなった。RC3 campaignの当該条件がhold止まりで再計画まで行っていないのは
この壁の痕跡である。

**区別しているのは書き込みの善し悪しではなく当事者の数である。** 受入testは1つの書き込みから
出た2つのfinding——`observed_write_conflict`（T1×T2、freezeへ運ばれる）と`undeclared_write`
（T2のみ、拒否される）——を同じrunで並べる。

**managed control拒否の構造化detailが落ちる。** `ManagedRuntimeError`へ添えた`detail`は
control responseの投影で捨てられ、operatorへ届くのは`code`と`message`だけである。今回は
messageに次の一手を書いて運んだが、運搬路がprose1本なのは弱い。実害が出た事例は未観測。
拒否のdetailを構造のまま届けたい要求が2件目に出たら着手する。

## 請求項8を選ぶ条件（2026-07-28に裁定・実daemonで確認）

**難しさは推測せず、試して測る。** 振り分けを3段に割る。

| 段 | 誰が | 何を |
|---|---|---|
| 1 | 装置 | 係争資源が**切れる種類か**。path／symbolは面を分けられる。共有state／外部effectは分けても同じ資源に触り続ける |
| 2 | AI | 試すかどうか。隔離worktreeでの変換・focused test・再indexは費用がかかる |
| 3 | 装置 | 試した結果を五条件（ADR 0138）で測る。満たさなければ請求項7へ落とす |

段3は`resolveRuntimeSeam`が既に持っている。今回足したのは段1である。

`routeConflictTreatment`が`intentional_serial`を返すのは「変換が不可能」ではなく**事前宣言が
無いだけ**だった。実行時に初めて見つかった競合には事前宣言が無いので、既定だけを見ると
請求項8への道が無いように見える。`severability`と`transform_attemptable`を併せて返し、
`run status`の`treatment_advice`として運転側へ出す。**拒否ではなく助言**である（ADR 0128と
同じ規律）。

段2を装置が決めない理由は、費用のかかる判断だからである。毎回変換を試すかどうかは、操作する
AIが持つ文脈——残り時間、そのfileの重要度、他に走っている作業——で決まる。装置はそれを持たない。

**切れる種類だ、は切れる、ではない。** 段1が`code_seam`と言っても、実際に縫い目があるかは
段3まで分からない。段1で言えるのは「試す価値がある」までである。

## 請求項8が実runで通った（2026-07-28）

双方停止→変換→双方再開が実daemonで1本に繋がった。請求項7との違いは再開の形である
——請求項7はcarry-overした片方を繋ぎ直す（`epoch_rebind_acknowledged`→`workers_resumed`）が、
請求項8は双方を止めるので繋ぎ直す相手がおらず、双方の`context_invalidated`（redispatch）を経て
**双方が同じ波でdispatchableになる**。変換が係争を消したので直列化する理由が無い。

**直列に並んだ4つの欠陥を直して初めて届いた。** どれも契約・コード・green testが揃っていて、
一度も実行されていなかった。

| 欠陥 | 影響 |
|---|---|
| splitが再導出digestでfindingを縛る | 再計画が`findings/<digest>.json`を読めない |
| 再計画の比較起点が翻訳前 | 実行時競合のsplitが永久に不一致 |
| 所有の導出が`owns`を数えない | **path競合を切るsplitが原理的に検証不能** |
| supervisorの`actor`が文字列 | phase revisionを一度もcommitできない |

**受入testを書く時は、請求項7の形を請求項8へ流用しない。** 最初`workers_resumed`をassertして
落ちた。carry-overが空なのだから出ないのが正しく、testの主張が間違っていた。

## 請求項8の実行時経路は、Lattice工程管理を前提にする

`recompile --mode seam_split`は**phase revisionを必須にする**。契約が`phase_revision === null`の
seam splitで`ownership_diff`／`edge_diff`が空でないものを弾くので、実際のsplitは必ず改訂を伴う。
runtimeはそれをprojectのLattice TODO storeへcommitする（`applyPhaseTodoRevision`）。

**所有が変わるのはplan overlayではなく工程の改訂だからである。** 請求項7（`intentional_serial`）は
競合辺を足すだけのoverlayなので改訂が要らない。請求項8は誰が何を持つかを変える。

したがって**Lattice工程管理を使っていないprojectでは、実行時に見つかった競合へ請求項8を
適用できない**。直列化（請求項7）は使える。制約として妥当だが、製品の適用範囲を決める事実
なので明示しておく。緩める提案はしない——storeを持たないまま所有を変えると、変更後の工程が
どこにも記録されない。

## 工程

- [x] 予測超過の語彙を裁定して直す
- [x] 観測された実態へ宣言を合わせる翻訳段を作る
- [x] 実行時競合で請求項8を選ぶ条件を決める

## 確実の門の計画時展開は起票条件つきで見送り（2026-07-29に裁定）

gate分類（ADR 0146）は実行時resolve面だけが返し、計画時`seam-proposal apply`は
typed理由のみ返す。非対称は欠陥ではなく必要の輪郭——分類は理由から操作AIが導ける。
engine手前の理由`no_seam_candidate`／`finding_not_write_conflict`は門の正典に無く
`unrecognized`＝hand_to_aiへ倒れるが、これは設計どおりの安全側である。
**起票条件**: 計画時applyの拒否理由が操作AIを実際に迷わせた事例が1件出たら、
gateの計画時展開（`seam_apply_outcome.v1`はreleased schemaなのでCHANGELOG明記か版上げ）と
上記2語の分類（第3のhandoffが要るか）を同時に裁定する。

## 複数pathを所有するToDoは並列可否を記録できない（2026-07-30に判明）

`independence witness scaffold`は`multiple_owned_paths_unsupported`で拒否する——
affected_testsを宣言とfresh観測でbinding単位のexact比較にしているため、1 ToDoが複数pathを
所有する宣言を今の契約で表現できない。結果として、**複数fileを触るToDo（＝最も競合しやすい
ToDo）ほど独立性記録を持てない**。phase-audit-and-cli-discoveryのt02（store gate: todo-store／
todo-cli／project-cli）とt03（acquire_phase: todo-revision／todo-store）で実際に踏み、
両者がsrc/todo-store.mjsへ書き込む事実はコード読解で確定させ、機械記録は作れないまま
順序依存として直列化した。偽の宣言（所有を1 pathへ絞る）はしない。

**起票条件**: 複数path所有のToDoで並列可否の判定が実際に必要になった時（＝直列化が
惜しいと判断できる規模の競合が出た時）に、affected_tests比較の粒度をbinding単位から
path単位の集合比較へ広げる設計を裁定する。ToDoを1 path単位へ割るのは回避であって解決ではない
（工程の粒度を機械の都合で決めることになる）。

## todo_revision_set.v3はphase revision v3をmemberにできない（2026-07-30に判明）

`validateTodoRevisionSet`（`src/todo-revision.mjs:978`）はsetV3のmemberとして
`phase_todo_revision`の**v1/v2しか受理しない**。v3はcross-plan revision setへ入れられない。
公開契約は「revision setはPhase revisionを必須として通常revisionとの混在を許す」と述べており、
v3が使えないという限定はどこにも書かれていない。reconciled planのPhase revisionはv3が要るので、
**reconciled planはcross-plan同時切替に参加できない**。

**起票条件**: 複数planのtopologyを同時に切り替える必要が実際に生じ、その中にreconciled planが
含まれた時に、setV3のmember許容へv3を加えるか（cutover整合の同時検証が要る）、
公開契約側へ限定を明記するかを裁定する。

## narrative anchorの検査がmigrateと動的rendererで非対称（2026-07-30に判明）

`todo migrate`はplan文書の行数を超える`narrative_ref`（例 68行の文書へ`#L70`）を受理するが、
動的工程表rendererは`narrative_line_missing`で拒否する。登録は通るのに投影で止まるので、原因から
離れた場所で失敗が出る。audit-baseline planの登録で実際に踏んだ（文書へ節を足して解消）。

**起票条件**: 同種の失敗をもう1件踏んだ時に、migrate側でも同じanchor検査を掛けるか、
renderer側の検査時点を公開契約へ明示するかを裁定する。静的`todo gantt`はADR 0151で退役済みであり、
個別HTML生成を復活させる解決は採らない。片方だけ厳しい状態を「どちらが正か」を
決めずに放置しない。

---

# 請求項の充足状況

製品目標の正本は[`PLAN.md`](../PLAN.md)と[`00_product-contract.md`](00_product-contract.md)である。
この節は出願時点の実コード照合履歴であり、請求項本文の外部ファイルを運用正本にしない。
2026-07-28時点の実コード照合結果。

**出願済み: 2026-07-27・特願2026-178950「情報処理装置、ソフトウェア開発制御方法及びプログラム」・
請求項12項。** 出願日が確保されたので、公開面へ出さないという制限は解けている。
出願人の氏名・識別番号は公開面へ書かない——出願番号で一意に参照できるので、repoへ置く必要が無い。

**読み方の前提。** 権利の軸と製品の軸を混ぜない。請求項は限定が少ないほど広く、強い。機能が
書かれていないのは欠落ではなく強さである。本表は「製品として何を作るべきか」の軸だけを見る。
請求項へ限定を足す提案ではない。実装が持つ詳細——不明資源の三値、carry-over証明、採用の五条件——は
明細書に開示され、補正・分割材料として保持されている。請求項を広いまま保つのが正しい設計である。

| 項 | 状況 | 根拠 |
|---:|---|---|
| 1(a) 影響範囲の推定 | **成立** | 項2と同じ |
| 1(b) 変換後に並行配置 | **実装済み** | `seam-proposal apply`／`land`が隔離worktreeで実変換し、五条件を満たした変換だけを着地させる。実データで`src/todo-gantt-html.mjs`が四面へ分かれ、再compileで競合1→0（[記録](evidence/2026-07-27-rt-007-version-barrier.md)） |
| 1(c) 並行実行制御 | 実装済み | `runtime-engine.mjs`が`capacity.executors`まで同時dispatchし、eventごとにready frontierを再評価 |
| 2 AIへの入力と出力 | **成立** | 装置の境界はLatticeのプロセス境界ではない。操作するAIも装置の一部であり、推定部は「AI＋sensor＋witness契約＋検証」として実現している。`todo status`が自然言語の作業仕様を渡し、MCPの`lattice_sensor_explore`が解析情報を渡し、advisoryの`declare_witness_set_then_compile`が出力を促し、compileがsensor再観測でexact照合する |
| 3 構造グラフ | 物は在る | sensorのnode／edge知識グラフ。ただし項2従属 |
| 4 読取り／書込みからの競合判定 | 実装済み | `runtime-front-end.mjs`のwrite×read/write交差 |
| 5 競合時のリファクタリング | **実装済み** | 宣言anchorのsymbolを所有面へ移し、未宣言の依存先を共有面へ、残りを残余面へ分ける。公開ビルドが他所のprojectでも実行できることを確認済み |
| 6 前後比較と再推定 | **実装済み** | 五条件が外部挙動同等性（原pathの公開面＋切断参照の網、ADR 0145）・focused test・再index・重複解消（対象競合の消滅とplan全体の競合対の非増加）・実行段階数の改善を測る。1つでも欠けたら棄却 |
| 7 一方停止・他方commit・再開 | **確定の手段が入った** | 停止と再開は実装済み。各TODOは隔離worktreeで走り、freeze後は影響閉包内だけhold、閉包外は`carry_over_witness`（`todo_input`／`boundary_manifest`／`validator`／`context_content`のdigest＋非重複証拠＋receipt binding）を実証できた場合だけ継続する。請求項が版管理commitで果たす「他方の確定」を、隔離worktree＋暗号学的witnessで果たしている。`commit`が`FORBIDDEN_OPERATIONS`なのは公開契約の「承認なしに外部effectを行わない」に由来するので、明示承認付きのcommit経路を足せば思想と衝突しない |
| 8 双方停止・限定変換・双方再開 | **実装済み・実runで一気通貫** | 実行時に観測した競合から変換候補を導出し、隔離worktreeで五条件を通して`runtime_seam_split`を組む（[記録](evidence/2026-07-27-xf-003-runtime-transform-loop.md)）。入口は`lattice run seam resolve`（宣言→観測の翻訳段`reconciled`つき）。双方hold→変換→land→phase revision再コンパイル→双方が同一waveでdispatchableまでを実store・実daemonで通した（`test/integration/hold-transform-resume.integration.mjs`）。「限定」は確実の門（ADR 0146）が正典化し、機械変換の外はtyped理由で操作AIへ渡す |
| 9 実変更観測による実行時競合検出 | **実装済み・実daemonで確認** | managed supervisorがterminal時にorigin-bound worktreeの最終diffを独立観測し、actual×同時稼働attemptの予測read/write又はactual×actualを`observed_write_conflict`へ接続する。I/O sentinelを`off`にした実daemonでも検出した（[記録](evidence/2026-08-05-rpf-006-integration-and-claims.md)） |
| 10 対象作業群だけ停止して再計画 | **実装済み・実daemonで確認** | `computeAffectedClosure`の対象だけを`barrierSelected`・context invalidation・後継dispatchへ渡す。3 worker実daemonでA/Bだけを停止し、Cは同じprocess／dispatch／lease／旧epochのまま継続、C終端前にA/B後継を開始し、Cのorigin receiptを後継epochで受理した（[記録](evidence/2026-08-05-rpf-006-integration-and-claims.md)） |
| 11・12 | 1と同じ | |

「AIが推定する」を製品内のAI呼び出しの有無で測るのは誤りである。さらに、**装置の境界を
Latticeのプロセス境界へ引くのも誤りである**——操作するAIも装置の一部であり、推定部はすでに
「AI＋sensor＋witness契約＋検証」として実現している。ここへ「推定入口」を新設するのは過剰設計になる。

**裁定済み（2026-07-27・[ADR 0142](adr/0142-adjudicating-every-open-question.md)）。**
実変換campaignは`bounded-seam.mjs`の4ゲートを配線するのでなく、`seam-derivation`／`seam-rewrite`／
`seam-verification`／`seam-apply`という別経路を作り、五条件（ADR 0138）で受入を決めた。よって
`bounded-seam.mjs`とRC1〜RC3の実験moduleは**研究成果物であって製品ではない**。消さずに残すが、
製品と区別する——`npm run check:reachability`が入口から辿れる集合を機械的に出し、辿れないものは
理由つきで宣言されている場合だけ通す。2026-08-08時点の`npm run check:reachability`実測は
製品91 module・研究33 module。

この裁定で、名前だけ中核に見えるものも整理された。`boundary-compiler.mjs`（製品は
`runtime-front-end`の`compileRuntimePlanV1`）、`runtime-worktree-executor.mjs`（製品の隔離実行は
`isolation-runner`）など5本が、製品経路から一度も呼ばれていないことが分かった。
充足表の根拠へ研究moduleを挙げる事故は、以後gateが防ぐ。

---

# 実変換（請求項1(b)・5・6の閉ループ）

工程状態の正本はLattice storeの`real-transform` plan。

`seam_candidate`は「どこで切れば競合が消えるか」を、提案後ownershipでの仮想再compile（残余conflict 0）
まで確かめて記録する。**足りないのは、その切り方を実際のソースへ適用する側である。**
`bounded-seam.mjs`は隔離worktree、base_sha照合、scope drift検査、4ゲート検証（外部挙動同等性・
focused test・sensor鮮度・重複解消）、本repo不変のassertまで持つが、`transform`と`verify`は
注入引数であり、製品側が誰も渡していない。

閉ループの受入条件は、変換後のソースから同じ宣言で再compileして残余conflictが0になり、
かつ外部挙動が許容範囲内であることを**実測で**示すこととする。read-onlyの推薦で完了扱いにしない。

受入契約は[ADR 0137](adr/0137-real-transform-acceptance-contract.md)で確定した。適用可能な候補は
所有・共有・残余の三面をすべて挙げ、依存は「所有→共有」「残余→所有」の一方向に固定する。
現行の候補は所有面しか持たないため**そのままでは実行できない**——これは実行しようとした瞬間に
露見した欠落で、read-onlyで止まっている限り見えなかった
（[実行記録](evidence/2026-07-27-rt-001-transform-acceptance-contract.md)）。

## 工程

- [x] 実変換の受入契約とrc2断線の扱いを裁定する
- [x] seam_candidateからbounded seam candidateを導出する
- [x] 宣言anchorのsymbolを新surfaceへ移す変換器を実装する
- [x] 外部挙動同等性・focused test・再index・重複解消の検証器を実装する
- [x] 隔離worktreeで変換を実行する公開CLI面を足す
- [x] 採用した変換を本ツリーへ着地させ、再indexして残余conflict 0を実測する
- [x] accepted artifactをpredecessorにした新plan versionへ再コンパイルする
- [x] このrepoの実conflictで閉ループを1周させ、releaseまで通す

---

# 請求項の残り穴（推定入口と確定手段）

工程状態の正本はLattice storeの`claim-gap` plan。

実変換（`real-transform`）が請求項1(b)・5・6を持つのに対し、本工程は「一歩で埋まる」2件を持つ。

**宣言を書く道具（請求項の穴ではない）。** 請求項1(a)・2は成立している。操作するAIも装置の一部
であり、推定部を製品コードへ移設する必要はない——それは過剰設計である。

残るのは操作の摩擦だけである。宣言を手で書く際、`affected_tests`はfresh観測とexact一致が要り、
bytesはcanonicalでなければstore読みで落ちる。2026-07-27の作業では前者で1回、後者で1回落ち、
観測を取るための使い捨てscriptを1本書いた。要るのは推定器ではなく、**宣言したpathのaffected testを
観測して返す道具と、canonical bytesで書き出す道具**である。規模が一桁小さい。

**確定の手段（請求項7）。** 停止と再開は実装済みで、閉包外の継続は`carry_over_witness`で
不変量を固定している。ただし**これは今の実装が弱い**。

`recompileNextEpochPlan`は後継planへ`base_sha: plan.base_sha`を渡し、**baseを前進させない**。
carry-overで走り続ける作業が隔離worktreeへ変更を積んでいる間に、他の工程を再計画すると、
その再計画は**進行中の変更を含まないソース状態**に対して行われる。`carry_over_witness`が
非重複を証明するので安全ではあるが、閉ループの前提——作業後のソースで影響範囲を再推定する——が
半分崩れている。`carry_over_witness`が縛るのは入力側のdigestだけで、生み出した木は縛れていない。

隔離worktree内のdetached HEADへcommitすれば、canonical branchを動かさずにbaseを前進させられる。
外部effectを出さないことと、baseを現実へ合わせることは両立する。`FORBIDDEN_OPERATIONS`は
どこへのcommitかを区別せず全部禁じており、公開契約が懸念する範囲より広い。

したがってこの工程は「請求項へ合わせる」ためではなく、**再計画がstale baseで行われる弱点を直す**
ために行う。承認機構が要るかは、canonical branchへ出す段だけの論点として裁定に含める。

## 工程

- [x] 宣言を書く道具（観測済みaffected testの取得とcanonical書き出し）を足す
- [x] 明示承認付きの版管理commit経路を裁定して足す

---

# 実行時の限定変換（請求項8）

工程状態の正本はLattice storeの`runtime-transform` plan。

実行時競合の検出（`detectCheckpointFindings`）と処置レーンの振り分け（`routeConflictTreatment`）は
実装済みで、静的側の変換一式（導出・書き換え・五条件検証・隔離適用）も揃った。

足りないのは接続である。`routeConflictTreatment`は**事前宣言された処置**が競合pathを覆う場合だけ
`seam_transform`レーンへ送り、無ければ`intentional_serial`へ倒れる。実行時に競合を見てから
変換候補を導出し、隔離worktreeで五条件を通し、双方を再開させる経路が無い。

静的側との違いは入力だけである。静的側は記録済みseam提案を読むが、実行時は
finding（競合path＋2つのtask）と実行中requestの宣言を持つ。導出の芯は同じなので、
入力の口を分けて共有する。

## 検知方式の裁定（2026-07-27）

実行時の検知は**予約でもI/O傍受でもなく、checkpointでの事後diff観測**である
（`git status`＋`base..HEAD`）。当時はgitignore対象も含めていたが、ignored観測は
2026-08-29の[ADR 0189](adr/0189-drop-ignored-file-observation.md)で撤去した。

成立するのは隔離worktreeがあるからである。共有ツリーなら書いた瞬間に壊れるので予約かI/O傍受が
要る。各workerが自分のworktreeにいる限り、競合は「壊れた」ではなく「2つの版が分岐した」であり、
**巻き戻すべき共有状態が無い**。捨てる作業はあるが、元へ戻す操作は要らない——worktreeごと捨てる。

I/O検知より優れているのは速度ではなく**観測対象が確定した状態であること**である。個々のwriteは
確定した事実ではない。workerがfileを書いて同じstep内で消す、tempを作る、生成物を吐く——I/O検知は
それを競合として発火しうる。checkpointのdiffは確定状態なので、書いて消したものは最初から見えない。
偽陽性で止めれば、捨てる作業を減らすどころか止めなくてよいworkerを止めることになる。

I/O検知が買うのは**遅延**である。イベントは負荷時に落ちるので結局diffを真実として併用が要り、
macOS／Linux／Windowsで別実装になる。遅延を縮める最も安い手はcheckpoint間隔を詰めることで、
同じ機構のまま新しい失敗モードが増えない。

**I/O検知にしか取れないものが1つある。** worktreeの外への書き込み（絶対path、`/tmp`、ネットワーク）は
`git status`に映らず、現在まったく見えていない。これは速度ではなく**カバー範囲の穴**であり、
I/O検知を採る本当の動機になり得る。捨てた作業量を実測して見合うと分かった時、または
worktree外書き込みを塞ぐ必要が出た時に着手する。

## 工程

- [x] 競合findingと宣言から変換候補を導出する口を切り出す
- [x] 導出した変換を隔離worktreeで適用し、双方停止から双方再開へ繋ぐ
- [x] 実データで実行時競合から変換までを1周させ、releaseまで通す

---

# 実行時書き込みのカバー範囲

工程状態の正本はLattice storeの`write-coverage` plan。

**裁定・実施済み（2026-07-27・[ADR 0140](adr/0140-canonical-write-observation-is-recorded-not-assumed.md)）。**
実hostを駆動するmanaged supervisorが本repositoryの不変を検査していなかった穴を塞ぎ、
検査していない場合はそれを記録へ残すようにした。worktree外の一般的な書き込み（`/tmp`、home、
ネットワーク）は引き続き見えず、塞ぐならI/O検知かhost側のsandboxが要る。

**請求項9が主張する性質が、worktreeの外について成立していない。** 請求項9は「実際に変更された
資源の範囲を観測し、当該範囲が当該作業に対応する変更影響範囲の外に及ぶ場合…実行時競合を検出する」
と述べる。現在の観測は`git status`（＋`base..HEAD`）でworktree内の未追跡・追跡済みfileを見る。
gitignore対象は[ADR 0189](adr/0189-drop-ignored-file-observation.md)により観測外で、悪意ある迂回は
脅威モデル外である。**worktreeの外**——絶対path、`/tmp`、ネットワーク、他repository——への
書き込みも映らない。宣言scope外の変更を検出するという主張は、この範囲について成立していない。

これは速度の論点ではない。checkpoint間隔を詰めても、worktree外は永久に見えない。

**裁定済み（2026-07-28・[裁定記録](evidence/2026-07-28-io-detection-adjudication.md)）。
I/O検知を採用する。** ただし設問の立て方が2箇所で誤っていた。

**二択ではなかった。** I/O検知は平均の検出遅延に効き、checkpoint間隔を詰めるのは
**取りこぼした時の床**に効く。片方を選ぶ問題ではない。

**順序が逆になった。** 「実測してから裁定」と書いたが、実測に必要な数字はI/O検知が動く構成が
無いとそもそも測れない——早期検知が無い状態では「早く気づいていたら何秒節約できたか」は
反実仮想でしかない。実装して初めて対照が取れた。**発火条件を書く時は、その測定が現状の構成で
可能かを先に確かめる。**

実測（worker 2並列、`hold_ms = 8000`）: 検出は**8,000 ms（worker完了待ち）から663 ms**へ。
捨てる作業量は検出遅延に比例するので、**装置が決められない値（workerの実行時間）が装置が
決める値になった**。これが採用の根拠である。

checkpoint間隔（tick）は保留する。平均遅延を改善しないので動機は取りこぼしの床だけであり、
現時点で取りこぼしの実害を観測していない。発火条件: **fs eventの取りこぼしにより競合の検出が
worker完了まで遅れた事例が1件観測されたら**着手する。

worktree外への書き込みは依然として見えない。I/O検知を入れても変わっていない——今回のsentinelも
worktree内しか見ていない。ADR 0140の保留のまま残る。

## 工程

- [x] worktree外への書き込みを検出する
- [x] I/O検知の採否を、捨てた作業量の実測で裁定する

---

# 再計画の収束

工程状態の正本はLattice storeの`replan-convergence` plan。

**hold→再計画のループに収束保証が無い。** 過去epochのconflictを再seedしないguardは在るが
（`currentEpochConflictSequences`）、新しく観測されたconflictは毎epoch seedされる。原因が続く限り
「hold→再計画→再開→また同じ競合」が繰り返せる。epoch上限も無い。

原因は誤帰属に限らない。scope違反を繰り返すworkerでも、変換で解けない競合でも同じことが起きる。

性質は**安全性ではなく進行性**である。誤って並列化することはない——システムは常に止める側へ倒れる。
問題は止まらないことではなく**進まないこと**であり、しかも「同じ競合が繰り返している」という
typed signalが無いので、機械は延々と同じ処置を試み続ける。外からは「働いているが進んでいない」
状態に見える。

請求項10は対象作業群だけを停止して再計画すると述べるが、その再計画が収束する保証は述べていない。
自動でrunを回す構成ほど効いてくる。

解き方は「繰り返しを検出してtyped signalで止める」であって、直列化で誤魔化さない——誤帰属が原因なら
直列化しても解けず、解けないことを解けたように見せることになる。

## 工程

- [x] 同じ競合の再出現を検出して非収束をtypedに述べる
- [x] 非収束の再計画をfail closedにする

---

# 再開先へ変換を載せる（請求項8の未配線部）

工程状態の正本はLattice storeの`resume-base` plan。

**実行時のseam_transformレーンが整合していない。** 競合を観測し、隔離worktreeで変換し、五条件を
通して`runtime_seam_split`を組むところまでは動く。しかし：

- 変換した成果を**どこにも着地させていない**。静的側は`land`が本ツリーへ書くが、実行時側は
  `files`を返すだけで誰も使っていない。
- **後継planとpacketのbaseが前進しない**。`recompileNextEpochPlan`は`base_sha: plan.base_sha`を
  渡し、packetも`packet.base_sha`を引き継ぐ。`head_sha`は記録できるようにしたのに読んでいない。

結果、splitは「T1は`src/page-left.mjs`を所有する」と述べるのに、再開したworkerのworktreeは
変換前のbaseであり、**そのfileが存在しない**。請求項8は「競合の解消後に二つの作業を再開させる」
まで述べており、再開が成立していない。

素のhold／carry-overレーンは機能不全ではない。carry-over witnessが非重複を証明しているので、
止めた側と継続する側の成果は互いに素なdiffとして合成でき、baseが前進しなくても壊れない。
壊れるのは**変換でsourceの構造が変わる**seam_transformレーンだけである。

着地先はcanonical branchではない。変換をdetached commitとして確定し、`refs/lattice/seam/<id>`へ
繋いでGCから守る。branchは動かさず外部へ効果を出さないまま、後継が使える実在のbaseになる
（ADR 0139と同じ理由）。

## 工程

- [x] 採用された実行時変換をcommitとして確定しshaを返す
- [x] 後継planとpacketのbaseを前進させる
- [x] 再開先のworktreeに変換が載っていることを実データで確かめる

---

# 実行時変換レーンを本番から到達可能にする

工程状態の正本はLattice storeの`functional-parity` plan。

**変換の中身は動くが、実運転からそこへ行く道が無い。** `resolveRuntimeSeamTreatment`——観測した
競合をその場で変換して解消する、請求項8の一手——の呼び出し元はtestだけである。実運転側が使う
`routeConflictTreatment`は「事前宣言済みtreatmentがそのpathを覆う時だけ`seam_transform`、それ以外は
常に`intentional_serial`」なので、**予期しなかった競合は変換にかからない**。壊れて止まるのではなく
直列へ退化するだけなので、runは緑のまま進み、欠落が表に出ない。

管理runtimeでの再開baseは、後継run requestの`repo.base_sha`が決める。`resolveRepoBinding`が
`repo HEAD === request.repo.base_sha`を要求し、後継planは`compileFromRepo`でそのtreeから
compileされる。したがって`refs/lattice/seam/<id>`へ確定しただけでは後継treeに載らない。
**branchをそのcommitへ進めるのは操作するAIの仕事**であり、静的側の`land`と同じ責務分担である。
Latticeが持つのは、変換・検証・記録と、**後継baseが本当に変換を含むかの検査**である。

裏返すと、いまは`mode: 'seam_split'`の再計画requestが、変換を含まないbaseを指していても通る。
splitは新pathの所有を宣言するのに、compileされる後継treeにそのfileが無い——rb工程で直したのと
同じ欠陥が、管理runtimeの層に残っている。これはLatticeが検証すべき契約であって、推定ではない。

## 工程

- [x] 実行時変換レーンに本番の入口を作る
- [x] seam_split再計画で後継baseが変換を含むことを検証する
- [x] 事前宣言なしの競合から再開までを実CLIで通す
- [x] CLI表面の機能確認試験を棚卸しする
- [x] 未確認だったCLI機能の確認試験を足す
- [x] 確認試験で見つかった問題を直す

---

# 未決の一括裁定（完成宣言の前提）

工程状態の正本はLattice storeの`closing-questions` plan。

ADRのOpen questionsは25件ある。読み直すと3種類が混ざっている。

1. **後のADRで既に裁定したのに、元のADRへ戻って印を付けていないもの。** 0133 OQ1は0134の
   `candidate_paths`で、0133 OQ2は0137の残余面で、0137 OQ2は0138の五条件で、0139 OQ1／OQ2は
   0141で、それぞれ解決している。記録が古いだけである。
2. **いま裁定できるのに保留しているもの。** seam commitの寿命、変換の連鎖、配布物に残った
   未配線moduleの扱い。材料は揃っている。
3. **実データの発火条件を待つもの。** 複数の非劣位候補、同名conflict resource、共有面の粒度。
   これらは待つのが正しい。ただし**発火条件が本文に書かれていること**を条件とする。

「完成」と言えるのは、1と2が尽き、3が発火条件つきで明示されている状態である。未決が
「いつ誰が何を見て決めるか」不明なまま残っているうちは、完成ではなく放置である。

この工程はLattice自身で回す。witness setを宣言して`todo independence compile`にかけ、
並列可否を製品に判定させ、競合が出たら`seam-proposal`で切り方を出させる。自分の閉じ作業を
自分の製品で組めないなら、その製品は完成していない。

## 工程

- [x] ADRの未決25件を一括裁定する
- [x] 確定したseam commitの寿命を決めて実装する
- [x] 変換が連鎖した時のbase管理を決めて実装する
- [x] 未配線moduleの配布物での扱いを裁定する
- [x] 未決に発火条件を必須にするgateを足す

---

# 宣言道具と創作境界の噛み合わせ

**この制約は廃止済み（2026-08-05・[ADR 0158](adr/0158-planned-boundaries-are-predictions-and-runtime-recovery-is-target-scoped.md)）。**
`creates: true`、fresh absent、exact path、affected exact一致は、新規file作成やdispatchの許可条件ではない。
`owns`／`reads`／`writes`／`creates`は計画時の部分予測として競合配置に使い、実装AIは新規file名・件数を
事前確定せず作成できる。予測外変更は単独では違反・成果破棄・freezeにせず、実行時の実変更観測で
別attemptとの重なりが確認された時だけ競合として処置する。旧`scaffold-creation`工程の完了記録は、
現行dispatch契約の根拠には使わない。

## 過去記録（ADR 0158により失効）

工程状態の正本はLattice storeの`scaffold-creation` plan。

**2つの機能が組み合わさっていない。** [ADR 0136](adr/0136-declared-creation-boundary.md)は、まだ
存在しないpathの所有を`creates: true`の宣言で裏付けありにする。0.25.0で足した
`todo independence witness scaffold`は、宣言を書く摩擦（fresh観測・provenance配線・canonical bytes）を
引き受ける。だが**下書き契約に`creates`が無い**ため、新規fileを作るToDoの宣言を道具で作れない。

実害は測ってある。`closing-questions`工程で、新しいgate scriptを作るcq-005の宣言が
`affected_tests_unobserved`で断られ、既存file 2件だけで工程を進めた。新module・新doc・新testの
追加は実開発ToDoのかなりの割合を占めるので、道具が使える範囲が実際の作業から外れている。

自動導出にはしない（ADR 0135 Decision 3）。観測から機械的に創作境界と読むと、pathのtypoが
「必ず止まるエラー」から「黙って通る創作境界」へ変わる。下書きへ書く欄を足し、**道具は宣言が
実態と合っているかを確かめる側**を持つ——fresh absentであること、blast radiusが空であること、
front endが要求する形（`changedFiles`が対象1件）であること。

### 当時の工程

- [x] 下書き契約へ創作宣言を足す
- [x] 観測の三値を保って創作境界を検証する
- [x] 新規fileを含む宣言を実データで作り、compileまで通す

---

# 実行時競合の早期警報（I/O sentinel）

工程状態の正本はLattice storeの`io-sentinel` plan。設計は
[ADR 0143](adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md)。

**現在、競合はcheckpointを撮った瞬間にしか見つからない。** checkpointに周期は無く、timerも監視も
存在しない。hostがCLIを叩いた時——実質、workerが完了した時——とhold barrierの時だけ観測される。
つまり2つのworkerが同じfileを触っても、**片方が完了するまで誰も気づかない**。holdで捨てる作業量の
正体はこの窓である。

判定に要る材料は既にある。worktreeとTODOが1対1なら、書き込みイベントのpathからworktree rootを
剥がせばrepo相対pathになり、**そのpathが他のrunning TODOの宣言scopeに入るか**を見るだけでよい。
checkpoint findingとまったく同じ述語である。プロセス帰属は要らない——rootがそのまま帰属になる。

**ただしI/Oイベントをfindingにはしない。** findingの契約はcheckpoint digestを3箇所で必須にしており、
それはfindingが「事後に再読して再導出できる主張」であることを担保している。fs eventは取りこぼす
（FSEventsのcoalesce、inotifyのキュー溢れ）し、事後再読もできない。よってI/O検知は**早期警報**で
あり、判定の正本は今までどおりcheckpointとする。警報は「早くbarrierを張る引き金」にしかならず、
取りこぼしても今日と同じタイミングで必ず捕まる——**保証を一切緩めずに遅延だけを縮める**。

警報だけで止めると、書いて消したtempでも止めてしまう。二段にする。警報を受けたら無停止で
`captureWorktreeDiff`をprobeとして撮り、当該pathが**残っていれば**実在の重なりとして既存の
hold経路へ入る。消えていれば警報を記録して終わり。停止したあとは既存の処置がそのまま使える——
片方以外を止めてcommitして再開（請求項7）か、リファクタして解決して再開（請求項8）。

[ADR 0140](adr/0140-canonical-write-observation-is-recorded-not-assumed.md) Decision 3の
「I/O検知はやらない」は、worktree**内**の早期警報について狭く上書きする。worktree**外**
（`/tmp`、home、ネットワーク）は引き続き見えず、`write-coverage`の発火条件つき保留のまま残す。

## 帰属はrootに預けてある——だから共有rootでは成立しない

配線して分かったこと。**管理daemonのscripted構成は、全TODOのbindingが同じrepo rootを指す**
（`runtime-cli.mjs`のdispatch応答が`worktree_path: repoRoot`を返す）。sentinelの帰属はrootだけで
決まりプロセス帰属を持たないので、この構成では1件の書き込みが全watcherへ配られ、**誰が書いたかを
観測から言えない**。無実のTODOへ「他人のscopeへ書いた」と主張することになる。probeも助けにならない
——同じ木を2回読むので、両方が書いたように見える。

今日まで実害が出ていないのは、警報が拘束力を持たず、かつ監視をdispatch**後**に張るので
scripted controllerの書き込みを一度も拾えていなかったからである。**io-sentinelはまだ一度も
発火していない。** holdへ繋ぐ以上、ここを塞がずには進められない。

対処として、rootを共有して走っているTODOは監視しない。共有rootでも走っているのが1つなら帰属は
立つので見る。escalation側にも同じ確認を置く。見えないものを見えるふりにしないだけで、競合の判定は
従来どおりcheckpointが完全に担う——保証は1つも減らない。

**残る穴は早期警報に閉じない。** 並列workerが別々の木で作業し、実際に触った資源の観測から競合を
捕まえるのが装置の中核である。共有rootではcheckpointも「誰が書いたか」をrootから決められない。
`createWorktreeExecutorAdapter`（TODOごとに実worktreeを切る実装）は既にあるが、使っているのは
`rc3-scripted-campaign.mjs`という研究用ハーネスだけで、管理daemonからは呼ばれていない。
よって次の工程は「実測」ではなく**管理daemonをworktree分離dispatchへ広げること**とする。
実測はその上でしか意味を持たない。

## 発火させて分かったこと

worktree分離とworkerの非同期化を入れて、**io-sentinelは実runで初めて発火した**
（[受入証拠](evidence/2026-07-28-io-sentinel-live-run.md)）。そこで3つ分かった。

**1. probeは実装以来一度も動いていなかった。** `captureWorktreeDiff`をimportせずに呼んでおり、
観測失敗を丸めるための`.catch(() => null)`が`ReferenceError`ごと握り潰していた。返る値は
常に「観測できなかった（`unprobed`）」——**正常系の値**である。syntax checkもlintもtestも緑だった。
握り潰す範囲が広すぎると、壊れていることが正常系と区別できなくなる。再発は受入条件側で塞ぐ。

**2. 宣言と実writeが食い違わない限り、実行時競合は原理的に一度も起きない。** worktreeを分ければ
物理的な衝突は消えるので、残るのは論理的な重なり——宣言scope外への書き込みだけである。検知経路を
実runで通すには、それを意図して作れる必要がある（scripted controllerの`extra_writes`）。

**3. 警報からholdまでは、まだ通らない。** epoch駆動からの切り離しは済み、走行中のworkerに対して
`finding_record`→`conflict`→`intake_frozen`まで実runで到達する。残るのは**静止の証明**である。
直接OS観測はexecutorのprocessが実際に停止していることを要求するが、scripted controllerは自分の
processで作業するので、止めると制御そのものが止まる。`abandon`も同じ証明を要求するため、freezeだけ
掛かった状態のrunは進むことも畳むこともできない。よって**証明できない構成ではfreezeさせない**——
止まれない状態を作る方が危険である。埋めるにはexecutorを別processにする必要があり、dispatch応答が
workerのpidを運ぶので契約の版上げを伴う。

## 工程

- [x] 書き込み観測から警報を出すsentinel coreを作る
- [x] supervisor daemonへsentinelを配線し警報を耐久化する
- [x] 警報からprobeを経て自動holdへ繋ぐ
- [x] 管理daemonのdispatchをworktree分離へ広げ、実runで早期検知を発火させる
- [x] 設計をADRへ残しreleaseまで通す

epoch駆動の切り離しは、st-005を閉じた後に同じ流れで済ませた（[ADR 0143](adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md)
Decision 8）。残りは下記の独立課題が持つ。

---

# executorのprocess分離（静止の証明）— 完了

工程状態の正本はLattice storeの`io-sentinel` plan（st-004・st-005の後、同じ流れで完了）。
設計は[ADR 0143](adr/0143-io-sentinel-is-an-early-warning-not-a-finding.md) Decision 9、
実測は[受入証拠](evidence/2026-07-28-io-sentinel-live-run.md)。

**holdの静止証明は、executorが自分を止められることを前提にしていた。** controller自身の
processで作業していると、止めれば応答できず止めなければ証明できない——構成として証明不能だった。
workerを別processへ出し、`detached`で独立process groupへ置き、barrierでSIGSTOPして止まった木を
読む形にした。dispatch応答は`worker_process`で誰を止めればよいかを名指しする
（`adapter_dispatch_response.v2`）。

これで**警報からholdまでが実runで1本に繋がった**。検出は8,000 ms（worker完了待ち）から
663 msへ縮んだ。従来値はworkerの実行時間そのものなので、長い作業ほど差が開く。

配線の途中で、この経路のholdが一度も実行されていなかったために露出していなかった不整合が
3件出た（artifact digestの取り違え、barrierが完走を待っていた、`process_children`欠落）。
さらに、attestationの形が読んでいたcodeと実際に流れているものとで違った——`direct_process_
observation`はv2、`direct_worktree_fingerprint`はv1である。**両側のdigestを出力させて初めて
分かった。** 推測で形を合わせようとした時間が最も長かった。

---

# seam検証網の残課題

`docs/plan_seam-cost.md`のsc-001で張った網（ADR 0145）が覆っていない経路:

- **手動変換＋recompile（seam_split）の経路。** 五条件は`run seam resolve`の隔離変換で走る。
  AIが自分で変換して着地させ、直接recompileへ出すと、`verifySeamSplitSuccessor`の構造検査
  （base前進・祖先・宣言した競合辺の消滅・創作宣言の不在）だけが見る。切断参照の網をこの
  経路へも張るには、後継baseに対して同じ計数を行う口が要る。実runでこの経路を使う頻度を
  見てから起票する。
- **sensorが抽出しない依存。** 動的参照、別repositoryへの依存、実行時に決まるpathは
  fresh indexに映らないので網にも映らない。計画段階の宣言と実行段階の境界検知が引き続き持つ。

# 管理runtimeのLinux検証

工程状態の正本はLattice storeの`runtime-linux-parity` plan。

**管理runtimeのdaemon lifecycleは、いまmacOSでだけ検証している。** 公開CI（ubuntu）で
実daemonを起こす統合testを走らせると通らない。これは`process.platform === 'darwin'`の
gateで**skipしているが、skipは「Linuxで動く」という主張ではない**——未検証であることを
明示する印である。

分かっている不通過要因:

- `observeMacosBinaryIdentity`が`/usr/bin/codesign`に依存する。macOSにしか無い。
  署名済みhost binaryの同一性照合はmacOS固有の機能であり、Linuxでは別の手段が要る。
- **2026-07-28に依存が増えた。** worker processの分離で`detached` spawn・SIGSTOP・`/bin/ps`の
  `lstart`解析（process start identity）を使うようになった。いずれもmacOSでのみ検証している。
  `lstart`の書式はLinuxのpsと異なるため、静止の証明はそのままでは移らない。
- 残りの不通過箇所は未特定。socket所有の観測は移植済み（`runtime-socket-owner.mjs`）で、
  そこを直したら失敗は`RUN_NOT_MANAGED`から`RUN_OUTCOME_UNKNOWN`へ進んだ。daemonが
  起動後に落ちているが、原因はまだ切っていない。

**発火条件:** Linuxで管理runtimeを実際に使う必要が出た時、またはLinux利用者からの報告が
1件出た時に着手する。それまではmacOS検証済みとして扱い、READMEにもそう書く。

## 工程

- [ ] 管理runtime daemonがLinuxで通らない原因を特定する
- [ ] codesign依存をplatform非依存の同一性照合へ置き換えるか、macOS限定として契約へ書く

## authoring CLIの発見可能性——正しい入口がヘルプに無い（2026-07-29・ServerManagerで実測）

ServerManagerで2つ目の戦役plan（`parent-child-repair`、26 ToDo）を起票する際、
0.34.2で以下に当たった。**いずれもstore・契約・digestのコアではなくCLIの案内の問題**であり、
実装は正しく動く。詰まるのは「どう呼べばよいか」がCLIから読み取れない点にある。

正しい手順（extraction v2 → `lattice todo migrate`）はcaveatに記録済みで、それを引いた後は
26 task・27依存の移行が一度で通った。つまり**知っていれば数分、知らなければsrcを読む数十分**という
差が出ている。既に踏んだ人間（AI）の記録が無ければ辿り着けない状態になっている。

### 1. `lattice todo migrate` が `lattice todo --help` に載っていない

既存storeへplanを追加する**唯一の入口**なのに、Read commands / Write commandsのどちらにも
現れない。`lattice plan create`はstore初期化専用で、既存storeでは
`{"code":"STORE_WRITE_CONFLICT","message":"store_already_exists"}`を返す。
ヘルプだけを見ると「2つ目のplanは作れない」と読める。実際は`src/todo-cli.mjs`の
`argv[0] === 'migrate'`分岐が入口。

### 2. `lattice plan create --schema --json` が v1 を返す

storeが実際に要求するのは v3。`--schema-version 3 --json` を明示しないと違う版のスキーマを掴み、
`phases` / `phase_accept_dependencies` を欠いた入力を作ってしまう。既定を最新版にするか、
少なくとも「これは最新ではない」と出力へ書く。

### 3. revise / revise-set / revise-phase / migrate に `--schema` が無い

authoring inputの形式をCLIから取得する手段がない。`PHASE_REVISION_V3_KEYS` は必須キー12個、
`lattice.todo_extraction.v2` は task ごとに `source`（origin_line / source_commit /
heading_path / markdown_depth / checkbox_state）と `migration_context` を要求するが、
これらは `src/todo-revision.mjs` と `src/todo-migration.mjs` を読まないと分からない。
`plan create` と同じく `--schema --json` を生やすのが最小の解。

### 4. スキーマ違反が、どのフィールドかを示さない

`phase_accept_dependencies` の配列ソート漏れで返るのは
`{"code":"INPUT_INVALID","message":"plan_create_schema_invalid","detail":{"reason":"plan_create_schema_invalid"}}`
のみで、**detailがmessageの反復**。特定に試行錯誤が要った。
「tasks / phases / edges は id 順ソート」は既知だったが、`phase_accept_dependencies` も
ソート必須である点はどこにも書かれていない。せめて違反した配列名を detail に載せる。

### 5. `lattice plan show <key>` が無い

planの内容を読む導線が分散している。`lattice todo bindings --plan <key>` は
compile_binding付きtaskだけを投影するため、通常のplanでは `{"bindings": []}` を返し、
**「planが空」と誤読させる**。実体を見るには `.lattice/todo/plans/<key>/<ver>/plan.json` を
直接読むしかない。

## 工程

- [x] `lattice todo --help` に migrate を載せ、既存storeへのplan追加が入口として読めるようにする
- [x] `plan create --schema --json` の既定を最新版にする（または非最新である旨を出力へ含める）
      （現在の既定は`lattice.plan_create_input.v4`）
- [x] revise / revise-set / revise-phase / migrate に `--schema --json` を生やす
- [x] スキーマ違反時の detail に、違反したフィールド名（配列名・ソート違反の位置）を`pointer`として載せる
- [x] `lattice plan show <key>` を追加し、bindings が空を返すことでの誤読を解消する

## 配布対象外native sensorのWASM parity（2026-08-01実測）

git管理外のDarwin native prebuildを使って全parity testを走らせると、既存fixture 15件でWASMとの差が
残っている。npm packageはnative prebuildを含まず、正規配布経路は`./sensor/dist`のWASMである。
v0.39.0で修正した小文字共有値はTypeScript／Go／Python／Javaの4言語で一致を確認したが、native版を
将来配布対象へ加える条件は全parityのgreenであり、現状のprebuildを配布済みと扱ってはならない。

### 工程

- [ ] native／WASMの既存fixture 15件の差分を分類し、仕様差と実装欠陥を分ける
- [ ] 全parityがgreenになった後だけnative prebuildの配布可否を裁定する

## plan跨ぎの依存線が存在できない（2026-08-09実測・オーナー裁定: 改良実装へ）

t19実戦（run `t19-scope-split-20260809-2134`）で実測した製品の穴。scope-split-viz planの
v2（入れ子表示の受入）は、受入条件①が「splitの実データ（parent_task_id系譜）で描ける」を要求し、
その実データはscope-split planのs6実行だけが生産する——**受入入力の依存が2つのplanを跨ぐ**。
だがLatticeの依存線はplan内DAGに閉じており、plan間の辺は宣言も判定もできない。

実害（同日実測）:
- storeはv2をin-progressと表示するが実態は入力待ちで、機械の状態が実態から乖離した
  （オーナーが「待機中じゃないの？」と混乱・席はroomの会話で依存を人力運搬した）
- 席数標準「ready＋active実装ToDo数」（peertable決定68）の入力が狂う——線の無い依存は
  「activeに見える待ち席」を作り、親の席数制御ループを騙す

方向（設計は着手時に実測で確定・ここでは候補の記録まで）: cross-plan辺の導入／受入入力を
machine-held obligationとして持つ／受入工程を産出側planへ置く作法の正典化。
frontier・ready判定・ganttの表示・independence compileへの波及を含めて切る。

### 工程

- [x] t19証跡着地後、次campaignとして`todo migrate`で起票する（担当は文脈保持席=Rin想定）——実施済み: `cross-plan-dependencies-20260809`としてmigrate→cp1..cp4→terminal accept `e9545d6` まで完了（2026-08-09）

**設計原則（オーナー裁定 2026-08-09・要件の芯）**: plan fileが別である以上、Lattice工程へ載せる
瞬間（compile時）に跨ぎ線を発見できなくてもよい。**開発中に発見されたなら、その時に線を繋げる
こと**が要件である——発見時接続。これは製品の二段構え（計画時に完全な分断は得られない・
埋め合わせは実行段階の検知が持つ）の依存線への適用であり、静的発見の完全性を追う方向
（解決不能）へ設計を向けないこと。繋いだ線はready/frontier判定・gantt表示・席数標準の入力へ
即座に反映される。

## 入れ子表示v3: 既定で展開・その場表示・箱が育つ（オーナー裁定 2026-08-09）

v1/v2はトグル開閉型（親は1個の箱・開くと内側パネル）で受入済みだが、オーナーの本来の期待は
**標準状態で展開済み**——工程の箱がある「その場」に内部DAGが最初から描かれ、**親箱が中身に応じて
縦横に育つ**形。開閉は既定でなく例外操作（畳む側）へ逆転する。layoutエンジンへの影響が本体:
親箱の寸法が内部DAGで決まり、周囲の箱・辺・行がそれに押されて再配置される。再帰（箱の中の箱）でも
成立すること。v2の受入は書かれた仕様に対して正当であり、reopenしない——本項は仕様の写し漏れを
継承する続編である。

### 工程

- [ ] cross-plan dependency campaignの後（またはオーナー指示の優先順で）、`todo migrate`で起票する

## project跨ぎの工程可視性: 対象repoのページに他project planのtaskが映らない（2026-08-09実測）

peertableページのplanが全完了表示の一方、進行中のt21（peertable 0.3.5出荷）はLattice storeの
`roundtable-exec-20260809`（lane=peertable）に属し、peertableページから見えない——オーナーが
「工程全部終わってることになってるじゃん」と誤読した実例。plan跨ぎ線（cp系）は同一project内の
接続であり、これはそのproject跨ぎ版。候補: projectページへ「このrepoを対象にする他project planの
task」を読み取り専用で投影する（正本は移さない・laneまたはtarget宣言を根拠にする）。

### 工程

- [ ] cp系campaignの受入後、続編として起票を検討する
