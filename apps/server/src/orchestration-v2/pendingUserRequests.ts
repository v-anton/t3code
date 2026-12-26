import {
  MessageId,
  type NodeId,
  type RunId,
  RuntimeRequestId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  idleCompactionOf,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2Run,
  type OrchestrationV2Subagent,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpUserOnlyRequest } from "@t3tools/contracts/orchestratorMcp";
import { ProviderRequestKind } from "@t3tools/contracts/providerPolicy";
import { reportLabel } from "@t3tools/provider-core/server/notification";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import type {
  ProjectionRecordField,
  ProjectionRecordFilter,
  ProjectionRecords,
} from "./ProjectionStore.ts";
import { cancelledBeforeStart } from "./RestartBackgroundNote.ts";

interface AskedInThread {
  readonly id: RuntimeRequestId;
  /** The run that asked. For a background agent outside any run, the live run or the last started. */
  readonly runId: RunId | null;
  /** The delegated task that run works on. */
  readonly taskId: NodeId | null;
  readonly createdAt: DateTime.Utc;
}

export interface PendingQuestion extends AskedInThread {
  readonly type: "question";
  /** The provider turn is stopped on the answer. Otherwise the agent works on and reads it later. */
  readonly live: boolean;
}

/** What only the user can answer: an agent may name it, never resolve it. */
export type PendingUserOnlyRequest =
  | (AskedInThread & { readonly type: "approval"; readonly kind: ProviderRequestKind })
  | (AskedInThread & {
      readonly type: "card";
      readonly kind: "secret" | "link";
      readonly label: string | null;
    });

/** One thing a thread waits on its user for. */
export type PendingUserRequest = PendingQuestion | PendingUserOnlyRequest;

export type UserCardItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" | "link_request" }
>;

const isApprovalKind = Schema.is(ProviderRequestKind);

const LIVE_RUN_STATUSES: ReadonlyArray<OrchestrationV2Run["status"]> = [
  "preparing",
  "starting",
  "running",
  "waiting",
];

export const isUserCard = (item: OrchestrationV2TurnItem): item is UserCardItem =>
  item.type === "secret_request" || item.type === "link_request";

const isWaitingCard = (item: OrchestrationV2TurnItem): item is UserCardItem =>
  item.status === "waiting" && isUserCard(item);

/** Mirrored by the shell SQL's `isSilentShellRun`. */
export function isSilentRunForShell(
  run: OrchestrationV2ThreadProjection["runs"][number],
  projection: Pick<OrchestrationV2ThreadProjection, "messages" | "turnItems">,
): boolean {
  return (
    run.status !== "failed" &&
    projection.messages.some(
      (message) => message.id === run.userMessageId && idleCompactionOf(message) !== undefined,
    ) &&
    !projection.turnItems.some(
      (item) => item.runId === run.id && item.type === "compaction" && item.status === "failed",
    )
  );
}

export const linkCardStillAsks = (item: OrchestrationV2TurnItem, movedOnAt: DateTime.Utc | null) =>
  movedOnAt === null || !DateTime.isGreaterThan(movedOnAt, item.startedAt ?? item.updatedAt);

/**
 * A secret card is answered while its agent waits in the run. A link card waits on the user after
 * its run too, until the user writes in the thread again or a later run completes, either of
 * which moves past it. The shell SQL checks the same in its card queries.
 */
export function waitingUserCards(
  thread: Pick<OrchestrationV2ThreadProjection, "runs" | "messages" | "turnItems">,
): ReadonlyArray<UserCardItem> {
  const cards = thread.turnItems.filter(isWaitingCard);
  if (cards.length === 0) return cards;
  const runs = thread.runs.filter((run) => !isSilentRunForShell(run, thread));
  const liveRunIds = new Set(
    runs.filter((run) => LIVE_RUN_STATUSES.includes(run.status)).map((run) => run.id),
  );
  const movedOnAt = [
    ...runs.flatMap((run) => (run.status === "completed" ? [run.requestedAt] : [])),
    ...thread.messages.flatMap((message) =>
      message.role === "user" &&
      message.createdBy === "user" &&
      message.scheduledTaskId === undefined &&
      idleCompactionOf(message) === undefined
        ? [message.updatedAt]
        : [],
    ),
  ];
  return cards.filter((card) =>
    card.type === "secret_request"
      ? card.runId !== null && liveRunIds.has(card.runId)
      : movedOnAt.every((at) => linkCardStillAsks(card, at)),
  );
}

/**
 * What the thread waits on its user for, oldest first. `auth_refresh` and `dynamic_tool_call` are
 * not requests to the user, and an approval no live session waits on can no longer be given.
 */
