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
const read = { schema: 'lattice.todo_store_read.v1', project_id: 'project-1', members: [
  member('old', { a: 'pending', b: 'pending', c: 'done' }), member('young', { x: 'pending' })] };
const render = (focusPlanKey) => {
  const options = focusPlanKey === undefined ? { scope: 'all' } : { scope: 'all', focusPlanKey };
  const layout = layoutTodoGantt(read, options);
  return { layout, html: renderTodoGanttHtml({ readModel: read, layout, narratives: [], anchorOutcomes: [],
    presentation: projectTodoGanttPresentation(read, null), metadata: {} }).html };
};
const flags = (layout) => Object.fromEntries(layout.nodes.map((n) => [n.ref.task_id,
  { focus: n.visibility.focus, ready: n.visibility.next_ready }]));

test('open tasks of focus_plan_key are focus; done and other plans are not; waiting is not startable', () => {
  const { layout, html } = render('old');
  assert.deepEqual(flags(layout), {
    a: { focus: true, ready: true },
    b: { focus: true, ready: false }, // waits on a: focus colour, but not drawn as startable
    c: { focus: false, ready: false },
    x: { focus: false, ready: true },
  });
  assert.equal((html.match(/class="todo-node[^"]*focus-node/gu) ?? []).length, 2);
  assert.match(html, /◆ 最古ゴール/u); // text mark, not colour only
  assert.match(html, /class="focus-legend"/u); // legend label
  const waiting = html.match(/<g class="todo-node[^"]*focus-node[^"]*"[^>]*data-task-id="b"/u)[0];
  assert.doesNotMatch(waiting, /next-ready-node/u);
  assert.match(html, /\.focus-node \.node-surface\{stroke:var\(--focus\)/u);
});

test('focus tree: open upstream tasks of another plan and their edges are focus; done and unrelated are not', () => {
  const up = member('up', { u: 'pending', d: 'done', z: 'pending' });
  up.plan.hard_dependencies = [
    { from: ref('up', 'd'), to: ref('up', 'u') }, // done upstream: not focus, edge not focus
    { from: ref('up', 'u'), to: ref('old', 'a') }, // cross-plan open upstream feeding the focus plan
  ];
  const tree = { ...read, members: [read.members[0], up, read.members[1]] };
  const layout = layoutTodoGantt(tree, { scope: 'all', focusPlanKey: 'old' });
  assert.deepEqual(flags(layout), {
    a: { focus: true, ready: false }, b: { focus: true, ready: false }, c: { focus: false, ready: false },
    u: { focus: true, ready: true }, d: { focus: false, ready: false }, z: { focus: false, ready: true },
    x: { focus: false, ready: true },
  });
  const edges = Object.fromEntries(layout.edges.map((e) => [`${e.from.task_id}>${e.to.task_id}`, e.visibility.focus]));
  assert.equal(edges['u>a'], true);
  assert.equal(edges['a>b'], true);
  assert.equal(edges['d>u'], false);
  const html = renderTodoGanttHtml({ readModel: tree, layout, narratives: [], anchorOutcomes: [],
    presentation: projectTodoGanttPresentation(tree, null), metadata: {} }).html;
  assert.equal((html.match(/class="dependency-edge[^"]*focus-edge/gu) ?? []).length, 2);
  assert.match(html, /\.focus-edge \.edge-route\{stroke:var\(--focus\)/u);
  assert.match(html, /--focus:#c2410c/u);
  assert.doesNotMatch(html, /7a3fc4/u);
  const upstream = html.match(/<g class="todo-node[^"]*focus-node[^"]*"[^>]*data-task-id="u"/u)[0];
  assert.match(upstream, /next-ready-node/u); // startable upstream task keeps the startable mark
});

test('without focus_plan_key (null/absent) nothing is marked and no legend appears', () => {
  for (const focus of [undefined, null]) {
    const { layout, html } = render(focus);
    assert.ok(layout.nodes.every((n) => n.visibility.focus === false));
    assert.doesNotMatch(html, /class="todo-node[^"]*focus-node|class="focus-legend"/u);
  }
});
