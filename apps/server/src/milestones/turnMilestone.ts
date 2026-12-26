// What one orchestration event says happened to a turn, for whoever tells of it: the milestone hub
// as it happens, and workflows from the stored log.
import {
  type MilestoneActor,
  type MilestoneInputKind,
  MilestoneId,
  type PullRequestWatchWakeMilestone,
  type ThreadNeedsInputMilestone,
  type ThreadRunSettledMilestone,
} from "@t3tools/contracts/milestones";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";

export const inputKind = (
  kind: OrchestrationV2RuntimeRequest["kind"],
): MilestoneInputKind | null => {
  switch (kind) {
    case "user_input":
    case "mcp-elicitation":
      return "user_input";
    case "command":
    case "file-read":
    case "file-change":
    case "permission":
      return "approval";
    default:
      return null;
  }
};

export type MilestoneThread = Pick<
  OrchestrationV2AppThread,
  "id" | "projectId" | "lineage" | "workflowRun"
>;

export const envelope = (
  id: string,
  thread: MilestoneThread,
  occurredAt: DateTime.Utc,
  actor: MilestoneActor,
) => ({
  id: MilestoneId.make(id),
  occurredAt: DateTime.formatIso(occurredAt),
  projectId: thread.projectId,
  threadId: thread.id,
  parentThreadId: thread.lineage.parentThreadId,
  actor,
  isSubagentChild: thread.lineage.relationshipToParent === "subagent",
  ...(thread.workflowRun === undefined ? {} : { workflowRunId: thread.workflowRun.runId }),
});

/** A turn that ended, an agent that waits on a person, or a pull request watch that woke. */
export type TurnMilestone =
  | typeof ThreadRunSettledMilestone.Type
  | typeof ThreadNeedsInputMilestone.Type
  | typeof PullRequestWatchWakeMilestone.Type;

/**
 * The turn milestone `event` tells of, if any: when it happened, which a later write of the same
 * record repeats, and the milestone once its thread is read.
 */
export const turnMilestone = (
  event: OrchestrationV2DomainEvent,
):
  | { readonly at: DateTime.Utc; readonly of: (thread: MilestoneThread) => TurnMilestone }
  | undefined => {
  switch (event.type) {
    case "run.updated": {
      const run = event.payload;
      const { completedAt, status } = run;
      // A queued run cancelled before it started did no work worth telling of.
      if (run.startedAt === null || completedAt === null) return undefined;
      if (
        status !== "completed" &&
        status !== "failed" &&
        status !== "interrupted" &&
        status !== "cancelled"
      ) {
        return undefined;
      }
      return {
        at: completedAt,
        of: (thread) => ({
          ...envelope(`thread.run_settled:${run.id}`, thread, completedAt, {
            type: "agent",
            id: run.providerInstanceId,
          }),
          type: "thread.run_settled",
          runId: run.id,
          outcome: status,
        }),
      };
    }
    case "runtime-request.updated": {
      const request = event.payload;
      const kind = inputKind(request.kind);
      if (kind === null || request.status !== "pending") return undefined;
      return {
        at: request.createdAt,
        of: (thread) => ({
          ...envelope(`thread.needs_input:${request.id}`, thread, request.createdAt, {
            type: "agent",
          }),
          type: "thread.needs_input",
          requestId: request.id,
          kind,
        }),
      };
    }
    case "message.updated": {
      const { notification, id, createdAt } = event.payload;
      const source = notification?.source;
      if (source?.kind !== "monitor" || source.pullRequest === undefined) return undefined;
      const stamps = [source.pullRequest, ...(source.otherPullRequests ?? [])];
      return {
        at: createdAt,
        of: (thread) => ({
          ...envelope(`pr.watch_wake:${id}`, thread, createdAt, {
            type: "system",
            label: "pull request watch",
          }),
          type: "pr.watch_wake",
          pullRequests: stamps.map(({ host, repository, number }) => ({
            host,
            repository,
            number,
          })),
          outcome: notification!.outcome,
          summary: notification!.summary,
          watchEnded: stamps.some((stamp) => stamp.watchEnded === true),
        }),
      };
    }
    default:
      return undefined;
  }
};