export function pendingUserRequests(
  thread: Pick<
    OrchestrationV2ThreadProjection,
    "thread" | "runtimeRequests" | "nodes" | "runs" | "messages" | "turnItems"
  >,
): ReadonlyArray<PendingUserRequest> {
  const started = thread.runs
    .filter((run) => run.status !== "queued" && !cancelledBeforeStart(run))
    .toSorted((left, right) => right.ordinal - left.ordinal);
  const askedBy = (runId: RunId | null) => {
    const run =
      thread.runs.find((candidate) => candidate.id === runId) ??
      started.find((candidate) => LIVE_RUN_STATUSES.includes(candidate.status)) ??
      started[0];
    const { forkedFrom } = thread.thread;
    return {
      runId: run?.id ?? null,
      // A run that names no task belongs to the one its thread was made for.
      taskId: run?.delegatedTaskId ?? (forkedFrom?.type === "node" ? forkedFrom.nodeId : null),
    };
  };
  const requests = thread.runtimeRequests.flatMap((request): ReadonlyArray<PendingUserRequest> => {
    if (request.status !== "pending") return [];
    const live = request.responseCapability.type === "live";
    const asked = {
      id: request.id,
      ...askedBy(thread.nodes.find((node) => node.id === request.nodeId)?.runId ?? null),
      createdAt: request.createdAt,
    };
    if (request.kind === "user_input") return [{ ...asked, type: "question", live }];
    return live && isApprovalKind(request.kind)
      ? [{ ...asked, type: "approval", kind: request.kind }]
      : [];
  });
  const cards = waitingUserCards(thread).map((item): PendingUserRequest => ({
    type: "card",
    id: RuntimeRequestId.make(item.id),
    ...askedBy(item.runId),
    createdAt: item.startedAt ?? item.updatedAt,
    kind: item.type === "secret_request" ? "secret" : "link",
    // Beside a URL, a link card's label is only what an unknown server called itself.
    label:
      item.type === "secret_request"
        ? (item.label ?? null)
        : item.url === undefined
          ? (item.label ?? item.hint ?? null)
          : null,
  }));
  return [...requests, ...cards].toSorted(
    (left, right) =>
      DateTime.toEpochMillis(left.createdAt) - DateTime.toEpochMillis(right.createdAt),
  );
}

/** {@link pendingUserRequests} for a stored thread, without decoding its history. */
export const loadPendingUserRequests = Effect.fn("loadPendingUserRequests")(function* <E>(
  getThreadRecords: <K extends ProjectionRecordField>(
    threadId: ThreadId,
    fields: ReadonlyArray<K>,
    filter?: ProjectionRecordFilter,
  ) => Effect.Effect<ProjectionRecords<K>, E>,
  threadId: ThreadId,
) {
  const { thread, runtimeRequests, turnItems } = yield* getThreadRecords(
    threadId,
    ["runtimeRequests", "turnItems"],
    {
      runtimeRequestStatuses: ["pending"],
      turnItemTypes: ["secret_request", "link_request"],
      turnItemStatuses: ["waiting"],
      // A card can be moved past by any later run or message, so the store checks those.
      askingLinkCardsOnly: true,
    },
  );
  const asked = { thread, runtimeRequests, nodes: [], runs: [], messages: [], turnItems };
  if (runtimeRequests.length === 0 && turnItems.length === 0) return pendingUserRequests(asked);
  const { nodes } = yield* getThreadRecords(threadId, ["nodes"], {
    nodeIds: runtimeRequests.map((request) => request.nodeId),
  });
  const askers = [
    ...runtimeRequests.map(
      (request) => nodes.find((node) => node.id === request.nodeId)?.runId ?? null,
    ),
    ...turnItems.map((item) => item.runId),
  ];
  const { runs: named } = yield* getThreadRecords(threadId, ["runs"], {
    runIds: askers.filter((runId) => runId !== null),
  });
  const background = askers.includes(null)
    ? [
        yield* getThreadRecords(threadId, ["runs"], { runStatuses: LIVE_RUN_STATUSES }),
        yield* getThreadRecords(threadId, ["runs"], { latestStartedRunOnly: true }),
      ]
    : [];
  const runs = [...named, ...background.flatMap((records) => records.runs)];
  if (turnItems.length === 0) return pendingUserRequests({ ...asked, nodes, runs });
  // Tells an idle compaction's run, which holds no card.
  const compaction = yield* getThreadRecords(threadId, ["messages", "turnItems"], {
    messageIds: runs.map((run) => run.userMessageId),
    turnItemRunIds: runs.map((run) => run.id),
    turnItemTypes: ["compaction"],
  });
  return pendingUserRequests({
    ...asked,
    nodes,
    runs,
    messages: compaction.messages,
    turnItems: [...turnItems, ...compaction.turnItems],
  });
});

/**
 * The agent is stopped on the answer. A blocking `delegate_task` wait ends on such a request and
 * returns it; any other request reaches the parent as a notice while the child works on.
 */
export const blocksAgent = (request: AskedOfUser) =>
  request.type === "question" ? request.live !== false : !isLinkCard(request);

/** A request here, or one a linked environment told of, whose questions all stop the agent. */
type AskedOfUser =
  | { readonly type: "question"; readonly live?: boolean }
  | { readonly type: "approval" }
  | { readonly type: "card"; readonly kind: string };

const isLinkCard = (request: AskedOfUser) => request.type === "card" && request.kind === "link";

