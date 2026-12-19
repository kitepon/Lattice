import { PHASE_STATUS_LABEL, SEAM_GUIDANCE_LABEL } from './todo-gantt-html-shared.mjs';
import { SEAM_PROPOSAL_GUIDANCE_CODES, todoIndependenceGuidance } from './todo-independence-guidance.mjs';

/**
 * F2 (Owner 2026-12-05, option a): the chart viewer in English. The renderers write Japanese; this turns a served
 * page into English one text node and one attribute value at a time, by whole-value phrases and patterns, so text
 * an author wrote (titles, memos, notes) is left as written unless it is exactly one of the viewer's own phrases.
 * The embedded JSON data and the stylesheet are never touched.
 * shortcut: a phrase table over the rendered page; a renderer string added without an entry here stays Japanese
 * in English view. Move the copy into the renderers when the viewer needs a third language.
 */

const STATUS = Object.freeze({ 未着手: 'Not started', 作業中: 'In progress', 完了: 'Done', ブロック中: 'Blocked',
  状態不明: 'Unknown status' });
const INDEPENDENCE = Object.freeze({ 独立検証済: 'Verified independent', 要直列: 'Must run in series', 未検査: 'Not checked' });
const SEVERABILITY = Object.freeze({ コードの分割で並列化しうる: 'can run in parallel after splitting the code',
  共有状態のため直列必須: 'must run in series (shared state)' });
const COVERAGE = Object.freeze({
  'このplanには独立性の記録がまだありません': 'This plan has no independence record yet.',
  '記録はありますが、その後のコード変更で失効しています': 'A record exists, but later code changes made it stale.',
  '記録は計画の古い版のもので、今の工程のつながりには当てはまりません': 'The record is for an older version of the plan and does not fit how the tasks connect now.',
});
const BINDING_HINT = 'The declaration is in the witness set; it reaches the proposal only after independence compile and seam-proposal compile run again.';
const SEAM_GUIDANCE_EN = Object.freeze({
  seam_proposal_unrecorded: 'No seam proposal has been generated for this plan yet. This does not mean there is nothing to propose; no record exists.',
  seam_proposal_superseded: 'The plan or the independence record it was built from has changed, so this seam proposal does not describe the current conflicts.',
  seam_proposal_stale: 'HEAD moved after the seam proposal was generated, so its structural evidence does not point at the current code.',
  seam_proposal_binding_overlap: `Several ToDos declare the same symbol in the same resource as their own, so it is not decided which side to cut and the cut cannot be bound. ${BINDING_HINT}`,
  seam_proposal_binding_outside_resource: `A symbol named in concern_anchors lies outside the resource named by within, so it does not explain splitting that resource and cannot be used to bind. ${BINDING_HINT}`,
  seam_proposal_binding_symbol_unresolved: `The sensor could not resolve a symbol named in concern_anchors at that name and path. It is not matched to a similar symbol, so nothing is bound. ${BINDING_HINT}`,
  seam_proposal_binding_resource_unresolved: `The sensor could not resolve the resource that concern_anchors within points at, so it is not settled which resource the declaration is about. ${BINDING_HINT}`,
  seam_proposal_binding_ambiguous: `A declared symbol falls on more than one side of the cut, so it is not decided which ToDo owns which side. ${BINDING_HINT}`,
  seam_proposal_binding_missing: `Nothing declares which ToDo touches what inside the contested resource, so the cut cannot be bound to owners. Neither dependency lines nor call edges decide ownership. ${BINDING_HINT}`,
  seam_proposal_verified: 'The seam proposal record matches the current plan, independence record and HEAD.',
});
const SEAM_LABEL_EN = Object.freeze({
  seam_proposal_unrecorded: 'No split proposal made yet',
  seam_proposal_superseded: 'The plan or the independence record changed, so the split proposal is out of date',
  seam_proposal_stale: 'The code changed, so the split proposal is out of date',
  seam_proposal_binding_overlap: 'Ownership declarations overlap',
  seam_proposal_binding_outside_resource: 'A declaration points outside the resource',
  seam_proposal_binding_symbol_unresolved: 'A declared symbol cannot be found',
  seam_proposal_binding_resource_unresolved: 'A declared resource cannot be found',
  seam_proposal_binding_ambiguous: 'It is not decided which task owns which side',
  seam_proposal_binding_missing: 'No ownership declaration',
  seam_proposal_verified: 'The split proposal is up to date',
});
const PHASE_STATUS_EN = Object.freeze({
  locked: 'Waiting for earlier Phases', active: 'In progress', gate_ready: 'Waiting for audit', reviewing: 'Under audit',
  accepted: 'Accepted', rejected: 'Sent back', closed_unaudited: 'Closed without audit',
});
const PHASE_WORDS = new Map(Object.entries(PHASE_STATUS_LABEL).map(([code, japanese]) => [japanese, PHASE_STATUS_EN[code]]));

