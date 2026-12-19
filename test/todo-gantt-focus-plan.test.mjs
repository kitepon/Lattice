// Oldest-goal focus: open tasks of focus_plan_key are drawn with a distinct frame + text mark + legend;
// readiness (dashed frame) stays separate, and display never derives focus itself.
import assert from 'node:assert/strict';
import test from 'node:test';

import { layoutTodoGantt } from '../src/todo-gantt-layout.mjs';
import { projectTodoGanttPresentation } from '../src/todo-gantt-presentation.mjs';
import { renderTodoGanttHtml } from '../src/todo-gantt-html.mjs';

const ref = (plan_key, task_id) => ({ project_id: 'project-1', plan_key, task_id });
const member = (plan_key, statuses) => {
  const ids = Object.keys(statuses);
  const tasks = ids.map((task_id) => ({ task_id, title: task_id, lane: 'lane', narrative_ref: null,
    compile_binding: null, kind: 'task', design_memo: 'm', done_condition: 'd' }));
  return {
    plan: { project_id: 'project-1', plan_key, schema: 'lattice.todo_plan.v10', tasks,
      hard_dependencies: ids.length > 1 ? [{ from: ref(plan_key, ids[0]), to: ref(plan_key, ids[1]) }] : [], joins: [] },
    tasks: ids.map((task_id) => ({ task_id, status: statuses[task_id], started_at: null, done_at: null,
      blocked_reason: null, evidence: null, evidence_unverified: false })),
  };
};
// F (oldest plan) has one open task feeding G's chain t1 -> t2 -> t3; U is an unrelated plan; G also has a done card.
const chain = (plan, ids) => ids.slice(1).map((id, i) => ({ from: ref(plan, ids[i]), to: ref(plan, id) }));
const f = member('F', { f1: 'pending' });
f.plan.hard_dependencies = [{ from: ref('F', 'f1'), to: ref('G', 't1') }];
const g = member('G', { t1: 'pending', t2: 'pending', t3: 'pending', t0: 'done' });
g.plan.hard_dependencies = chain('G', ['t1', 't2', 't3']);
const read = { schema: 'lattice.todo_store_read.v1', project_id: 'project-1', members: [f, g, member('U', { u1: 'pending' })] };
const GOAL = ['G/t3'];
const TREE = ['F/f1', 'G/t1', 'G/t2', 'G/t3'];
const render = (options) => {
  const layout = layoutTodoGantt(read, { scope: 'all', ...options });
  return { layout, html: renderTodoGanttHtml({ readModel: read, layout, narratives: [], anchorOutcomes: [],
    presentation: projectTodoGanttPresentation(read, null), metadata: {} }).html };
};
const card = (html, task) => html.match(new RegExp(`<g class="todo-node[^"]*"[^>]*data-task-id="${task}"[^>]*>.*?</g>`, 'u'))[0];

test('tree cards are focus; only the goal (right end) is focus_goal; done and unrelated are not', () => {
  const { layout, html } = render({ focusGoalCardIds: GOAL, focusTreeCardIds: TREE });
  const flags = Object.fromEntries(layout.nodes.map((n) => [n.ref.task_id,
    [n.visibility.focus, n.visibility.focus_goal, n.visibility.next_ready]]));
  assert.deepEqual(flags, {
    f1: [true, false, true], t1: [true, false, false], t2: [true, false, false], t3: [true, true, false],
    t0: [false, false, false], u1: [false, false, true],
  });
  assert.equal((html.match(/class="todo-node[^"]*focus-node/gu) ?? []).length, 4);
  assert.equal((html.match(/◆ 最古ゴール</gu) ?? []).length, 1); // the badge is on the goal only
  assert.equal((html.match(/>最古ゴールの木</gu) ?? []).length, 3);
  assert.match(card(html, 't3'), /aria-label="最古ゴール。工程t3/u);
  assert.match(card(html, 't3'), /◆ 最古ゴール</u);
  assert.match(card(html, 'f1'), /aria-label="最古ゴールの木。工程f1/u);
  assert.doesNotMatch(card(html, 'f1'), /◆ 最古ゴール</u);
  assert.doesNotMatch(card(html, 't1'), /next-ready-node/u); // waiting: tree colour, not startable
  assert.match(card(html, 'f1'), /next-ready-node/u);
  assert.doesNotMatch(card(html, 'u1'), /最古ゴール/u);
  assert.match(html, /◆ 橙の太枠と橙の線: 最古ゴール（右端）と、そこへ繋がる未完了工程/u);
  assert.match(html, /--focus:#c2410c/u);
});

test('edges between two tree cards carry the focus edge class; others do not', () => {
  const { layout, html } = render({ focusGoalCardIds: GOAL, focusTreeCardIds: ['F/f1', 'G/t1', 'G/t3'] });
  const edges = Object.fromEntries(layout.edges.map((e) => [`${e.from.task_id}>${e.to.task_id}`, e.visibility.focus]));
  assert.deepEqual(edges, { 'f1>t1': true, 't1>t2': false, 't2>t3': false });
  assert.equal((html.match(/class="dependency-edge[^"]*focus-edge/gu) ?? []).length, 1);
  assert.match(html, /\.focus-edge \.edge-route\{stroke:var\(--focus\)/u);
});

test('display never derives focus: no option lists (or a stale focusPlanKey) means nothing is marked', () => {
  for (const options of [{}, { focusPlanKey: 'G' }, { focusGoalCardIds: [], focusTreeCardIds: [] }]) {
    const { layout, html } = render(options);
    assert.ok(layout.nodes.every((n) => n.visibility.focus === false && n.visibility.focus_goal === false));
    assert.doesNotMatch(html, /class="todo-node[^"]*focus-node|class="focus-legend"|class="focus-badge"/u);
  }
});
