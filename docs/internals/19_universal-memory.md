# Universal memory

Memories live in the environment's database, and T3 Code decides what each agent sees. These are the rules that span the memory services, the orchestrator, MCP and the provider adapters.

## The session index is frozen per native context

An agent receives an index of pinned memories and topics when its native context starts. The index is part of the prompt prefix that providers cache, so a single changed byte makes the provider bill and read the whole conversation again. [`MemoryDeliveryService`](../../apps/server/src/memory/MemoryDeliveryService.ts) therefore keeps the index it first built for each native provider thread and returns the same text every turn, even after the memories change.

New knowledge reaches a running context at the end of the conversation instead: as hints placed before the user's words, or through the agent's own `t3_memory` search.

Call `invalidateProviderThread` only where the native context itself was replaced, compacted or rolled back. The cached prefix is already lost there, and so are the hints the agent was given. Do not call it because a memory was saved, edited or forgotten.

Memory is never a reason for a turn to fail. Delivery errors are logged and the turn continues without memory.

## Rolling back a run undoes its memories in the same write

A memory saved by a run is a claim about work that a rollback removes. [`ProjectionStore`](../../apps/server/src/orchestration-v2/ProjectionStore.ts) runs [the statements](../../apps/server/src/memory/memorySql.ts) in the transaction that marks the run rolled back. A separate reaction to the event could be lost in a crash, which would leave the run undone and its memories active.

The rolled-back run may also have replaced older memories, and those must become active again. It can replace its own memory first, and a later run can replace the result, so the statements walk the whole chain with a recursive CTE. Restoring only the direct predecessor loses the user's original memory.

Extraction checks for a rollback inside the transaction that saves its results. A rollback therefore lands before all of them or after all of them.

## `t3_memory` costs nothing until it is used

A tool definition loaded up front takes context in every session and sits in the same cached prefix as the index. So sessions with memory off must not see the tool, and sessions with memory on must not load it before they need it.

- `t3_memory` carries `hiddenWhileMemoryOff`, which resolves the project override and the thread's own pause on each request. Hiding a tool only affects discovery, so the handler refuses the call as well.
- It stays out of `alwaysLoad` and `CODEX_DIRECT_ONLY_T3_TOOLS`. Agents load it through tool search, and the session's memory instructions tell them when.

[`AgentContextBudget.test.ts`](../../apps/server/src/provider/AgentContextBudget.test.ts) holds both. If it fails, shorten the tool or restore the flag instead of raising a limit.

## Extraction progress is persisted

Auto-capture spends the user's tokens without being asked, so its limits must survive a restart. Each background model call [is recorded](../../apps/server/src/persistence/Migrations/186_MemoryExtractions.ts) before it starts and counts toward the environment's daily cap even when it fails.

A completed call also records how far into the thread it read, in the transaction that saves its memories. Without that watermark, a restart would read old runs again and bring back memories the user had forgotten. A watermark set by a run that was rolled back does not count, because its memories were undone.

The idle timers are not persisted. After a restart, unread runs wait until the thread runs again.

## Memories stay with the user's own threads

Threads shared with a guest and delegated children get no index, no hints and no extraction. A guest could read the memories through the agent, and a child already has its own brief. Both services ask `isThreadEligibleForMemory`. The `t3_memory` gate does not, so an agent in such a thread can still search and save unless the thread is paused.

Share status, settings and the pause can all change while a session or model call is open. Check them again when you save, not only when you deliver.