const PHRASES = new Map(Object.entries({
  ...STATUS,
  // page frame
  '図のズーム': 'Diagram zoom', 縮小: 'Zoom out', 拡大: 'Zoom in', 等倍: 'Actual size', 全体表示: 'Fit',
  '縦=依存段階（時間ではない）': 'Vertical = dependency stage (not time)',
  縦方向を主にスクロール可能な依存工程図: 'Dependency chart (scrolls mainly vertically)',
  選択工程の詳細と全工程一覧: 'Selected task details and all tasks',
  '（表示上限のため省略）': '(left out: display limit)',
  'ページ全体の大きさが上限を超えたため、目的・設計メモ・終了条件・作業記録を省いて描いています': 'The page is over its size limit, so design memos, done conditions and work logs are left out.',
  '埋め込み文章が上限を超えたため、超えた分の目的・設計メモ・終了条件・作業記録を省いて描いています': 'The embedded text is over its limit, so the design memos, done conditions and work logs beyond it are left out.',
  一部を省いて表示しています: 'Shown with parts left out',
  // right pane
  概要: 'Overview', 選択工程へ戻る: 'Back to selected task', 全工程一覧: 'All tasks', 全工程: 'All tasks', 構造検査: 'Structure inspection',
  工程を選択してください: 'Select a task',
  '左の依存工程図から工程を選ぶと、題名・状態・前提・後続を表示します。': 'Select a task in the chart to see its title, status, prerequisites and dependents.',
  'Latticeに登録された全工程を現在の状態とともに表示しています。planは動いているものを最終活動の新しい順で上に、完走したものを古い順で下にまとめ、plan内は登録順です。': 'Every task registered in Lattice, with its current status. Plans still moving come first, most recently active first; finished plans follow, oldest first. Within a plan, tasks keep their registration order.',
  '作業中の工程はありません。': 'No task is in progress.',
  作業記録の読取警告: 'Work log read warnings',
  '今すぐ着手できる工程はありません。': 'No task is ready to start now.',
  '同時着手の推奨:': 'Recommended to start together:', '着手候補:': 'Ready to start:', '1工程です。': '1 task.',
  '並列可否:': 'Parallel:',
  '既定では、今すぐ着手できる工程を全部同時に始めます。一部だけを順に始める場合は理由が必要です。': 'By default every task that is ready to start begins at the same time; starting only some of them one after another needs a reason.',
  'カテゴリ:': 'Category:', '正規ID:': 'Canonical ID:', 'ブロック理由:': 'Blocked because:', 理由未記録: 'No reason recorded',
  '登録済みの前提工程はありません。図だけでは着手してよいかを判定しません。': 'No prerequisites are registered. The chart alone does not decide whether it can start.',
  '今すぐ着手できる工程の一つです。着手できる他の工程と同時に始められるかは、下の並列可否で判断してください。': 'One of the tasks ready to start now. Whether it can start together with the other ready tasks is given under Parallel below.',
  '今すぐ着手できる工程はこれだけです。': 'The only task ready to start now.',
  '完走済みのため既定の図には描いていません。左上の「完走済み」バッジを押すと、このページ内で表示できます。': 'Finished, so not drawn in the default chart. Press the “finished” badge at the top left to show it on this page.',
  '完走済みのため図には描いていません。図に出すには動的dashboardを': 'Finished, so not drawn in the chart. To draw it, start the dynamic dashboard with',
  'で起動してください。': '.',
  前提工程: 'Prerequisites', 後続工程: 'Dependents',
  '登録済みの前提工程はありません。': 'No prerequisites registered.', '登録済みの後続工程はありません。': 'No dependents registered.',
  開発者向け診断: 'Developer diagnostics',
  作業記録: 'Work log', '記録はありません。': 'No records.', 現行: 'Current',
  '作業記録を読み取れません。概要の読取警告を確認してください。': 'The work log cannot be read. See the read warnings in the overview.',
  '安全上表示できない要素を除外しました。': 'Elements that cannot be shown safely were removed.',
  設計メモ: 'Design memo', '目的（ゴールまでの繋がり）': 'Purpose (path to the goal)', '（ゴール）': '(goal)',
  '（purpose未記録）': '(purpose not recorded)', ほかの経路: 'Other routes', '（上限まで）': '(capped)',
  '埋め込み文章が上限を超えたため省略しました。': 'Left out: the embedded text is over its limit.', '未登録（legacy ToDo）': 'Not recorded (legacy ToDo)', 終了条件: 'Done condition',
  'を通すと判定できます。': 'to judge it.',
  'この工程が作業中のあいだ、次の着手候補は同時に始められません。': 'While this task is in progress, these ready tasks cannot start at the same time.',
  '着手済のため同時着手の判定対象ではありません。現在の着手候補に、この工程と競合するものはありません。': 'Already started, so it is not judged for starting together. No task now ready conflicts with it.',
  'まだ着手候補ではないため判定していません。前提工程が片付いて着手候補に入った時点で判定します。': 'Not ready to start yet, so not judged. It is judged once its prerequisites are done and it becomes ready.',
  '独立検証済です。記録時点の宣言境界では他のready工程と干渉しません。': 'Verified independent. Within the declared boundaries at the time of the record, it does not interfere with other ready tasks.',
  '要直列です。': 'Must run in series.',
  // legend
  工程図の凡例: 'Chart legend', カテゴリ説明: 'Category descriptions',
  '破線枠: 今すぐ着手できる工程': 'Dashed frame: ready to start now',
  '◆ 橙の太枠と橙の線: 最古ゴールと、そこへ繋がる未完了工程（着手可否は破線枠で見分ける）': '◆ Thick orange frame and line: the oldest goal and the open tasks leading into it (dashed frame shows which can start)',
  '◆ 最古ゴール': '◆ Oldest goal', '太線: 構造上の最長依存鎖': 'Thick line: longest dependency chain',
  '半円: 非接触の線交差': 'Half circle: lines crossing without joining', '黒丸: 論理上の合流': 'Black dot: logical join',
  '∥ 独立検証済': '∥ Verified independent', '⛓ 要直列': '⛓ Must run in series', '? 未検査': '? Not checked',
  '縦方向は時間ではなく、登録済み依存関係による工程段階です。今すぐ着手できる工程は、全部同時に始めるのが既定です。登録していない資源や、作業する側の制約で一部だけを選ぶ場合は、理由を記録します。構造上の最長依存鎖は各工程を同じ重みとして数え、実時間・工数・納期を表しません。': 'Vertical position is the dependency stage, not time. By default every task that is ready to start begins at the same time; choosing only some of them because of unregistered resources or limits on the side doing the work needs a recorded reason. The longest dependency chain counts every task with the same weight and does not show real time, effort or deadlines.',
  '縦方向は時間ではなく、登録済み依存関係による工程段階です。同時着手できるかはカードの並列可否で判断してください。未検査の工程は依存線が無くても並列可の根拠になりません。構造上の最長依存鎖は各工程を同じ重みとして数え、実時間・工数・納期を表しません。': 'Vertical position is the dependency stage, not time. Whether tasks can start together is given by Parallel on each card. A task that is not checked is no evidence for running in parallel, even without a dependency line. The longest dependency chain counts every task with the same weight and does not show real time, effort or deadlines.',
  '後続に作業中・未着手が残っていない完了工程は図から外しています。生きた工程とその直接の前提工程は必ず描きます。上のバッジを押すと外した工程も含めて描きます。総数・進捗・最長依存鎖は外す前の全工程で数えています。': 'Finished tasks with nothing in progress or not started after them are left out of the chart. Live tasks and their direct prerequisites are always drawn. Press the badge above to draw the left-out tasks too. Totals, progress and the longest chain count every task.',
  '後続に作業中・未着手が残っていない完了工程は図から外しています。生きた工程とその直接の前提工程は必ず描きます。外した工程は右の「全工程」から辿れ、図に出すには動的dashboardを': 'Finished tasks with nothing in progress or not started after them are left out of the chart. Live tasks and their direct prerequisites are always drawn. The left-out tasks are in “All tasks”; to draw them, start the dynamic dashboard with',
  'で起動してください。総数・進捗・最長依存鎖は外す前の全工程で数えています。': '. Totals, progress and the longest chain count every task.',
  // svg
  Todo依存工程図: 'ToDo dependency chart', カテゴリ別ToDo集計表: 'ToDo count by category',
  '縦方向は登録済み依存関係による工程段階。構造上の最長依存鎖は各工程を同じ重みとして数え、実時間・工数・資源律速を表さない。': 'Vertical position is the dependency stage. The longest dependency chain counts every task with the same weight and does not show real time, effort or resource limits.',
  // connections, phases, seams
  接続: 'Connections', 他条件に接続: 'Connected to a condition', 優先接続: 'Priority connection',
  分割待ち: 'Waiting for split', 関数分割: 'Function split',
  '状態の意味:': 'What this state means:', '次の一歩:': 'Next step:', 'Phase進捗': 'Phase progress',
  '全ToDoは完了していますが、終端監査がまだ受理されていません。': 'Every ToDo is done, but the terminal audit has not been accepted yet.',
  '終端監査を実施中です。受理または棄却の判断がまだ記録されていません。': 'The terminal audit is under way. No accept or reject decision is recorded yet.',
  '終端監査で棄却され、修正または再監査が必要です。': 'The terminal audit rejected it; it needs fixes or a new audit.',
  '終端監査（暗黙）': 'Terminal audit (implicit)',
  'ToDo完了とPhase受理は別です。Phaseは重監査の順序を表し、通常ToDoの開始順はToDo依存だけで決まります。': 'A ToDo being done and a Phase being accepted are different things. Phases order the heavy audits; when an ordinary ToDo can start depends only on ToDo dependencies.',
  'ToDo完了とPhase受理は別です。監査待ちの間は、後続Phaseはまだ解放されません。': 'A ToDo being done and a Phase being accepted are different things. While a Phase is waiting for audit, later Phases are not released yet.',
  '監査:': 'Audit:', 重監査: 'Heavy audit', 標準: 'Standard', 軽監査: 'Light audit', 終端監査: 'Terminal audit',
  ...Object.fromEntries(PHASE_WORDS),
  Seam判定: 'Seam verdict', 分割して並列にできる候補: 'Can be split to run in parallel', 意図して直列: 'Serial by design',
  判断には証拠が足りない: 'Not enough evidence to decide',
  '進行中のPhaseはありません。': 'No Phase is in progress.',
  次に必要な証拠: 'Evidence needed next', 判定理由: 'Reasons', 提案する所有境界: 'Proposed ownership boundaries',
  '影響test:': 'Affected tests:', Seam提案: 'Seam proposals',
  // structure inspection
  '工程依存図とは別の面です。task、data、code、external、commit provenanceを最終的な受渡しとして表示します。': 'A view separate from the dependency chart. It shows task, data, code, external and commit provenance as the final handoff.',
  読取不能: 'Unreadable', 指摘: 'Findings', '保存artifactに指摘はありません。': 'The saved artifact has no findings.',
  '保存artifactにedgeはありません。': 'The saved artifact has no edges.', 次の操作: 'Next commands', 構造検査の指摘: 'Structure inspection findings',
  '指摘はありません。': 'No findings.', plannedからの変更なし: 'No change from planned', '次:': 'Next:',
  工程変換: 'Task transform', データ: 'Data', コード: 'Code', 既存コード: 'Existing code', 外部契約: 'External contract',
  定数: 'Constant', 最終成果: 'Final product', 入力: 'Input', 出力: 'Output', 受渡し: 'Handoff',
  既存コード関係: 'Existing code relation', 実装commit: 'Implementation commit',
  // display states
  '表示から除いた対象:': 'Left out of the view:', '表示していない情報:': 'Not shown:',
  'Lattice — まだ工程表がありません': 'Lattice — no chart yet', まだ工程表がありません: 'No chart yet',
  'このリポジトリには、まだ工程表（plan）が作られていません。最初の一歩は、雛形を出して、目的と最初の工程を書くことです。': 'This repository has no chart (plan) yet. The first step is to print the template and write the goal and the first tasks.',
  '工程表を作ると、このページは自動で更新されます。': 'This page updates by itself once the chart exists.',
  '状態:': 'State:', 'Lattice — 表示できる工程がありません': 'Lattice — nothing to show',
  表示できる工程データがありません: 'No chart data to show', '計画の状態を読み取れませんでした:': 'The plan state could not be read:',
  '読み取れるようになると、このページは自動で更新されます。': 'This page updates by itself once it can be read.',
  '未検証の現在の状態を表示中。計画は整合していない:': 'Showing the current, unverified state. The plan is inconsistent:',
  'Latticeで管理しているプロジェクトの依存工程と進捗を確認できます。': 'See the dependency chart and progress of a project managed by Lattice.',
  ...Object.fromEntries(SEAM_PROPOSAL_GUIDANCE_CODES.map((code) => [todoIndependenceGuidance(code).message, SEAM_GUIDANCE_EN[code]])),
  ...Object.fromEntries(SEAM_PROPOSAL_GUIDANCE_CODES.map((code) => [SEAM_GUIDANCE_LABEL[code], SEAM_LABEL_EN[code]])),
}));

