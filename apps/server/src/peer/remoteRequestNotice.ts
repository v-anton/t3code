import { type NodeId, RuntimeRequestId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RemoteTaskChild } from "@t3tools/contracts/orchestrationV2";
import type { OrchestratorMcpUserOnlyRequest } from "@t3tools/contracts/orchestratorMcp";

import { requestNotice } from "../orchestration-v2/pendingUserRequests.ts";

/** What a delegated task's thread in a linked environment waits on its user for. */
export type RemoteRequest =
  | { readonly type: "question"; readonly requestId: RuntimeRequestId }
  | OrchestratorMcpUserOnlyRequest;

// A queued notice is known only by its message id after a restart, so the id says what it is about.
const NOTICE = /^message:(remote-(?:question|user-only|link-card)):([^:]+):(.*\S.*)$/;

/** Names a request's notice: its message is `message:<key>`. */
export function remoteNoticeKey(taskId: NodeId, request: RemoteRequest) {
  const about =
    request.type === "question"
      ? "remote-question"
      : request.type === "card" && request.kind === "link"
        ? "remote-link-card"
        : "remote-user-only";
  return `${about}:${encodeURIComponent(taskId)}:${request.requestId}`;
}

export function parseRemoteNotice(messageId: string) {
  const [, about, task, requestId] = NOTICE.exec(messageId) ?? [];
  return about === undefined || task === undefined || requestId === undefined
    ? undefined
    : {
        key: messageId.slice("message:".length),
        requestId: RuntimeRequestId.make(requestId),
        isQuestion: about === "remote-question",
        /** It still asks after its task ended, so the task's result says so in its place. */
        isLinkCard: about === "remote-link-card",
        isFor: (taskId: NodeId) => encodeURIComponent(taskId) === task,
      };
}

export function remoteRequestNotice(
  taskId: NodeId,
  { environmentId, threadId }: Pick<OrchestrationV2RemoteTaskChild, "environmentId" | "threadId">,
  request: RemoteRequest,
) {
  const target = JSON.stringify({ environmentId, threadId, requestId: request.requestId });
  return request.type === "question"
    ? {
        need: "has a question",
        text: `Delegated task ${taskId} is blocked on a question. Use t3_pending_request with ${target} for both actions. Read it with action read. If still pending, answer with action respond when the answer follows from the task or the user's instructions. Otherwise ask the user first.`,
      }
    : requestNotice(taskId, request, target, "task");
}
