// Threads as a step's own code reaches them: what a turn changed, and the app's commands on a
// thread, none of which take an agent turn for the step itself.
import { CommandId, MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  idleCompactionOf,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import { firstLineTitle } from "../mcp/firstLineTitle.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { neverStarted } from "../orchestration-v2/RestartBackgroundNote.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { agentMessageId } from "./WorkflowAgents.ts";

// A step's result is stored with its run and sent to whoever looks at the run.
const MAX_DIFF = 100_000;
const MAX_FILES = 500;
// The newest turn that ended is behind the ones still queued, of which there are never many.
const TURNS_LOOKED_AT = 100;

export class WorkflowThreadError extends Schema.TaggedError<WorkflowThreadError>()(
  "WorkflowThreadError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.reason;
  }
}

/** What a turn changed, or why there is nothing to show. `runId` is the turn it is about. */
export const CheckpointDiff = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("ready"),
    runId: Schema.String,
    /** The changed files of the thread's folder. Repositories inside it are only in their diffs. */
    files: Schema.Array(
      Schema.Struct({
        path: Schema.String,
        additions: Schema.Number,
        deletions: Schema.Number,
      }),
    ),
    diff: Schema.String,
    repositories: Schema.Array(Schema.Struct({ path: Schema.String, diff: Schema.String })),
    /** Whether files or diff text were left out for size. */
    truncated: Schema.Boolean,
  }),
  /** The turn is not over, or its files are still being kept: ask again later. */
  Schema.Struct({ status: Schema.Literal("pending"), runId: Schema.String }),
  /** There is no diff and never will be. */
  Schema.Struct({
    status: Schema.Literal("none"),
    runId: Schema.NullOr(Schema.String),
    reason: Schema.Literals([
      "no_turn",
      "never_ran",
      "rolled_back",
      "not_tracked",
      "capture_failed",
    ]),
  }),
]);
export type CheckpointDiff = typeof CheckpointDiff.Type;

/** The turn a message went to, and whether it started it, waits for it or joined it. */
export const ThreadSent = Schema.Struct({
  threadId: Schema.String,
  runId: Schema.String,
  delivery: Schema.Literals(["started", "queued", "steered"]),
});
export type ThreadSent = typeof ThreadSent.Type;

/** One call of a step: `key` is the same each time the step's code runs again. */
export interface StepCall {
  readonly key: string;
  /** Keeps that the run is behind a message or a thread. Done before either is there. */
  readonly behind: (id: string) => Effect.Effect<void>;
}

export class WorkflowThreads extends Context.Service<
  WorkflowThreads,
  {
    /** Without `runId`, of the latest turn that ended. */
    readonly diff: (
      threadId: string,
      runId?: string,
    ) => Effect.Effect<CheckpointDiff, WorkflowThreadError>;
    readonly unsnooze: (
      threadId: string,
      call: StepCall,
    ) => Effect.Effect<void, WorkflowThreadError>;
    /** Gives the new thread's id. */
    readonly fork: (
      threadId: string,
      options: { readonly title?: string; readonly runId?: string } | undefined,
      call: StepCall,
    ) => Effect.Effect<string, WorkflowThreadError>;
    readonly send: (
      threadId: string,
      text: string,
      mode: "queue" | "auto" | "steer",
      call: StepCall,
    ) => Effect.Effect<ThreadSent, WorkflowThreadError>;
  }
>()("t3/workflows/WorkflowThreads") {}

const missing = () =>
  Effect.fail(
    new WorkflowThreadError({ reason: "Threads are not available to workflows on this engine." }),
  );
/** For an engine with no threads behind it: every call says so. */
export const unavailable = WorkflowThreads.of({
  diff: missing,
  unsnooze: missing,
  fork: missing,
  send: missing,
});

const isDispatchFailure = Schema.is(
  Schema.Union([
    Orchestrator.OrchestratorCommandRejectedError,
    Orchestrator.OrchestratorDispatchError,
  ]),
);
// These wrap why a command was refused, several deep, in text about ids the author never sees.
const refusal = (cause: unknown): unknown =>
  isDispatchFailure(cause) && cause.cause !== undefined ? refusal(cause.cause) : cause;
const failed = (reason: string) => (cause: unknown) =>
  new WorkflowThreadError({ reason, cause: refusal(cause) });

