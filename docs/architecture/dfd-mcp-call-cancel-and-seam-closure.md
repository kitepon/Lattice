# Data flow: MCP call cancel and the seam callee closure (performance audit phase 2, F13 and F3)

Status: implemented by `sensor/src/mcp/session.ts` (`MCPSession.handleMessage`, `handleToolsCall`), `sensor/src/mcp/tools.ts`
(`ToolHandler.execute`), `sensor/src/mcp/query-pool.ts` (`QueryPool.run`) and `src/seam-proposal-queries.mjs`
(`collectCalleeClosure`). Owner: Code graph role (Neve). Contract kept: the MCP tool results keep their shape; the
sensor CLI query operations and the `lattice.seam_proposal.v2` artifact are unchanged.

| Owner / step | Input / read | Output / decision | Failure / recovery |
| --- | --- | --- | --- |
| Session: `tools/call` | JSON-RPC request id, tool name, args | one `AbortController` per call in the session's own `inflightCalls` map (key = request id; removed when the call ends); `execute(..., signal)` | A session never sees another session's ids, so it cannot cancel another client's call |
| Session: `notifications/cancelled` | `params.requestId` | aborts that call's controller; an unknown id is ignored | None |
| ToolHandler.execute | `signal` | passes it to `QueryPool.run` for pooled read tools; in-process calls ignore it | Unchanged |
| QueryPool.run | `signal` | on abort the job is answered at once with a success-shaped "cancelled by the client" text. A queued job is skipped by `drain` and never reaches a worker. A running job keeps its worker (it returns to idle when the worker answers; the late result is dropped) | A cancel is not a crash: `totalCrashes`/`CRASH_BUDGET` untouched and no worker restart. Known limit: running CPU work is not stopped (a replacement cold start would stall later calls) |
| Seam closure: expansion | a batch of at most 6 smallest keys of the callee queue (no node-count cap; `seen` only gains keys of the finite graph, so the loop ends when the queue is empty) | one `callees` sensor call per node (its exact-symbol resolution is the `query` read; no separate `query` or `status` call); batch results folded in key order | A node whose resolution is not exactly one path equal to the node's file is not exact; the closure is incomplete (unknown), as before |
| Seam closure: result | `graph_closure {complete, expansions[{parent, callees_outcome, exact}]}` | consumed by `seam-proposal.mjs` (reads `parent`, `callees_outcome`, `exact`); `query_outcome` is no longer produced (no reader) | `complete` is false only when a node was not exact or unreadable, never for size; the batch order depends only on the queue, so the same input gives the same result |
