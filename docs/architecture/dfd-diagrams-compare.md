# Data flow: compare diagrams with code (`lattice diagrams compare`, 2027-01-01)

Status: **audited 2027-01-01 (conditional pass; the findings D1, D3 and D5 are folded in here); built in 0.142.0**. Caller's design: BellTeam
`docs/architecture/modules/diagrams/README.md` at `727eb0c8` (d1, d1b, d1c, Arkranger Red). Audit: a1, both designs together.
Roles: [function map](function-map.md). Index contract: [code graph](dfd-code-graph-resolve.md). References of a task: [task diagrams](dfd-task-diagrams.md).

Lattice reads a model of the drawn connections and one checkout, and says where they differ. It reports; it never refuses a
change. The caller (`diagrams check`, in the required pull request check) subtracts the findings of the merge base and
refuses what a change adds. Lattice does not parse LikeC4 and does not need it. The command needs no chart, server or seat.

## Decisions

| Question | Decision |
|---|---|
| What is compared | Drawn `calls` against **uses written in the source** (an import, a project reference, a type name), both directions; every anchor against the index; every file that opens a process or network connection against the drawn `wire` connections; every machine file against the code that names it |
| From which index | The sensor index of the checkout, built or brought forward by the command itself. **Not from its resolved edges** for JavaScript and Python: they name the file that defines a symbol, not the file that is imported ([measured](#measured)) |
| Connections outside the call graph | Drawn with a function at each end (`injected`, `wire`), or with the file where the code stands outside any function; Lattice checks that both exist and belong to the right module, and that no file with a connection library is left without one. An external module and a store have no code here, so only the `caller` is checked |
| What may produce a finding | Only a fact that is certain in that direction. The rest is counted under `unjudged` and never becomes a finding |
| Where a change is refused | In the caller's pull request check only. `compare` exits 0 with or without findings; non-zero means it could not compare |
| `todo diagrams set` | also takes `<path>.c4#<view id>`, `<path>.c4#stateless`, `<path>.machine.json#<machine id>` and `<path>/module.c4#module` ([rules](#references-to-the-new-diagrams)). No new event, no new Store schema |
| `todo start` | shows the diagrams of the modules the task touches, from a snapshot file the host names, and records `module.c4#module` by itself where that is no guess ([start](#todo-start)) |
| A mismatch that is new on main | **Not a Lattice notice.** The snapshot carries what is new, the host delivers it ([why](#new-on-main)) |

## Function diagram

```mermaid
flowchart LR
  Check["diagrams check (caller, Red)"]
  Seat["seat: todo diagrams set, todo start"]
  subgraph CG["Code graph (Neve)"]
    Cmp["diagrams compare: units, uses, findings"]
    Proj["C# project files: references, linked files"]
    Obs["Observe: init or sync"]
    Facts["sensor file-facts: imports, type uses, names, errors"]
    Res["Resolve: path#symbol"]
  end
  subgraph Plan["Plan and lifecycle (Alice)"]
    Ref["diagram verifier: Markdown, .c4, .machine.json"]
    Show["todo start: views, neighbours, open findings; records a moved module"]
  end
  Index["sensor index of the checkout"]
  Tree["checkout: tracked files"]
  Bare["diagram stores (bare Git)"]
  Snap["diagrams.snapshot.v1, written by the host"]
  Chain["plan-scoped chain: diagrams_recorded (Store)"]
  Check -->|"diagrams.model.v1, checkout"| Cmp
  Cmp --> Obs --> Index
  Cmp --> Facts --> Index
  Cmp --> Res --> Index
  Cmp --> Proj --> Tree
  Cmp -->|"text search for machine files"| Tree
  Cmp -->|"findings, unjudged"| Check
  Seat --> Ref --> Bare
  Ref -->|"set"| Chain
  Seat --> Show
  Snap -->|"read once, never waited for"| Show
  Show -->|"module.c4#module"| Ref
```

## Data flow

```mermaid
sequenceDiagram
  participant C as diagrams check
  participant L as diagrams compare
  participant S as sensor
  participant T as checkout
  C->>L: base model, temporary checkout at the merge base
  L->>S: init (no index yet)
  L->>S: file-facts and resolve
  L->>T: project files, machine file names
  L-->>C: findings of the base
  C->>T: move the same checkout to the head
  C->>L: head model, same checkout
  L->>S: sync (only changed files)
  L->>S: file-facts and resolve
  L-->>C: findings of the head
  C->>C: added = head minus base, by key, after renames
```

```mermaid
sequenceDiagram
  participant S as seat
  participant P as todo start
  participant F as snapshot file
  participant D as diagram store
  participant J as Store
  S->>P: start the task
  P->>J: start event, as today
  P->>F: read once
  alt no path given
    P-->>S: answer as today
  else missing, unreadable or unknown schema
    P-->>S: started, diagram_context unavailable with the reason
  else read
    P->>P: modules the task touches
    opt all of them moved, task has no set yet
      P->>D: module.c4 at the snapshot commit exists
      P->>J: diagrams_recorded
    end
    P-->>S: started, views, flows, neighbours, open findings
  end
```

## State

`compare` is stateless: every answer depends only on the model, the checkout and the Lattice version. The index is a cache owned by the sensor; a missing one is built, an old one is brought forward.

The set of a task (states of [task diagrams](dfd-task-diagrams.md#state-transition-table)) gets these rows:

| State | Event | Guard | Next | Result |
|---|---|---|---|---|
| none | `todo start` with a snapshot | the touched modules are known ([rule](#todo-start)) and all moved | recorded | one `diagrams_recorded`, all three kinds naming `module.c4#module` of the first module |
| none | the same | a module has not moved, or the modules are only a guess | none | shown, not recorded; the host's gate asks as today |
| none | the same | the diagram store lacks the snapshot commit | none | started; the host fetches before it puts a snapshot in place, so this is rare. `failures` names `commit_not_found`; the next fetch and `todo start` or `set` record it |
| recorded, waiting | the same | | same | nothing is overwritten |
| none, branched task | `todo start` as in the first row, or `set` with `#module` | | recorded | the branched rule keeps two drawings of one goal from diverging; `module.c4` is one shared model, so nothing can diverge |
| none | crash between start and record | | started, none | the same `todo start` again records it |
| recorded | the snapshot is removed, or the module falls back to Converted (a diagram was removed; an open finding does not do that) | | recorded | the record names a commit and stays true |

## Contract

`lattice diagrams compare --model <file> --path <checkout> --json` (Code graph; `CWD_FREE_COMMANDS` already covers `diagrams`).

**Input** `diagrams.model.v1`, as d1 defines it, with these points settled here:

| Field | Rule |
|---|---|
| `modules[].source` | file or directory entries; the longest match owns a file. It carries `source` and `parentSource` of `module.json`. A tie between two modules is `unjudged` (`owner_ambiguous`) |
| `ports[].entry` | `path#symbol`, **or a whole file `path`, or a directory `path/`**. Without this, the shared C# library would need 72 entries for its Linux use alone |
| `connections[].caller`, `callee` | `path#symbol`, **or a file `path`** for code at the top level of a file (a child process entry, a script), which has no function to name. A directory is `anchor_not_found`. `callee` stays empty for a `wire` to an external module and for `reads` and `writes`; on any other `injected` or `wire` an empty end is `anchor_not_found` with an empty anchor |
| ids | every `id` of a part, port and store is the full one, as `from`, `to` and the keys use it: `b.p_run`, not `p_run`. One that does not begin with the id of its module is `DIAGRAM_MODEL_INVALID` |
| `modules[].stores` | `[{ "id": "<module>.<store>" }]`; the `to` of `reads` and `writes` |
| `modules[].title`, `description` | for `who-owns`; not read here |
| `kind` | `calls`, `injected`, `wire`, `reads`, `writes`, `unclassified`. `unclassified` draws nothing: the pair stays `connection_not_drawn`, so replacing it never adds a finding |
| `tests` | globs left out on both sides |
| a field not listed here | ignored |
| other `schema`, unknown kind, id used twice, unknown `from` or `to` | `DIAGRAM_MODEL_INVALID` with the JSON pointer |

**Output** `lattice.diagrams_compare_result.v1`:

```json
{
  "schema": "lattice.diagrams_compare_result.v1",
  "lattice_version": "", "index": "built | synced",
  "findings": [{ "code": "", "key": [""], "module": "", "connection": "", "path": "", "symbol": "", "line": 0, "detail": "", "write": "" }],
  "unjudged": [{ "reason": "", "module": "", "count": 0, "examples": [""] }]
}
```

`detail` says what differs. `connection` is `<from> -> <to>`; for an undrawn use that no port covers, `<source unit> -> <target unit>`.
Text is for a person who edits a diagram: words and ids, no JSON. `write` says what to add or remove and in whose file: a missing port belongs to the owner of the
target, a missing connection to the owner of the source. When no port of the target covers the used file, `write` names the
target module and says that its owner adds the `entry`, so nobody edits the file of another module. `key` identifies a finding of one `code` across two commits; it holds neither the code nor a line
number. It is a list, so the caller can translate the file in it after a rename.

| Failure | Exit | Ends by |
|---|---|---|
| `DIAGRAM_MODEL_INVALID` | 2 | correct the model |
| `DIAGRAM_COMPARE_INDEX_FAILED` (sensor could not build or read) | 2 | run again; the sensor's message is passed on |

## Uses

A **unit** is a part when its module has parts, else the module. A **use** `a -> b` says file `a` names file `b`.
A use needs a drawing when its files belong to different modules, or to different parts of one module.

| Language | Certain use | Is absence certain too |
|---|---|---|
| JavaScript, TypeScript | an `import`, `export ... from`, `require` or `import()` with a relative text that names an existing file, code or not | yes, unless a file of the source unit has an import that may lead into the repository by another name: an absolute path or a relative path that names no file, or text that starts with `#`, matches a `paths` pattern of a tracked `tsconfig*.json` or `jsconfig*.json` (`tsconfig.base.json` too), names a tracked file from the `baseUrl` of one, or names a tracked `package.json` (`aliased_import`). A computed `import()` (5 in BellTeam) is `unjudged`; it is drawn as `injected`, with both functions |
| Python | `import` or `from` that names a file relative to its package (`dots > 0`), or for a non-relative import (`dots === 0`): skipping any contiguous enclosing regular-package directories (climbing upward from the importing file's directory while each directory contains a tracked `__init__.py`, stopping when `dir === '.'`) and searching starting at the first parent directory outside that package, nearest first up to the repository root (if every ancestor up to `.` has `__init__.py`, no in-repo root matches an absolute import). Files not inside a regular package (standalone scripts, PEP 420 namespace packages without `__init__.py`) still start beside the importing file and climb up to the repository root (`src/` layouts keep resolving) | yes, except when a file has a non-relative import and every enclosing directory through `.` contains `__init__.py` (`absence_uncertain`). `importlib` and a changed `sys.path` are `unjudged` |
| C#, between projects | `ProjectReference` and linked `Compile Include` (with `Exclude`) of a project that is not a test project. The used file is the referenced project file or the linked file. When the project file itself is in no part, a `calls` from any part of its module draws the use | for the module yes. For a `calls` that starts at a part, no: the project says that the module uses it, not which part, so it is `absence_uncertain` when a project with files of that part references or links the target |
| C#, between parts | an index edge to a **top-level type** that is the only one of its name among the files compiled into that project (own files, linked files, references), and no method, property or field there has that name | only when there is no edge of any kind **and** no name declared in `b` is written in `a`. A C# file that no project compiles proves nothing (`no_project`) |
| Swift, between parts | as C#, within the files of the app; a name used as a type parameter anywhere in the app does not count | as C#. [Measured](#measured) against the compiler's index on a Mac: no wrong pair, so it is judged |
| other languages; absolute paths; paths that name no file | `unjudged` | no |

The `unjudged` reasons are `no_owner`, `owner_ambiguous`, `parse_error`, `computed_import`, `absolute_path`, `path_not_found`,
`aliased_import`, `no_project`, `python_dynamic_import`, `project_not_evaluated`, `absence_uncertain`, `port_without_entry` and `unsupported_language`.
Script files the index leaves out (vendored or built directories) are still read for their imports.

A project file with a condition or `Compile Remove` that the reader does not evaluate makes its C# uses `unjudged`, not guessed.

## Findings

| Code | When | `key` |
|---|---|---|
| `connection_not_drawn` | a use `a -> b` needs a drawing and no `calls` starts at the unit or module of `a` and ends at a port whose `entry` covers `b` (another module) or at the part of `b` (same module) | source unit, target unit, target file |
| `connection_not_in_code` | a `calls` is drawn and no use matches it, where absence is certain | `from`, `to` |
| `anchor_not_found` | an `entry`, `caller` or `callee` names a symbol or path that does not exist, with the nearest names; or a file that `tests` leaves out, and then the text says so | port or connection, anchor |
| `anchor_wrong_owner` | it exists in a file of another module | port or connection, anchor |
| `boundary_not_drawn` | a file opens a process or network connection (next table) and no `wire` has a `caller` in it | file |
| `machine_not_loaded` | no program file loads the `.machine.json` file ([Loading a machine](#loading-a-machine)) | machine |

### Loading a machine

Only program files count, without tests (`tests` of the model) and without lines that are only a comment. A `module.json`, a project file or a packing list is not a program that runs the machine.

| Language | Loads the machine |
|---|---|
| JavaScript, TypeScript | any file with a quoted relative path ending in `.machine.json` that resolves from that file to this machine |
| Python, shell, PowerShell | a file of the machine's own module that names the file name; the full repository path alone does not count |
| C#, Swift | a file of the machine's own module with the string `"<name>.machine.json"` or `Load("<name>")`; a bare `"<name>"` does not count |
| C, C++, Objective-C, Java, Kotlin, Go, Rust, Ruby, PHP, Dart, Scala, Lua | a file of the machine's own module with `"<name>.machine.json"` (single quotes and backticks allowed, `/` or `\` before the name); comment-only lines skipped per language (`#` for Ruby, `--` for Lua, `//`/`/* */` for C-family/Java/Kotlin/Go/Rust/Dart/Scala, both for PHP) |

Absence is not certain, so there is no finding but an `unjudged` entry, when the machine has no owner (`no_owner`, `owner_ambiguous`), when a path put together at run time may reach it (`computed_import`: in JavaScript a template, a `+` or a `join`, `resolve` or `URL` argument; in Python, shell and PowerShell a variable or `+` in front of the name, but not in a `glob` or `rglob` pattern, which lists files to pack; both only in the machine's module, except a template with a written relative directory), or when a JavaScript alias names it (`aliased_import`). C#, Swift and the other quoted-name languages do not follow strings put together at run time: `Load("<name>")` stays scoped to C# and Swift.

- A `calls` to a port with an empty `entry` (a module that has not moved, or an external one) gives no `connection_not_in_code`: it is `unjudged` (`port_without_entry`). It also draws no use, so the `connection_not_drawn` of that pair stays until the target's owner writes the `entry`.
- The source file is not in the key of `connection_not_drawn`: a second file that uses an already undrawn target is the same mismatch.
- A file the index could not parse (`files.errors`) makes the `connection_not_in_code` findings of its unit `unjudged`.
- A file no module owns is `unjudged` (`no_owner`); `who-owns --unowned` already reports it.
- `calls` is proven per file, not per symbol: the file of the port is used, and `anchor_not_found` proves the symbol exists.

| Language | Opens a connection when it imports the library, or calls or constructs the global (JavaScript) or names the type |
|---|---|
| JavaScript | `child_process`, `cluster`, `worker_threads`, `net`, `http`, `https`, `http2`, `tls`, `dgram` (with or without `node:`), `ws`, `undici`, `ssh2`, `@modelcontextprotocol/*`; `fetch`, `WebSocket`, `EventSource`, `Worker` |
| Python | `subprocess`, `socket`, `multiprocessing`, `http.client`, `http.server`, `urllib.request`, `requests`, `aiohttp`, `websockets` |
| C# | `Process`, `HttpClient`, `ClientWebSocket`, `Socket`, `TcpClient`, `TcpListener`, `UdpClient`, `NamedPipe*Stream`, `HttpListener`, `WebView2` |
| Swift | `URLSession`, `Process`, `NWConnection`, `NWListener`, `WKWebView` |

An import of types only (`import type`, `export type`) opens nothing. Neither do these JavaScript imports, because nothing in them can open a connection:

| Import | Opens nothing when |
|---|---|
| `net` (`isIP`, `isIPv4`, `isIPv6`) and `tls` (`rootCertificates`, `getCACertificates`), with or without `node:` | the file has no parse error (`!tree.rootNode.hasError`) and every referenced export is in that library's inert set (non-empty) via any of: (1) named ESM `import { ... }` or `export { ... } from` whose every non-comment child is an `import_specifier` or `export_specifier` with an identifier `name` (exported name in the library counts; `type` specifiers excluded); (2) destructured CommonJS 1-argument `require(...)` (never `import()`, never unwrapping `await`; `const|let|var { ... } = require(...)`, including `export const { ... } = ...`) with at least one non-comment child where every non-comment child is strictly `shorthand_property_identifier_pattern`, `object_assignment_pattern` with a `shorthand_property_identifier_pattern` `left`, or `pair_pattern` whose `key` is `property_identifier`; (3) direct non-computed member access on 1-argument `require(...)` (never `import()`, never unwrapping `await`; e.g. `require('node:net').isIP`); or (4) a whole-module local binding (`import m from`, `import * as m from`, non-exported `const|let|var m = require(...)` with 1 argument and no `await`, or combined `import m, { ... } from` where `m` passes `(4)` with at least one member access and `named_imports` passes `(1)`, allowing `import m, { type Socket } from 'node:net'; m.isIP(x)` while rejecting unused `m`) **only when** `m` has exactly one declaration in the file (no shadowing or redeclaration), is not inside an `export_statement`, is used at least once, and every other `identifier`, `shorthand_property_identifier`, or `shorthand_property_identifier_pattern` with text `m` in the file is solely the `object` of a non-computed `member_expression` (`m.<prop>` or `m?.<prop>` where `property` is a `property_identifier`) |
| `@modelcontextprotocol/sdk/types`, `@modelcontextprotocol/sdk/validation` and paths below `validation/` (with or without `.js`) | always |

Every other import of a listed library still counts (fail-closed): side-effect imports, unused whole-module imports (`import * as net from 'net';`, `const net = require('net');`, or an unused default binding `m` in `import m, { isIP } from 'net'`), inline exported whole-module CommonJS bindings (`export const|let|var m = require(...)`), empty `{}` imports or destructurings, rest patterns (`...rest`), string-keyed, number-keyed, or computed destructurings/imports (`const { 'connect': isIP } = require('node:net')`, `import { 'connect' as isIP } from 'node:net'`, `m[k]`), reassignment or destructuring reassignment/shadowing (`m = ...`, `({ m } = ...)`, `function f({ m })`), aliasing, passing, exporting, or destructuring `m` (`f(m)`, `const x = m`, `{ m }`, `export { m }`, `const { isIP } = m`), `export *`, dynamic `import()` (including `await import(...)`), parse errors across any form `(1)`–`(4)`, and any non-inert property name. Module boundary: `sensor/src/graph/file-facts.ts` stays rule-free (it only extracts `names?: string[]` on `ImportFact` with no boundary library list); `src/diagram-compare.mjs` applies `INERT_NAMES`. Each import is judged alone, so a file that also imports `connect` or `sdk/client/*` keeps its finding.

A value the file imports, or a function, class, variable, constant or enum it declares, is not the global of that name.
A method, property, field or type of that name, or a type-only import, hides nothing: `fetch(...)` inside a class with a method `fetch` is the global. `globalThis.` and `window.` always name the global.
JavaScript globals are read from the calls and `new` in the syntax tree, because a reference drops the object in front of the name.
C# and Swift names are read from unresolved references **and** from `refName` of resolved edges, because a project symbol of the same name can
take the edge. The list belongs to Lattice; an addition is a Lattice release.

## References to the new diagrams

The verifier of [task diagrams](dfd-task-diagrams.md) (V1 to V7) keeps its rules. The file type decides how V4 to V6 read the file:

| Kind | Reference | V4 file | V5 the id is found | V6 it holds a diagram |
|---|---|---|---|---|
| function | `<path>.c4#<view id>` | `.c4`, 1 MiB | exactly one `view <id>` | its block has an `include` |
| data_flow | `<path>.c4#<view id>` | the same | exactly one `dynamic view <id>` | its block has a step (`->` or `<-`) |
| state | `<path>.machine.json#<machine id>` | `.machine.json`, 1 MiB | the file is JSON and its `id` is that id | `states` is not empty |
| state, none exists | `<path>.c4#stateless` | `.c4`, 1 MiB | exactly one `stateless` in a `metadata` block | its text is not empty |
| all three at once | `<path>/module.c4#module`, given for each kind | `.c4` in the commit of the snapshot | the snapshot lists that file as a module | the snapshot says `moved` for it |
| any | `<path>.md#<heading>` | as today | as today | as today |

- `.c4` is read by a small scanner that skips comments and strings and matches braces. It is no LikeC4 parser: `diagrams check` validates the model.
- Codes stay the same: `file_not_found`, `heading_not_found`, `heading_ambiguous`, `no_diagram_in_section`. V7 compares file and id, and lets `#module` stand for all three. `#module` adds `snapshot_unavailable`, `module_not_moved` and `snapshot_commit_differs`: `moved` is known for the snapshot commit only, so a reference that names another commit is refused and the answer names the forms for a branch, `#<view id>` and `#<machine id>`. Without a commit, `#module` takes the snapshot's.
- The record keeps its shape; `heading` holds the id. Lattice 0.141.0 can therefore read a chart that holds such a record.

## `todo start`

The host names the file in `LATTICE_DIAGRAM_SNAPSHOT`, in its own environment like `LATTICE_DIAGRAM_STORES`. Without it the answer
is byte for byte today's. With it the answer gains `diagram_context`; the file is read once, after the start is recorded, and no
problem with it changes the start.

| Field | Content |
|---|---|
| `status` | `available`, or `unavailable` with `reason` (`missing`, `unreadable`, `too_large`, `schema_unknown`, `other_repository`) and the text "`diagrams show` prints them from your clone" |
| `commit` | the main commit of the snapshot, so an old one is visible |
| `modules[]` | at most three in full: function view as Mermaid; flows that pass through a declared function, or through a file named without a function when the task declares that file or a function in it; machine names; one line per neighbour (direction, port, owner); open findings of the module and its connections with the line to write. The rest by name |
| `recorded`, `failures` | what the start recorded by itself, or why not |

- **Touched modules**, first rule that gives any: owners of the declared `owns` and `reads` functions; modules whose `.c4` file the recorded diagrams name; modules owned by the task's lane.
- **Recorded by itself** when every touched module has moved and they come from the declaration or from a lane that owns exactly one module. Several modules of a lane are a guess: shown, not recorded. The module with most `owns` functions is named first.
- **The file** is a regular file of at most 16 MiB, not a link; Lattice runs nothing to make it. The host makes it in the background, checks it and swaps it in whole.
- **Size**: Mermaid text up to 32 KiB in one answer; a view beyond that is named with its `diagrams show` command.
- The record needs `repository` (`owner/repo`) and `modules[].file` (path of its `module.c4`) from the snapshot: Lattice knows no BellTeam directory. Its `findings[]` have the shape of the compare findings plus `modules` (both ends). Lattice does not read `new_findings`.

## New on main

d1b asked for one message to the owners at both ends when a snapshot has a finding on a moved module that the previous one had
not, through Lattice's notices. That does not fit: a Lattice notice says that a **task became startable**, is derived from the
journal of a chart, and is returned by the command that caused it ([notices](dfd-done-notice.md)). A finding belongs to no
chart and no task, no Lattice command runs when main moves, and Lattice keeps no previous snapshot and sends nothing.

| Step | Owner | What |
|---|---|---|
| Compare with the previous file | `diagrams snapshot` (Red) | it replaces that file, so it has both: `previous_commit` and `new_findings[]` (positions in `findings`, moved modules only) go into the new file |
| Deliver | BellTeam's lattice module (Flora) | it runs the command and already sends messages to Bots. It keeps the last delivered commit, so a restart neither loses nor repeats a message |
| Show until it is gone | `todo start` | as above |


## Measured

2027-01-01, Lattice 0.141.0, BellTeam `28115896` (JavaScript, C#, Swift, Python) and `95d32045` (time). Tests left out unless named.

| Question | Result |
|---|---|
| JavaScript, resolved edges (`resolved_by = 'import'`) against the import statements (es-module-lexer) | module pairs 82 of 82 right. **File pairs: 14 of 1,416 wrong and 59 missing.** A re-export makes the edge skip the file that is really imported, and the port of a module is a file |
| JavaScript, relative text of the index's import nodes | 1,428 file pairs, **0 wrong**, 33 missing, all `export ... from`. The sensor does not record that form as an import; the build adds it |
| JavaScript, files reached across modules | 259 files, so ports need file and directory entries |
| JavaScript, files that open a connection | 112. Browser code kept inside a string (`src/workspace/panel-client.mjs`) is not seen |
| C#, edges by kind against the compiler (Roslyn, 2,353 file pairs) | wrong: exact-match 1,073 of 2,067; instance-method 218 of 530; qualified-name 83 of 734; framework 223 of 652. No kind is usable alone |
| C#, the rule above | 897 file pairs, **0 wrong**; it sees 38 % of the real pairs. Without "no member has that name", 8 of 1,191 were wrong |
| C#, "no edge and no name" as proof of absence | wrong for 5 of 2,353 file pairs. Between parts of several files it is rarer; an `injected` drawing is the way out |
| Swift, edges to a type with one definition | all 2,921 stand on a line that writes the name. Seven type names are also type parameters, so those are left out |
| Swift, the rule above against the compiler's index (BellTeam `aa1dd6e16`, iOS and Mac Catalyst builds, Xcode 27.3) | 511 file pairs, **0 wrong**. Both builds are needed: code under `targetEnvironment` is indexed by one of them only |
| Build of 2027-01-01 (same commit) | JavaScript 1,470 file pairs, 0 wrong, 0 missing against es-module-lexer; C# 548 type-use pairs, 0 wrong against Roslyn over all seven project compilations; base then head in one checkout equals a fresh one |
| Python, imports by name | 41 file pairs found by the rule |
| Time, 4 cores | index of the base 23.5 s; brought forward to the head (44 files) 6.0 s. The result equals a fresh index of the head in files, symbols, edges and references |

The C# compiler run had no Avalonia or Windows packages: 28 % of the names (framework names and what depends on them) stayed unresolved. A
missing pair in the truth counts against the rule, so "0 wrong" holds.

## What stays open to a reader

| Gap | Why |
|---|---|
| An undrawn connection between two parts of an app can be missed | the C# rule sees 38 % of the file pairs; Swift the same or less. Between modules only computed and absolute imports are missed, and those are counted as `unjudged` |
| An undrawn `injected` connection | no source text names both ends |
| A second connection from a file already named by a `wire` | the check is per file |
| Whether an anchor is the right function, or a file is named although a function does it | only its existence and owner are checked |

## Points for the caller (d1)

All are in d1c.

1. `entry` also takes a file or a directory (`path/`), and `source` in the model includes `parentSource`.
2. A computed `import()` is drawn as `injected`.
3. The snapshot gains `repository`, `modules[].file`, `previous_commit` and `new_findings[]`; delivery moves from Lattice to Flora.
4. A changed `.csproj` counts as code when the check decides whether to run.
5. Pin `@quolu/lattice` in `diagrams/package.json`: base and head then run the same rules, and a Lattice upgrade never makes somebody's change red.
6. Use one checkout: compare the base, move it to the head, compare again. The second call reuses the index; no option is needed.
7. When the base has no model (the pull request that introduces it), nothing counts as added.
8. `sensor touched` reads commits; the caller writes the working tree as a commit first. Call it with `--path` on the compare checkout while that commit is its clean HEAD: it then reuses the index. For any other commit it builds a full index of its own.

## Build

| Part | Owner | Files |
|---|---|---|
| `export ... from` recorded as an import; command `file-facts` (imports, type uses, names, parse errors per file; JSON on stdin) | Code graph (Neve) | `sensor/` |
| `compare`: model check, units, uses, project files, findings | Code graph (Neve) | new `src/diagram-compare.mjs`, `src/csharp-projects.mjs` |
| `.c4`, `.machine.json` and `#module` in the verifier; snapshot reader; `diagram_context` and the record at start; command surface and help; the new rows in `dfd-task-diagrams.md` | Plan (Alice) | `src/diagram-check.mjs`, new `src/diagram-snapshot.mjs`, `src/todo-diagrams.mjs`, `src/todo-cli-diagrams.mjs`, `src/todo-cli-start.mjs`, `bin/lattice.mjs`, `src/cli-help.mjs`, `scripts/verify-cli-surface.mjs` |
| Integration, release | Snow White | - |

Acceptance:

- A fixture with one example of each finding code, each `unjudged` reason and each reference kind; every finding goes away with the text in `write`.
- On BellTeam: JavaScript uses equal the import statements, 0 wrong and 0 missing; the C# rule 0 wrong against the compiler.
- Swift is compared with the compiler's own index on a Mac. With a wrong pair it stays `unjudged` and the reason is written here.
- Base then head in one checkout gives the same findings as a fresh checkout of the head.
- Lattice 0.141.0 opens a chart that holds a `.c4` or `#module` record.
- `todo start` without the variable gives today's bytes; with a missing, broken, old or foreign snapshot it still starts.