const STATUS_WORDS = Object.keys(STATUS).join('|');
const status = (word) => STATUS[word] ?? word;
const taskRef = (text) => text.replace(/^工程 ?(\S+)/u, 'Task $1').replace(/（図では非表示）$/u, ' (not drawn in the chart)');
const terminal = (host) => host.replace(/^端末(\d*)/u, (all, number) => (number === '' ? 'Terminal' : `Terminal ${number}`));

const PATTERNS = [
  [/^Lattice — (.+) 依存工程図$/u, (name) => `Lattice — ${name} dependency chart`],
  [/^(.+) 依存工程図$/u, (name) => `${name} dependency chart`],
  [/^監査前 (\d+)件: (.*)$/su, (count, rest) => `Awaiting audit: ${count}: ${rest.replace(/（([^（）]+)）/gu, (all, word) => ` (${PHASE_WORDS.get(word) ?? word})`)}`],
  [new RegExp(`^(☐|▶|✅|⛔|\\?) (${STATUS_WORDS})(?: (\\d+))?$`, 'u'), (mark, word, count) => [mark, status(word), count].filter((part) => part !== undefined).join(' ')],
  [new RegExp(`^(${STATUS_WORDS}) · 工程 (.+)$`, 'u'), (word, id) => `${status(word)} · Task ${id}`],
  [/^(∥|⛓|\?) (独立検証済|要直列|未検査)$/u, (mark, word) => `${mark} ${INDEPENDENCE[word]}`],
  [new RegExp(`^工程(\\S+?)。(${STATUS_WORDS})。(.*)。正規ID (\\S+?)(。今すぐ着手できる工程)?(?:。並列可否は(独立検証済|要直列|未検査))?$`, 'su'),
    (id, word, middle, canonical, ready, independence) => `Task ${id}. ${status(word)}. ${middle.replace('。', '. ')}. Canonical ID ${canonical}${ready ? '. Ready to start now' : ''}${independence ? `. Parallel: ${INDEPENDENCE[independence]}` : ''}`],
  [new RegExp(`^工程(\\S+?): (.*) — (${STATUS_WORDS}) — (.*) — 正規ID (\\S+)$`, 'su'),
    (id, title, word, lane, canonical) => `Task ${id}: ${title} — ${status(word)} — ${lane} — Canonical ID ${canonical}`],
  [/^工程 (\S+) — (.*)$/su, (id, title) => `Task ${id} — ${title}`],
  [/^工程 (\S+?)(（図では非表示）)?$/u, (id, hidden) => taskRef(`工程 ${id}${hidden ?? ''}`)],
  [/^工程 (.+) の内部工程を開く$/u, (id) => `Open the inner tasks of task ${id}`],
  [/^工程 (.+) の内部工程$/u, (id) => `Inner tasks of task ${id}`],
  [/^(.+) — (\d+) ToDo、(\d+) lanes$/u, (plan, count, lanes) => `${plan} — ${count} ToDo, ${lanes} lanes`],
  [/^(\d+)工程。(.*)$/su, (count, rest) => `${count} tasks. ${translateText(rest)}`],
  [/^検証済み並列 (\d+)工程(?:、要直列 (\d+)組)?(?:、未検査 (\d+)工程)?。未検査は依存線が無くても並列可の根拠になりません。$/u,
    (verified, serial, unknown) => [`Verified parallel: ${verified} tasks`, serial && `must run in series: ${serial} pairs`,
      unknown && `not checked: ${unknown} tasks`].filter(Boolean).join(', ')
      + '. A task that is not checked is no evidence for running in parallel, even without a dependency line.'],
  [/^未検査です。競合が無いのではなく、まだ判定していません。(.*?)。?宣言を書いて$/su, (reason) => `Not checked. This does not mean there is no conflict; it has not been judged yet. ${COVERAGE[reason] ?? reason} Write a declaration and run`],
  [/^(.+) — (コードの分割で並列化しうる|共有状態のため直列必須)（資源 (.*)）$/su, (other, severability, resource) => `${other.replace(/（作業中）$/u, ' (in progress)')} — ${SEVERABILITY[severability]} (resource ${resource})`],
  [/^元plan: (.+?) — 行対応を確認済み$/su, (source) => `Source plan: ${source.replace(/^参照なし/u, 'none')} — line mapping verified`],
  [/^元plan: (.+?) — 行対応を確認できないため、本文位置との対応は表示していません$/su, (source) => `Source plan: ${source.replace(/^参照なし/u, 'none')} — the line mapping could not be verified, so no position in the text is shown`],
  [/^来歴: (.+?)・記録者 (.+)$/su, (origin, recorder) => `Origin: ${origin} · recorded by ${terminal(recorder)}`],
  [/^訂正済み（後継 (.+)）$/u, (successor) => `Corrected (successor ${successor})`],
  [/^ほか (\d+)件は上限のため省略。全履歴:$/u, (count) => `${count} more left out (limit). Full history:`],
  [/^完走済み (\d+)件を非表示（押すと表示）$/u, (count) => `${count} finished hidden (press to show)`],
  [/^完走済み (\d+)件を表示中（押すと非表示）$/u, (count) => `${count} finished shown (press to hide)`],
  [/^完走済み (\d+)件を非表示$/u, (count) => `${count} finished hidden`],
  [/^完走済みとして畳んだ工程 (\d+)件$/u, (count) => `${count} finished tasks folded`],
  [/^— (.*)$/su, (rest) => `— ${translateText(rest)}`],
  [/^他条件に接続 (\d+)$/u, (count) => `Connected to a condition: ${count}`],
  [/^(工程|予定)$/u, (kind) => (kind === '工程' ? 'task' : 'schedule')],
  [/^(成立|消えた（完了していません）|開いている（その工程表を読めません）|開いている)(.*)$/su, (state, rest) => ({
    成立: 'settled', '消えた（完了していません）': 'gone (not done)', '開いている（その工程表を読めません）': 'open (that chart cannot be read)',
    開いている: 'open' })[state] + rest],
  [/^(.+)（着手できるようになったら知らせを受ける）(.*)$/su, (agent, rest) => `${agent} (is told when it can start)${rest}`],
  [/^合流条件: (.*)$/su, (ids) => `Join condition: ${ids}`],
  [/^決着済みPhase (\d+)件$/u, (count) => `Settled Phases: ${count}`],
  [/^衝突のまとまり (.+)件$/u, (count) => `conflict groups: ${count}`],
  [/^計画 (\d+)件$/u, (count) => `${count} ${count === '1' ? 'plan' : 'plans'}`],
  [/^指摘 (\d+)件$/u, (count) => `Findings: ${count}`],
  [/^変更: (.*)$/su, (fields) => `Changed: ${fields}`],
  [/^code anchor (\d+)件$/u, (count) => `code anchors: ${count}`],
  [/^変更path (\d+)件$/u, (count) => `changed paths: ${count}`],
  [/^工程数が上限を超えたため、並び順の先頭(\d+)件だけを描いています（(\d+)件を除外）$/u, (shown, left) => `Too many tasks: only the first ${shown} are drawn (${left} left out).`],
  [/^端点を図に描けない依存(\d+)件を除いて描いています$/u, (count) => `${count} dependencies whose ends cannot be drawn are left out.`],
  [/^依存数が上限を超えたため、並び順の先頭(\d+)本だけを描いています（(\d+)本を除外）$/u, (shown, left) => `Too many dependencies: only the first ${shown} are drawn (${left} left out).`],
  [/^依存が循環しているため、循環部分の工程(\d+)件の戻り方向の依存(\d+)本を除いて描いています$/u, (tasks, edges) => `The dependencies form a cycle: ${edges} backward dependencies among ${tasks} tasks in the cycle are left out.`],
  [/^独立性の記録が図に無い工程(\d+)件を指しているため、その工程には印を付けていません$/u, (count) => `The independence record points at ${count} tasks that are not in the chart, so those tasks are not marked.`],
  [/^最後に確認できた状態（(.*)）を表示中。現在の計画は整合していない:$/su, (at) => `Showing the last verified state (${at}). The current plan is inconsistent:`],
];