/**
 * Whether the parent of this task should still hear of `request`, or of a new one when none is
 * given. A task it disposed of, or that was stopped, tells it nothing more. A task that ended
 * needs no answer, but the link cards it left behind still ask, unlike a card from what the user
 * started in its thread since.
 */
export const taskAwaits = (
  task: Pick<OrchestrationV2Subagent, "completedAt" | "completionDelivery"> & {
    readonly status: string;
  },
  request?: PendingUserRequest,
) => {
  if (task.completionDelivery?.state === "disposed") return false;
  if (!isSettledTask(task)) return true;
  return (
    (task.status === "completed" || task.status === "failed") &&
    request !== undefined &&
    isLinkCard(request) &&
    (task.completedAt === null || !DateTime.isGreaterThan(request.createdAt, task.completedAt))
  );
};

const isSettledTask = (task: { readonly status: string }) =>
  ["completed", "failed", "cancelled", "interrupted"].includes(task.status);

// Queued notices outlive an upgrade, so the prefix keeps the name it had when it told of questions only.
const noticePrefix = (parentThreadId: ThreadId) =>
  `message:delegated-task-question:${parentThreadId}:`;

/** The message that tells a parent thread about one request of its delegated task. */
export const requestNoticeId = (parentThreadId: ThreadId, requestId: RuntimeRequestId) =>
  MessageId.make(`${noticePrefix(parentThreadId)}${requestId}`);

export const noticedRequestId = (parentThreadId: ThreadId, messageId: MessageId) => {
  const prefix = noticePrefix(parentThreadId);
  return messageId.startsWith(prefix)
    ? RuntimeRequestId.make(messageId.slice(prefix.length))
    : undefined;
};

/** The request an event asks, changes or closes. Read from the event alone, as most ask nothing. */
export function changedUserRequestId(
  event: OrchestrationV2DomainEvent,
): RuntimeRequestId | undefined {
  if (event.type === "turn-item.updated" && isUserCard(event.payload))
    return RuntimeRequestId.make(event.payload.id);
  if (
    event.type === "runtime-request.updated" &&
    (event.payload.kind === "user_input" || isApprovalKind(event.payload.kind))
  )
    return event.payload.id;
  return undefined;
}

/** The request as agents and linked environments see it. */
export const namedUserOnlyRequest = (
  request: PendingUserOnlyRequest,
): OrchestratorMcpUserOnlyRequest => {
  const { id: requestId, runId } = request;
  return request.type === "approval"
    ? { requestId, type: "approval", kind: request.kind, runId }
    : { requestId, type: "card", kind: request.kind, label: request.label, runId };
};

/** Names a set of requests, so a wait on another environment ends only when that set changes. */
export const userOnlyCursor = (requests: ReadonlyArray<OrchestratorMcpUserOnlyRequest>) =>
  canonicalJsonDigest(requests.map(({ requestId }) => requestId).toSorted());

/** What a parent agent and its user are told about a request the agent cannot answer. */
export function describeUserOnlyRequest(request: OrchestratorMcpUserOnlyRequest) {
  if (request.type === "approval") {
    return {
      need: "needs your approval",
      situation: `is blocked on an approval (${request.kind})`,
      limit: "You cannot approve it.",
    };
  }
  const label = reportLabel(request.label ?? undefined);
  const named = label === undefined ? "" : ` (${label})`;
  return request.kind === "secret"
    ? {
        need: "needs a secret from you",
        situation: `is blocked on a secret card${named}`,
        limit: "You cannot read the value, so do not ask for it in chat.",
      }
    : {
        need: "asks you to link an environment",
        situation: `asked the user to link an environment${named}`,
        limit: "You cannot link it.",
      };
}

/**
 * The notice to a parent agent. `target` names the request the way t3_pending_request takes it.
 * The apps show a child's approval in its parent's thread too, unless it is in another environment.
 */
export function requestNotice(
  taskId: NodeId,
  request: Pick<PendingQuestion, "type" | "live"> | OrchestratorMcpUserOnlyRequest,
  target: string,
  shownIn: "parent" | "task" = "parent",
) {
  if (request.type === "question") {
    const situation = request.live
      ? "is blocked on a question and cannot continue until it is answered"
      : "asked a question and is still working";
    return {
      need: "has a question",
      text: `Delegated task ${taskId} ${situation}. Read it with t3_pending_request action read, ${target}. Answer it with action respond when the answer follows from the task or the user's instructions; otherwise ask the user, then answer it. If it is no longer pending, it was answered or dismissed.`,
    };
  }
  const { need, situation, limit } = describeUserOnlyRequest(request);
  const where = request.type === "card" || shownIn === "task" ? ", in that task's thread" : "";
  return {
    need,
    text: `Delegated task ${taskId} ${situation}. Only the user can answer it${where}. ${limit} Read what it asks for with t3_pending_request action read, ${target}. Then tell the user, or cancel the task and delegate it again if it should not wait. If it is no longer pending, it was answered or dismissed.`,
  };
}
