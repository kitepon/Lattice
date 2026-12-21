// ADR 0208: Gantt/Dashboard detail pane renders 目的（ゴールまでの繋がり） above 設計メモ and 終了条件.

import assert from 'node:assert/strict';
import test from 'node:test';

import { layoutTodoGantt } from '../src/todo-gantt-layout.mjs';
import { projectTodoGanttPresentation } from '../src/todo-gantt-presentation.mjs';
import { runInNewContext } from 'node:vm';
import { PURPOSE_CHAIN_HYDRATOR, renderTodoGanttHtml } from '../src/todo-gantt-html.mjs';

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

const graphOf = (html) => JSON.parse(/<script type="application\/json" data-purpose-graph>(.*?)<\/script>/su.exec(html)[1]);

// A minimal DOM: just what the hydrator uses (createElement/createTextNode/appendChild/textContent/dataset).
function fakeDocument() {
  const element = (tag) => ({ tag, children: [], dataset: {}, className: '', textContent: '',
    appendChild(child) { this.children.push(child); return child; } });
  return { createElement: element, createTextNode: (text) => ({ tag: '#text', textContent: text }) };
}
const outline = (node) => (node.tag === '#text' ? node.textContent
  : `<${node.tag}${node.className === '' ? '' : '.' + node.className}>${node.textContent}${node.children.map(outline).join('')}</${node.tag}>`);
function hydrate(graph, planKey, taskId, en = false) {
  const hydrator = runInNewContext(`${PURPOSE_CHAIN_HYDRATOR};hydratePurposeChain`, {});
  const doc = fakeDocument();
  const section = { ...doc.createElement('section'), dataset: { planKey, taskId } };
  hydrator(section, graph, doc, en);
  return section;
}

test('detail pane carries an empty purpose-chain section above 設計メモ and 終了条件; the routes ride in one escaped page graph', () => {
  const { html } = render(fixture({ A: '<b>Aの結果</b>', B: 'Bの結果', C: 'ゴール到達', D: 'Dの結果' }));
  const a = panel(html, 'A');
  assert.match(a, /<section class="purpose-chain" data-purpose-chain-for="[^"]+" data-plan-key="main" data-task-id="A"><h2>目的（ゴールまでの繋がり）<\/h2><\/section>/u);
  assert.ok(a.indexOf('目的（ゴールまでの繋がり）') < a.indexOf('設計メモ'));
  assert.ok(a.indexOf('設計メモ') < a.indexOf('終了条件'));
  assert.equal(a.includes('purpose-chain-path'), false, 'routes are no longer written per task');
  assert.equal((html.match(/<script type="application\/json" data-purpose-graph>/gu) ?? []).length, 1);
  assert.equal(html.includes('<b>Aの結果'), false);
  const graph = graphOf(html);
  assert.equal(graph.plans.main.nodes.A.purpose, '<b>Aの結果</b>');
  assert.deepEqual(graph.plans.main.forward, { A: ['B'], B: ['C'] });
});

test('hydration builds the route with textContent only, marks the goal and a missing purpose (ja and en)', () => {
  const { html } = render(fixture({ A: '<b>Aの結果</b>', C: 'ゴール到達', D: 'Dの結果' }));
  const graph = graphOf(html);
  const ja = outline(hydrate(graph, 'main', 'A'));
  assert.ok(ja.includes('<ol.purpose-chain-path><li><code>A</code> <b>Aの結果</b></li>'), 'purpose is text, never markup');
  assert.ok(ja.includes('<code>B</code> B <span>（purpose未記録）</span>'));
  assert.ok(ja.includes('<code>C</code> ゴール到達 <span>（ゴール）</span>'));
  const en = outline(hydrate(graph, 'main', 'A', true));
  assert.ok(en.includes('<span>(purpose not recorded)</span>') && en.includes('<span>(goal)</span>'));
  assert.ok(outline(hydrate(graph, 'main', 'D')).includes('Dの結果 <span>（ゴール）</span>'));
  assert.equal(hydrate(graph, 'main', 'nope').children.length, 0);
});

test('hydration lists other routes in order, caps them at 8 with the capped mark, and survives a cycle', () => {
  const fan = { nodes: { S: { title: 'S', purpose: 's' } }, forward: { S: [] } };
  for (let index = 0; index < 12; index += 1) {
    const id = `G${String(index).padStart(2, '0')}`;
    fan.nodes[id] = { title: id, purpose: id };
    fan.forward.S.push(id);
  }
  const out = outline(hydrate({ plans: { p: fan } }, 'p', 'S'));
  assert.ok(out.includes('<details.purpose-chain-more><summary>ほかの経路 <span>8</span> <span>（上限まで）</span></summary>'));
  assert.ok(out.indexOf('[S] s → [G01] G01') < out.indexOf('[S] s → [G02] G02'));
  assert.ok(outline(hydrate({ plans: { p: fan } }, 'p', 'S', true)).includes('Other routes <span>8</span> <span>(capped)</span>'));
  const cycle = { nodes: { X: { title: 'X', purpose: 'x' }, Y: { title: 'Y', purpose: 'y' } }, forward: { X: ['Y'], Y: ['X'] } };
  assert.ok(outline(hydrate({ plans: { p: cycle } }, 'p', 'X')).includes('<code>Y</code> y</li>'), 'terminates; no goal mark on a cycle');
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

test('a chart with no purposes emits no purpose graph; the omitted state stays a static warning', () => {
  assert.equal(render(fixture({})).html.includes('<script type="application/json" data-purpose-graph>'), false);
});