const UNDER_WAY: ReadonlyArray<OrchestrationV2Run["status"]> =
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES;

/** Cuts at a line, so what is left still reads as a patch. */
const cut = (diff: string, room: number) =>
  diff.length <= room ? diff : diff.slice(0, diff.lastIndexOf("\n", room - 1) + 1);

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const receipts = yield* CommandReceiptStore.CommandReceiptStoreV2;
  const diffs = yield* CheckpointDiffQuery.CheckpointDiffQuery;

  const live = Effect.fnUntraced(function* (id: string) {
    const threadId = ThreadId.make(id);
    const shell = yield* threads
      .getThreadShell(threadId)
      .pipe(Effect.mapError(failed(`Could not read thread ${id}`)));
    if (shell === null) {
      return yield* new WorkflowThreadError({ reason: `Thread ${id} was not found.` });
    }
    if (shell.deletedAt !== null) {
      return yield* new WorkflowThreadError({ reason: `Thread ${id} was deleted.` });
    }
    return { threadId, projectId: shell.projectId };
  });

  // An accepted command is found again by its id and changes nothing twice. A refused one changed
  // nothing and would only repeat its refusal, so the step tried again asks under the next id.
  const idFor = Effect.fnUntraced(function* (key: string) {
    for (let refused = 0; ; refused++) {
      const id = agentMessageId(refused === 0 ? key : `${key}/${refused}`);
      const receipt = yield* receipts
        .getByCommandId(CommandId.make(id))
        .pipe(Effect.mapError(failed("Could not read what this step already did")));
      if (Option.isNone(receipt) || receipt.value.status === "accepted") return id;
    }
  });

  const readRun = Effect.fnUntraced(function* (threadId: ThreadId, runId: string) {
    const { runs } = yield* threads
      .getThreadRecords(threadId, ["runs"], { runIds: [RunId.make(runId)] })
      .pipe(Effect.mapError(failed(`Could not read turn ${runId}`)));
    return runs[0];
  });

  const latestRun = Effect.fnUntraced(function* (threadId: ThreadId) {
    const read = Effect.mapError(failed(`Could not read the turns of thread ${threadId}`));
    const { runs } = yield* threads
      .getThreadRecords(threadId, ["runs"], { latestRunLimit: TURNS_LOOKED_AT })
      .pipe(read);
    const newest = runs.toSorted((left, right) => right.ordinal - left.ordinal);
    for (const run of newest) {
      if (run.status === "rolled_back" || UNDER_WAY.includes(run.status) || neverStarted(run)) {
        continue;
      }
      const { messages } = yield* threads
        .getThreadRecords(threadId, ["messages"], { messageIds: [run.userMessageId] })
        .pipe(read);
      // The server compacts an idle thread in a turn of its own, in which no agent did anything.
      if (messages.every((message) => idleCompactionOf(message) === undefined)) return run;
    }
    // Else the turn that will be the first to end.
    return newest.findLast((run) => UNDER_WAY.includes(run.status)) ?? newest[0];
  });

  const readDiff = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    checkpointId: OrchestrationV2Checkpoint["id"],
  ) {
    const none = (reason: Extract<CheckpointDiff, { status: "none" }>["reason"]) => ({
      status: "none" as const,
      runId: run.id,
      reason,
    });
    const { checkpoints } = yield* threads
      .getThreadRecords(run.threadId, ["checkpoints"], { checkpointIds: [checkpointId] })
      .pipe(Effect.mapError(failed(`Could not read what turn ${run.id} left`)));
    const checkpoint = checkpoints[0];
    if (checkpoint === undefined || checkpoint.status === "error") return none("capture_failed");
    if (checkpoint.status === "stale") return none("rolled_back");
    const found = yield* diffs
      .getTurnDiff({
        threadId: run.threadId,
        fromTurnCount: run.ordinal - 1,
        toTurnCount: run.ordinal,
        ignoreWhitespace: false,
      })
      .pipe(
        Effect.asSome,
        // What git kept for the turn, or for the one before it, is gone.
        Effect.catchTags({ CheckpointRefUnavailableError: () => Effect.succeedNone }),
        Effect.mapError(failed(`Could not read what turn ${run.id} changed`)),
      );
    if (Option.isNone(found)) return none("capture_failed");
    const nested = found.value.repositories ?? [];
    // A folder outside git has nothing kept for itself, only for the repositories inside it.
    if (checkpoint.status === "missing" && nested.length === 0) return none("not_tracked");
    const diff = cut(found.value.diff, MAX_DIFF);
    let room = MAX_DIFF - diff.length;
    const repositories = nested.map((repository) => {
      const kept = cut(repository.diff, room);
      room -= kept.length;
      return { path: repository.relativePath, diff: kept };
    });
    return {
      status: "ready" as const,
      runId: run.id,
      files: checkpoint.files
        .slice(0, MAX_FILES)
        .map(({ path, additions, deletions }) => ({ path, additions, deletions })),
      diff,
      repositories,
      truncated:
        checkpoint.files.length > MAX_FILES ||
        diff.length < found.value.diff.length ||
        repositories.some((repository, at) => repository.diff.length < nested[at]!.diff.length),
    };
  });

  return WorkflowThreads.of({
    diff: Effect.fn("WorkflowThreads.diff")(function* (id, runId) {
      const { threadId } = yield* live(id);
      const run = yield* runId === undefined ? latestRun(threadId) : readRun(threadId, runId);
      if (run === undefined) {
        if (runId === undefined) return { status: "none", runId: null, reason: "no_turn" };
        return yield* new WorkflowThreadError({ reason: `Thread ${id} has no turn ${runId}.` });
      }
      if (run.status === "rolled_back") {
        return { status: "none", runId: run.id, reason: "rolled_back" };
      }
      if (UNDER_WAY.includes(run.status)) return { status: "pending", runId: run.id };
      if (run.checkpointId !== null) return yield* readDiff(run, run.checkpointId);
      if (neverStarted(run)) return { status: "none", runId: run.id, reason: "never_ran" };
      // The turn ends first and its files are kept after. Asked in this order, or a capture that
      // ends between the two reads would look like one that never was.
      const keeping = yield* threads
        .hasUnsettledCheckpointCapture(threadId)
        .pipe(Effect.mapError(failed(`Could not read thread ${id}`)));
      if (keeping) return { status: "pending", runId: run.id };
      const kept = (yield* readRun(threadId, run.id))?.checkpointId ?? null;
      return kept === null
        ? { status: "none", runId: run.id, reason: "capture_failed" }
        : yield* readDiff(run, kept);
    }),
    unsnooze: Effect.fn("WorkflowThreads.unsnooze")(function* (id, call) {
      const { threadId } = yield* live(id);
      yield* threads
        .dispatch({
          type: "thread.unsnooze",
          commandId: CommandId.make(yield* idFor(call.key)),
          threadId,
          reason: "workflow",
        })
        .pipe(Effect.mapError(failed(`Could not wake thread ${id}`)));
    }),
    fork: Effect.fn("WorkflowThreads.fork")(function* (id, options, call) {
      const { threadId } = yield* live(id);
      const forkId = yield* idFor(call.key);
      const title = firstLineTitle(options?.title);
      yield* call.behind(forkId);
      yield* threads
        .dispatch({
          type: "thread.fork",
          commandId: CommandId.make(forkId),
          sourceThreadId: threadId,
          targetThreadId: ThreadId.make(forkId),
          sourcePoint:
            options?.runId === undefined
              ? { type: "latest_stable" }
              : { type: "run", runId: RunId.make(options.runId) },
          ...(title === undefined ? {} : { title }),
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.mapError(failed(`Could not fork thread ${id}`)));
      return forkId;
    }),
    send: Effect.fn("WorkflowThreads.send")(function* (id, text, mode, call) {
      const { threadId, projectId } = yield* live(id);
      const messageId = yield* idFor(call.key);
      yield* call.behind(messageId);
      const { run, delivery } = yield* threads
        .sendToThread({
          projectId,
          commandId: CommandId.make(messageId),
          threadId,
          messageId: MessageId.make(messageId),
          text,
          attachments: [],
          mode,
          createdBy: "system",
          creationSource: "server",
        })
        .pipe(Effect.mapError(failed(`Could not send to thread ${id}`)));
      return { threadId, runId: run.id, delivery: delivery === "restarted" ? "steered" : delivery };
    }),
  });
});

export const layer = Layer.effect(WorkflowThreads, make);
