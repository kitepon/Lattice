# Store module layout (Issue #350)

Owner: Store (Ludmila). `src/todo-store.mjs` was one 7,656-line file. It is now a stable public facade: it only re-exports, so every import
`from './todo-store.mjs'` (CLI, runtime, tests, other Store modules) is unchanged and no name, signature or behavior moved. The code itself was
moved verbatim, grouped by responsibility; the only edits are `export` on names another group now imports and the imports themselves.

## Function map (who owns what)

| Module | Lines | Responsibility | Imports from |
|---|---|---|---|
| `todo-store-base.mjs` | 292 | Constants (`STORE_ROOT_REF`, `MANIFEST_REF`, locks, caller allow-list), `TodoStoreError`, `fail*`, newer-schema refusal (`NEWEST_KNOWN_TODO_SCHEMA`, `rejectNewerTodoSchema`), writer capability (`createTodoStoreWriter`, `requireTodoStoreWriter`), shared filesystem helpers (`atomicWrite`, `canonicalRepoRoot`, `exactFileOrNull`, `ensureSafeStoreDirectory`, `isUninitializedTodoStore`, `protocolStage`) | none |
| `todo-store-journal.mjs` | 297 | Canonical line, artifact and snapshot reading, sealed segments, `readJournal`, plan-scoped chains, `readManifest` | base |
| `todo-store-replay.mjs` | 520 | Phase projection (`projectTodoCoordination`, `derivedPhaseStatus`, `projectPhaseStates`) and the lifecycle `replay` | base |
| `todo-store-graph.mjs` | 141 | `validateMergedGraph` and cross-plan dependency task checks | base |
| `todo-store-evidence.mjs` | 390 | Reachable objects, evidence / import-source verifiers, `findUnverifiedTodoEvidence`, narrative anchors | base |
| `todo-store-read.mjs` | 379 | `readTodoStore`, locked and view reads, stable reads, read-only reads, cross-plan binding repair | core cycle |
| `todo-store-retained.mjs` | 385 | Retained plan versions, `compactTodoVersions`, carried blocks, task-added and plan-created-by derived caches | core cycle |
| `todo-store-display.mjs` | 340 | Cheap display source, display checkpoint, `readTodoStoreForDisplay`, outgoing connections | base, journal, read |
| `todo-store-write.mjs` | 645 | `withLock`, `snapshotFor`, `rebuildTodoSnapshot`, event resolution, `appendTodoEvent`, plan-scoped chain append, `applyTodoConnectionChanges` | core cycle |
| `todo-store-import.mjs` | 743 | Plan genesis builders, imported plan bootstrap, cross-plan import transactions and recovery, `appendAuthoredTodoPlan`, `appendImportedPlan` | core cycle |
| `todo-store-init.mjs` | 635 | `appendPlanMembership`, `initializeTodoStore`, authored store initialization, chart meta | core cycle |
| `todo-store-sources.mjs` | 362 | Revision source verification, state migration helpers, revision markers | core cycle |
| `todo-store-cutover.mjs` | 556 | Source cutover stage / publish / rollback / recovery, phase V3 source inventory | core cycle |
| `todo-store-phase-revision.mjs` | 350 | `applyPhaseTodoRevision` and the phase V3 revision | core cycle |
| `todo-store-revision.mjs` | 613 | `applyTodoRevision`, `applyTodoRevisionSet`, `createSuccessorTodoPlan` | core cycle |
| `todo-store-witness.mjs` | 238 | Independence, seam proposal and witness set artifacts | core cycle |
| `todo-store-structure.mjs` | 509 | Structure source, binding, compile artifact, finalization, realization chain | core cycle |
| `todo-store-operation.mjs` | 405 | `admitTodoOperation`, `withTodoOperation`, `publishTodoOperation`, `settleTodoOperation`, `readTodoOperation` | core cycle |
| `todo-store.mjs` | facade | Re-exports the public Store API (`export { ... } from` each module above), the `todo-store-view` exports and the wait graph ports (`todo-wait-graph-store.mjs`); no logic | all of the above |

## Data flow and layering

```text
callers (CLI, runtime, tests) ──▶ todo-store.mjs (facade) ──▶ module that owns the name

base ◀── journal ◀── replay, graph, evidence          (pure read side: no lock, no write)
base ◀── journal ◀── display ──▶ read                 (display read: cheap source + checkpoint)

core cycle (lock, read, recovery, write, operation, import, init, revision):
  read ⇄ write ⇄ operation          withLock re-reads and recovers; reads that need repair take withLock
  read ──▶ import, cutover          crash recovery (cross-plan import, source cutover) runs inside a locked read
  cutover ⇄ revision, phase-revision  recovery re-applies the interrupted revision
  init ⇄ import                     plan membership uses the import transaction protocol
```

- **State owners** are unchanged: the manifest, journals, snapshots and derived caches under `.lattice/` are written only through `write`, `import`,
  `init`, `cutover`, `revision`, `phase-revision`, `witness`, `structure` and `operation` (the `.write.lock` holder), read through `journal`/`read`/`display`.
- **Module-level state** stays with its owner (verification caches in `evidence`, `acceptedKeys` in `base`, `operationHandles` in `operation`); no module
  keeps a copy.
- **Cycles.** The core cycle is real: locking, recovery and the writers call each other. They are ES module imports of function declarations,
  so loading order is irrelevant, and no module evaluates an imported value at load time. Breaking the cycle needs a behavior-level inversion
  (a recovery registry), which this split deliberately does not do; the read side (`journal`, `replay`, `graph`, `evidence`, `display`) and `base` are acyclic.
- **Failure model** is unchanged: every refusal still goes through `fail`/`TodoStoreError` in `base`.

## Verification

- The facade exports exactly the 91 names it exported before (checked by importing the old and the new module and comparing keys).
- `check:reachability`, `who-owns --check` and `--unowned src`, and the full 3-OS test run are the gate; no test changed.
