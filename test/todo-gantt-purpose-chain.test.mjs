// ADR 0208: Gantt/Dashboard detail pane renders 目的（ゴールまでの繋がり） above 設計メモ and 終了条件.

import assert from 'node:assert/strict';
import test from 'node:test';

import { layoutTodoGantt } from '../src/todo-gantt-layout.mjs';
import { projectTodoGanttPresentation } from '../src/todo-gantt-presentation.mjs';
import { renderTodoGanttHtml } from '../src/todo-gantt-html.mjs';

const ref = (task_id) => ({ project_id: 'project-1', plan_key: 'main', task_id });

function fixture(purposes) {
  const tasks = ['A', 'B', 'C', 'D'].map((task_id) => ({ task_id, title: task_id, lane: 'lane', narrative_ref: null,
    compile_binding: null, kind: 'task', design_memo: '設計', done_condition: '終了',
    ...(purposes[task_id] === undefined ? {} : { purpose: purposes[task_id] }) }));
  return {
    schema: 'lattice.todo_store_read.v1', project_id: 'project-1',
    members: [{
      plan: { project_id: 'project-1', plan_key: 'main', schema: 'lattice.todo_plan.v10', tasks,
        hard_dependencies: [{ from: ref('A'), to: ref('B') }, { from: ref('B'), to: ref('C') }], joins: [] },
      tasks: tasks.map(({ task_id }) => ({ task_id, status: 'pending', started_at: null, done_at: null,
        blocked_reason: null, evidence: null, evidence_unverified: false })),
    }],
  };
}
const render = (read) => renderTodoGanttHtml({ readModel: read, layout: layoutTodoGantt(read), narratives: [],
  anchorOutcomes: [], presentation: projectTodoGanttPresentation(read, null), metadata: {} });
const panel = (html, id) => html.split('<article class="task-detail')
  .find((chunk) => chunk.slice(0, 200).includes(`&quot;${id}&quot;]"`));

test('detail pane shows the purpose chain to the goal above 設計メモ and 終了条件, escaped', () => {
  const { html } = render(fixture({ A: '<b>Aの結果</b>', B: 'Bの結果', C: 'ゴール到達', D: 'Dの結果' }));
  const a = panel(html, 'A');
  assert.ok(a.includes('目的（ゴールまでの繋がり）'));
  assert.ok(a.indexOf('目的（ゴールまでの繋がり）') < a.indexOf('設計メモ'));
  assert.ok(a.indexOf('設計メモ') < a.indexOf('終了条件'));
  assert.ok(a.indexOf('Aの結果') < a.indexOf('Bの結果') && a.indexOf('Bの結果') < a.indexOf('ゴール到達 <span>（ゴール）</span>'));
  assert.equal(a.includes('<b>Aの結果'), false);
  // a task with no downstream edge is its own goal
  assert.ok(panel(html, 'D').includes('Dの結果 <span>（ゴール）</span>'));
});

test('legacy tasks without purpose say 未登録 and still render', () => {
  const { html } = render(fixture({}));
  assert.match(panel(html, 'A'), /目的（ゴールまでの繋がり）<\/h2><p class="note-warning">未登録（legacy ToDo）/u);
});

test('the chain counts toward the prose budget', () => {
  const without = render(fixture({}));
  const withPurpose = render(fixture({ A: 'a', B: 'b', C: 'c', D: 'd' }));
  assert.ok(withPurpose.prose_bytes > without.prose_bytes);
});
