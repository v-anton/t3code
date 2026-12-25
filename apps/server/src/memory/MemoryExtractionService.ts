import type { RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  type OrchestrationV2RunStatus,
  withMessageSenderNote,
} from "@t3tools/contracts/orchestrationV2";
import type { MemoryExtractionMessage } from "@t3tools/provider-core/server/textGeneration";
import { timeoutResponse } from "@t3tools/provider-core/server/textGenerationOperations";
import { assistantCitationsToPlainText } from "@t3tools/shared/assistantCitations";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { isSlashCommandMessage } from "../orchestration-v2/ContextHandoffDelivery.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import { isThreadEligibleForMemory } from "./MemoryDeliveryService.ts";
import { applyExtractedOps } from "./memoryExtraction.ts";
import { exportMemoryMarkdown, resolveMemoryProject } from "./memoryScope.ts";
import * as MemoryService from "./MemoryService.ts";

/**
 * Learns memories from finished runs with one background model call per idle thread. Off unless the
 * user turned on universal memory. Timers live in memory, so after a restart a thread's unread runs
 * wait for its next one.
 */
export class MemoryExtractionService extends Context.Service<
  MemoryExtractionService,
  {
    /** Reads the thread's finished runs that were not read yet. Failures are logged, not retried. */
    readonly extractThreadNow: (threadId: ThreadId) => Effect.Effect<void>;
    /** Watches `events` and extracts each thread once it has been idle for `idleDelay`. */
    readonly start: <E>(
      events: Stream.Stream<OrchestrationV2DomainEvent, E>,
      options?: { readonly idleDelay?: Duration.Input },
    ) => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/memory/MemoryExtractionService") {}

const DEFAULT_IDLE_DELAY: Duration.Input = "45 seconds";
// Calls run one at a time, so one that never answers must not hold up the rest.
const CALL_TIMEOUT = "5 minutes";
const MAX_EXISTING_MEMORIES = 30;
// Bounds the history a long thread loads the first time memory is on.
const MAX_RUNS = 20;
const MIN_SIGNAL_CHARS = 80;

const BUSY_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "preparing",
  "starting",
  "running",
  "waiting",
]);

