import { CommandId, type RuntimeRequestId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as KeyedLock from "@t3tools/shared/KeyedLock";

import { forkParked } from "../serverActivation.ts";
import * as Orchestrator from "./Orchestrator.ts";
import {
  changedUserRequestId,
  describeUserOnlyRequest,
  isSettledTask,
  loadPendingUserRequests,
  noticedRequestId,
  type PendingUserRequest,
  requestNoticeId,
  taskAwaits,
} from "./pendingUserRequests.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

export class DelegatedTaskRequestReactor extends Context.Service<
  DelegatedTaskRequestReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    readonly handle: (event: OrchestrationV2DomainEvent) => Effect.Effect<void>;
  }
>()("t3/orchestration-v2/DelegatedTaskRequestReactor") {}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;

  const wakeParent = Effect.fnUntraced(function* (
    task: OrchestrationV2Subagent,
    request: PendingUserRequest,
  ) {
    if (task.childThreadId === null) return;
    const key = `${task.threadId}:${request.id}`;
    const label = reportLabel(task.title?.trim() || task.prompt);
    const target = `threadId ${task.childThreadId}, and requestId ${request.id}`;
    const closed = "If it is no longer pending, it was answered or dismissed.";
    let need = "has a question";
    let text: string;
    if (request.type === "question") {
      const situation = request.live
        ? `Delegated task ${task.id} is blocked on a question and cannot continue until it is answered.`
        : `Delegated task ${task.id} asked a question and is still working.`;
      text = `${situation} Read it with t3_pending_request action read, ${target}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. ${closed}`;
    } else {
      const described = describeUserOnlyRequest(request);
      need = described.need;
      text = `Delegated task ${task.id} ${described.situation}. Only the user can answer it, in that task's thread. ${described.limit} Tell the user what waits there, or cancel the task and delegate it again if it should not wait. See what it asks for with t3_pending_request action read, ${target}. ${closed}`;
    }
    yield* engine.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`server:delegated-task-question:${key}`),
      threadId: task.threadId,
      messageId: requestNoticeId(task.threadId, request.id),
      text,
      notification: {
        source: { kind: "delegated_task", taskIds: [task.id], childThreadId: task.childThreadId },
        outcome: "updated",
        summary: `Delegated task${label === undefined ? "" : ` "${label}"`} ${need}`,
      },
      attachments: [],
      dispatchMode: { type: "queue_after_active" },
      createdBy: "agent",
      creationSource: "server",
    });
  });

  const cancelQueuedWakes = Effect.fnUntraced(function* (
    parentThreadId: ThreadId,
    requestIds: ReadonlyArray<RuntimeRequestId>,
  ) {
    const parent = yield* projections.getThreadRecords(parentThreadId, ["runs"], {
      runStatuses: ["queued"],
    });
    for (const requestId of requestIds) {
      const messageId = requestNoticeId(parentThreadId, requestId);
      const queued = parent.runs.find(
        (run) => run.status === "queued" && run.userMessageId === messageId,
      );
      if (queued === undefined) continue;
      yield* engine
        .dispatch({
          type: "queued-run.cancel",
          commandId: CommandId.make(
            `server:delegated-task-question-cancel:${parentThreadId}:${requestId}`,
          ),
          threadId: parentThreadId,
          runId: queued.id,
        })
        .pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("cancelling a delegated task request wake failed", {
              threadId: parentThreadId,
              requestId,
              cause,
            }),
          ),
        );
    }
  });

  const askedOf = (childThreadId: ThreadId) =>
    loadPendingUserRequests(projections.getThreadRecords, childThreadId);

  /** A blocking delegate_task wait ends on these and returns them to its caller. */
  const waitDelivers = (request: PendingUserRequest) => request.type !== "question" || request.live;

  // Runs for every domain event; most events return before any work is needed.
  const handle: DelegatedTaskRequestReactor["Service"]["handle"] = Effect.fnUntraced(
    function* (event) {
      if (event.type === "run.updated") {
        if (!["completed", "failed", "waiting"].includes(event.payload.status)) return;
        const parent = yield* projections.getThreadRecords(event.threadId, ["subagents"], {
          subagentRunIds: [event.payload.id],
          subagentStatuses: ["idle", "pending", "running", "waiting"],
        });
        if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
        for (const task of parent.subagents) {
          if (
            task.origin !== "app_owned" ||
            task.completionWake !== "settled_only" ||
            task.completionDelivery?.state === "disposed" ||
            task.childThreadId === null
          ) {
            continue;
          }
          // A request can arrive after the parent read, so check each child separately.
          for (const request of yield* askedOf(task.childThreadId)) {
            if (request.taskId !== task.id || !waitDelivers(request)) continue;
            yield* wakeParent(task, request).pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("catching up a delegated task request failed", {
                  taskId: task.id,
                  requestId: request.id,
                  cause,
                }),
              ),
            );
          }
        }
        return;
      }
      if (event.type === "subagent.updated") {
        const task = event.payload;
        if (task.origin !== "app_owned" || task.childThreadId === null || !isSettledTask(task))
          return;
        const { runs } = yield* projections.getThreadRecords(task.threadId, ["runs"], {
          runStatuses: ["queued"],
        });
        if (runs.length === 0) return;
        const queued = yield* projections.getMessagesById(
          task.threadId,
          runs.map((run) => run.userMessageId),
        );
        const noticed = [...queued.values()].flatMap(({ id, notification }) =>
          notification?.source.kind === "delegated_task" &&
          notification.source.taskIds.includes(task.id)
            ? (noticedRequestId(task.threadId, id) ?? [])
            : [],
        );
        if (noticed.length === 0) return;
        const requests = yield* askedOf(task.childThreadId);
        yield* cancelQueuedWakes(
          task.threadId,
          noticed.filter(
            (id) => !requests.some((request) => request.id === id && taskAwaits(task, request)),
          ),
        );
        return;
      }
      const requestId = changedUserRequestId(event);
      if (requestId === undefined) return;
      const parentThreadId = (yield* projections.getThread(event.threadId)).lineage.parentThreadId;
      if (parentThreadId === null) return;
      const request = (yield* askedOf(event.threadId)).find(({ id }) => id === requestId);
      if (request === undefined) {
        yield* cancelQueuedWakes(parentThreadId, [requestId]);
        return;
      }
      if (request.taskId === null) return;
      const parent = yield* projections.getThreadRecords(parentThreadId, ["subagents", "runs"], {
        subagentIds: [request.taskId],
        runStatuses: ["preparing", "starting", "running"],
      });
      const task = parent.subagents.find((candidate) => candidate.origin === "app_owned");
      if (
        task === undefined ||
        !taskAwaits(task, request) ||
        parent.thread.archivedAt !== null ||
        parent.thread.deletedAt !== null
      ) {
        return;
      }
      // A blocking delegate_task wait delivers the request itself.
      if (
        task.completionWake === "settled_only" &&
        waitDelivers(request) &&
        parent.runs.some((run) => run.id === task.runId)
      ) {
        return;
      }
      yield* wakeParent(task, request);
    },
    (effect, event) =>
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("waking the parent of a delegated task request failed", {
            threadId: event.threadId,
            cause,
          }),
        ),
      ),
  );

  // Every wake and cancel goes to the parent, so keying by it keeps a request's wake ahead of
  // its task's cancel while a busy parent's lock delays only that parent's reactions.
  const parentOf = (event: OrchestrationV2DomainEvent) => {
    if (event.type === "run.updated") return Effect.succeed(event.threadId);
    if (event.type === "subagent.updated") return Effect.succeed(event.payload.threadId);
    // Turn items stream constantly, so only a request's own events may cost a read.
    return changedUserRequestId(event) === undefined
      ? Effect.succeed(null)
      : projections
          .getThread(event.threadId)
          .pipe(Effect.map((child) => child.lineage.parentThreadId));
  };

  const start: DelegatedTaskRequestReactor["Service"]["start"] = Effect.fn(
    "DelegatedTaskRequestReactor.start",
  )(function* () {
    const parentReactions = yield* KeyedLock.makeRunner<ThreadId>();
    yield* forkParked(
      Stream.runForEach(engine.streamReactorEvents("withTurnItems"), (event) =>
        parentOf(event).pipe(
          Effect.flatMap((parentThreadId) =>
            parentThreadId === null
              ? Effect.void
              : parentReactions.run(parentThreadId, handle(event)),
          ),
          Effect.catchCause((cause) =>
            Effect.logWarning("finding the parent of a delegated task request failed", {
              threadId: event.threadId,
              cause,
            }),
          ),
        ),
      ).pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("delegated task request event stream failed", { cause }),
        ),
      ),
    );
  });

  return { start, handle } satisfies DelegatedTaskRequestReactor["Service"];
});

export const layer = Layer.effect(DelegatedTaskRequestReactor, make);
