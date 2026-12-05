// Test fixture only: `todo add` is retired (Owner decision C, 2026-12-05); public additions go through `plan backchain --draft`.
// Fixtures that need "one more task, edges as given" run todo-add-fixture-run.cjs (the old light route: desiredFromPlan +
// applyPlanRevision, without the CLI). `fixtureArgv(cli, args)` makes `['todo', 'add', ...]` call sites run it with the CLI's cwd and env.
import { fileURLToPath } from 'node:url';

export const FIXTURE = fileURLToPath(new URL('./todo-add-fixture-run.cjs', import.meta.url));
export const fixtureArgv = (cli, args) => (args[0] === 'todo' && args[1] === 'add' ? [FIXTURE, ...args.slice(2)] : [cli, ...args]);