const JAPANESE = /[　-ヿ一-鿿＀-￯]/u;

/** One text node or attribute value, already HTML-escaped; surrounding spaces are kept. */
export function translateText(value) {
  // trim() is linear; the old lazy `(\s*)([\s\S]*?)(\s*)` regex backtracked quadratically on a long whitespace run (SEC-168).
  const core = value.trim();
  if (!JAPANESE.test(core)) return value;
  const lead = value.slice(0, value.length - value.trimStart().length);
  const tail = value.slice(lead.length + core.length);
  const exact = PHRASES.get(core);
  if (exact !== undefined) return lead + exact + tail;
  for (const [pattern, english] of PATTERNS) {
    const match = pattern.exec(core);
    if (match !== null) return lead + english(...match.slice(1)) + tail;
  }
  return value;
}

const SCRIPT_PHRASES = Object.freeze([['進捗: 接続中', 'Progress: connecting'], ['進捗: 最新', 'Progress: up to date'],
  ['進捗: 更新を反映中', 'Progress: updating'], ['進捗: エラー ', 'Progress: error '], ['進捗: 再接続中', 'Progress: reconnecting'],
  ['進捗: 一時停止', 'Progress: paused']]);

/** The served page in English. */
export function englishGanttHtml(html) {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<!--[\s\S]*?-->|<[^>]*>|[^<]+/gu, (token) => {
    if (token.startsWith('<script')) {
      return token.startsWith('<script type="application/json"') ? token
        : SCRIPT_PHRASES.reduce((text, [japanese, english]) => text.replaceAll(japanese, english), token);
    }
    if (token.startsWith('<style') || token.startsWith('<!--')) return token;
    if (token.startsWith('<')) {
      return token.replace(/^<html lang="ja"/u, '<html lang="en"')
        .replace(/(\s[\w:-]+=")([^"]*)"/gu, (all, name, value) => `${name}${translateText(value)}"`);
    }
    return translateText(token);
  });
}