/** Characters that could teach something: no slash commands and no "ok" or "continue". */
const signalOf = (messages: ReadonlyArray<MemoryExtractionMessage>) =>
  messages.reduce((total, message) => {
    const text = message.text.trim();
    return isSlashCommandMessage(message) || !/\s/u.test(text) ? total : total + text.length;
  }, 0);

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const serverSettings = yield* ServerSettings.ServerSettingsService;
  const memories = yield* MemoryService.MemoryService;
  const textGeneration = yield* TextGeneration.TextGeneration;
  const fileSystem = yield* FileSystem.FileSystem;
  const sql = yield* SqlClient.SqlClient;
  const context = yield* Effect.context<
    | Effect.Services<ReturnType<typeof resolveMemoryProject>>
    | Effect.Services<ReturnType<typeof exportMemoryMarkdown>>
  >();
  // One at a time: a thread never reads the same runs twice, and a busy day starts one agent CLI.
  const oneAtATime = yield* Semaphore.make(1);

  /** The thread and its settings, or undefined when nothing may be learned from it now. */
  const eligibleThread = Effect.fn("MemoryExtractionService.eligibleThread")(function* (
    threadId: ThreadId,
  ) {
    const thread = yield* projections.findThread(threadId);
    if (
      thread === null ||
      thread.deletedAt !== null ||
      thread.linkOrigin != null ||
      !isThreadEligibleForMemory(thread)
    ) {
      return undefined;
    }
    const { settings } = resolveProjectSettings(
      yield* serverSettings.getSettings,
      thread.projectId,
    );
    const { enabled, autoExtractEnabled, dailyExtractCap } = settings.memory;
    if (!enabled || !autoExtractEnabled || dailyExtractCap === 0) return undefined;
    return (yield* memories.isThreadOptedOut(threadId)) ? undefined : { thread, settings };
  });

  /** The finished runs no completed extraction covers, or undefined when they say too little. */
  const unreadRuns = Effect.fn("MemoryExtractionService.unreadRuns")(function* (
    threadId: ThreadId,
  ) {
    // An extraction through a run that was rolled back lost its memories, so it does not count.
    const [read] = yield* sql<{ readonly ordinal: number }>`
      SELECT through_run_ordinal AS ordinal FROM memory_extractions
      WHERE thread_id = ${threadId} AND completed_at IS NOT NULL
        AND NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE run_id = memory_extractions.through_run_id AND status = 'rolled_back'
        )
      ORDER BY through_run_ordinal DESC LIMIT 1
    `;
    const after = read?.ordinal ?? 0;
    const { runs } = yield* projections.getThreadRecords(threadId, ["runs"], {
      latestRunLimit: MAX_RUNS,
    });
    const unread = runs.filter((run) => run.status === "completed" && run.ordinal > after);
    const last = unread.at(-1);
    if (last === undefined) return undefined;
    const runIds = unread.map((run) => run.id);
    const records = yield* projections.getThreadRecords(threadId, ["messages"], {
      messageRunIds: runIds,
      messageRoles: ["user", "assistant"],
    });
    const spoken = records.messages.flatMap((message) =>
      message.role === "system" || message.streaming ? [] : [{ ...message, role: message.role }],
    );
    if (signalOf(spoken) < MIN_SIGNAL_CHARS) return undefined;
    const messages = spoken.map((message) => ({
      role: message.role,
      text: assistantCitationsToPlainText(withMessageSenderNote(message, message.text)),
    }));
    return { runIds, last, messages };
  });

  /** Counts a call toward today's cap before it is made, or answers undefined at the cap. */
  const claimCall = Effect.fn("MemoryExtractionService.claimCall")(function* (
    threadId: ThreadId,
    through: { readonly id: RunId; readonly ordinal: number },
    dailyCap: number,
  ) {
    const day = DateTime.formatIsoDateUtc(yield* DateTime.now);
    const [claimed] = yield* sql<{ readonly id: number }>`
      INSERT INTO memory_extractions (day, thread_id, through_run_id, through_run_ordinal)
      SELECT ${day}, ${threadId}, ${through.id}, ${through.ordinal}
      WHERE (SELECT COUNT(*) FROM memory_extractions WHERE day = ${day}) < ${dailyCap}
      RETURNING id
    `;
    return claimed?.id;
  });

  const extract = Effect.fn("MemoryExtractionService.extract")(function* (threadId: ThreadId) {
    const eligible = yield* eligibleThread(threadId);
    if (eligible === undefined) return;
    const { thread, settings } = eligible;
    const unread = yield* unreadRuns(threadId);
    if (unread === undefined) return;
    const { runIds, last, messages } = unread;
    const project = Option.getOrUndefined(yield* projects.get(thread.projectId));
    const memoryProject = yield* resolveMemoryProject(thread.projectId);
    if (project === undefined || memoryProject === undefined) return;
    const { scopeKey } = memoryProject;
    const existing = yield* memories.list({
      scopeKey,
      status: "active",
      limit: MAX_EXISTING_MEMORIES,
    });
    // Storage cleanup removes worktrees but keeps the path; CLIs cannot spawn in a missing cwd.
    const { worktreePath } = thread;
    const cwd =
      worktreePath !== null &&
      (yield* fileSystem.exists(worktreePath).pipe(Effect.orElseSucceed(() => false)))
        ? worktreePath
        : project.workspaceRoot;
    const callId = yield* claimCall(threadId, last, settings.memory.dailyExtractCap);
    if (callId === undefined) {
      yield* Effect.logInfo("Skipped memory extraction: today's call limit is reached", {
        threadId,
      });
      return;
    }
    const { ops } = yield* textGeneration
      .extractMemories({
        cwd,
        existingMemories: existing,
        messages,
        modelSelection: settings.textGenerationModelSelection,
        projectId: thread.projectId,
      })
      .pipe(timeoutResponse({ operation: "extractMemories", responseTimeout: CALL_TIMEOUT }));
    // The user can turn memory off or share the thread while the model answers.
    if ((yield* eligibleThread(threadId)) === undefined) return;
    // One transaction, so a rollback lands before every change or after all of them.
    const changed = yield* sql.withTransaction(
      Effect.gen(function* () {
        const rolledBack = yield* sql`
          SELECT 1 FROM orchestration_v2_projection_runs
          WHERE ${sql.in("run_id", runIds)} AND status = 'rolled_back' LIMIT 1
        `;
        if (rolledBack.length > 0) return [];
        const applied = yield* applyExtractedOps(ops, {
          scopeKey,
          existing,
          provenance: { threadId, runId: last.id, runOrdinal: last.ordinal },
        });
        yield* sql`
          UPDATE memory_extractions
          SET completed_at = ${DateTime.formatIso(yield* DateTime.now)} WHERE id = ${callId}
        `;
        return applied;
      }),
    );
    if (changed.length > 0) yield* exportMemoryMarkdown(scopeKey);
  }, Effect.provide(context));

  const extractThreadNow: MemoryExtractionService["Service"]["extractThreadNow"] = Effect.fn(
    "MemoryExtractionService.extractThreadNow",
  )(function* (threadId) {
    yield* oneAtATime
      .withPermits(1)(extract(threadId))
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Could not extract memories", { threadId, cause }),
        ),
      );
  });

  const start: MemoryExtractionService["Service"]["start"] = Effect.fn(
    "MemoryExtractionService.start",
  )(function* (events, { idleDelay = DEFAULT_IDLE_DELAY } = {}) {
    const scope = yield* Effect.scope;
    const timers = yield* FiberMap.make<ThreadId>();
    const extractWhenIdle = Effect.fnUntraced(function* (threadId: ThreadId) {
      yield* Effect.sleep(idleDelay);
      // Outside the timer, so a new run does not interrupt a call that is already paid for.
      yield* extractThreadNow(threadId).pipe(withoutParentSpan, Effect.forkIn(scope));
    });
    yield* forkParked(
      Stream.runForEach(events, (event) => {
        if (event.type !== "run.created" && event.type !== "run.updated") return Effect.void;
        const { status } = event.payload;
        if (BUSY_STATUSES.has(status)) return FiberMap.remove(timers, event.threadId);
        return status === "queued"
          ? Effect.void
          : FiberMap.run(timers, event.threadId, extractWhenIdle(event.threadId));
      }),
    );
  });

  return MemoryExtractionService.of({ extractThreadNow, start });
});

export const layer = Layer.effect(MemoryExtractionService, make);
