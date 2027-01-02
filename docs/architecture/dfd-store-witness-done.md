# Store: rows of finished tasks kept across witness set rewrites

Contract (rows, failures, version): [dfd-witness-declare.md](dfd-witness-declare.md), "Keeping a finished task's row".
Owner: Store (Ludmila). Consumer: Plan (`todo independence witness list`).

## Function diagram

```mermaid
flowchart LR
  P["Plan: witness set writes"] --> W["writeTodoWitnessSet(UnderOperation)"]
  W --> K["keep finished rows"]
  W --> S["publish the witness set"]
  R["Plan: witness list"] --> D["readTodoWitnessDone"]
```

## Data flow

```mermaid
flowchart LR
  N["new witness set"] --> K["keep finished rows (Store lock)"]
  O[("witness/<plan>.json")] -- "rows that leave" --> K
  T[("Store: this plan's task states")] -- "done" --> K
  K -- "paths only, merged" --> F[("witness-done/<plan>.json")]
  K --> O2["publish new witness/<plan>.json"]
  F --> D["readTodoWitnessDone"]
```

## State diagram

One task's row in one plan.

```mermaid
stateDiagram-v2
  [*] --> live: set write records it
  live --> live: set write keeps or replaces it
  live --> absent: set write drops it, task unfinished
  live --> kept: set write drops it, task done
  live --> live: kept file damaged or newer, write refused
  kept --> live: set write records it again (the set wins on read)
  absent --> live: set write records it
```
