import type { ScheduledTaskId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpUpdateScheduledTaskInput,
} from "@t3tools/contracts/orchestratorMcp";
import { OrchestratorToolkit } from "./tools.ts";
import * as Effect from "effect/Effect";

import * as PeerForwarding from "../../../peer/PeerForwarding.ts";
import * as PeerLinkRequests from "../../../peer/PeerLinkRequests.ts";
import * as PeerLinks from "../../../peer/PeerLinks.ts";
import * as RemoteDelegation from "../../../peer/RemoteDelegation.ts";
import * as ThreadHandoff from "../../../peer/handoff/ThreadHandoff.ts";
import { assertNotLinked } from "../../linkOrigin.ts";
import {
  assertFirstRequest,
  assertQueueUnderProfile,
  readCaller,
  sendsUnderProfile,
} from "../../threadAccess.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as ToolFailures from "../../ToolFailures.ts";
import * as OrchestratorMcpService from "../../OrchestratorMcpService.ts";
import * as ThreadMetadataMcpService from "../../ThreadMetadataMcpService.ts";

// A linked machine with Thread groups on answers with groups; this machine's setting still decides.
const withoutGroup = <T extends { readonly group?: unknown }>({ group: _, ...thread }: T) => thread;

const UNMATCHED_WAIT_CODES = {
  finished: "task_not_found_finished",
  never_listed: "task_not_found_never_listed",
  foreground_subagent: "task_owned_by_foreground_subagent",
} as const;

const editsScheduledTask = Effect.fnUntraced(function* (
  scheduledTaskId: ScheduledTaskId,
  change?: Pick<OrchestratorMcpUpdateScheduledTaskInput, "enabled" | "schedule">,
) {
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  yield* service.assertScheduledTaskEditable(scope, scheduledTaskId, change);
  return {};
});

const firstRequest = Effect.fnUntraced(function* (
  tool: Parameters<OrchestratorMcpService.OrchestratorMcpService["Service"]["repeatsRequest"]>[1],
  clientRequestId: string | undefined,
) {
  if (clientRequestId === undefined) return {};
  const scope = yield* McpInvocationContext.McpInvocationContext;
  const service = yield* OrchestratorMcpService.OrchestratorMcpService;
  yield* assertFirstRequest(yield* service.repeatsRequest(scope, tool, clientRequestId));
  return {};
});

const handlers = {
  orchestrator_capabilities: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.capabilities(scope, input);
    }),
  ),
  delegate_task: McpToolAccess.withFacts(
    McpToolAccess.actsAsCaller("start-work", (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.delegateTask(scope, input);
      }),
    ),
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* firstRequest("delegate_task", input.clientRequestId);
        yield* service.assertStartable(scope, input);
        if (PeerForwarding.remoteTarget(scope, input.target?.environmentId) === undefined)
          return {};
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        yield* PeerForwarding.linkingCaller;
        return { elsewhere: true as const };
      }),
  ),
  task_status: McpToolAccess.actsAsCaller("read", ({ taskId }) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.taskStatus(scope, taskId);
    }),
  ),
  task_cancel: McpToolAccess.withFacts(
    McpToolAccess.actsAsCaller("other-threads", (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.cancelTask(scope, input);
      }),
    ),
    ({ taskId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.assertCancellable(scope, taskId);
      }),
  ),
  t3_workflow_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const { threads } = yield* readCaller();
        return yield* threads.stopWorkflow(input).pipe(
          Effect.as({}),
          Effect.mapError(
            (cause) =>
              new OrchestratorMcpFailure({
                code:
                  cause.reason === "unavailable" || cause.reason === "stop-failed"
                    ? "orchestration_error"
                    : "invalid_request",
                message: cause.message,
              }),
          ),
        );
      }),
  ),
  // Claude can start a turn by itself before T3 starts its run, so a live-run check would refuse the mark.
  t3_background_wait: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { scope, threads } = yield* readCaller();
      const caller = yield* McpInvocationContext.requireThreadScope(scope, "t3_background_wait");
      return yield* threads
        .awaitBackgroundTasks({
          threadId: caller.thread.threadId,
          taskIds: input.taskIds,
          awaited: input.waiting ?? true,
          needsUserAction: input.needsUserAction === true,
        })
        .pipe(
          Effect.mapError((cause) => {
            const failure = new OrchestratorMcpFailure({
              code:
                cause.reason === "unmatched" && cause.unmatchedKind !== "foreground_subagent"
                  ? "task_not_found"
                  : cause.reason === "unmatched" ||
                      cause.reason === "unsupported" ||
                      cause.reason === "user_action_unsupported"
                    ? "invalid_request"
                    : "orchestration_error",
              message: cause.message,
            });
            // Analytics also learns why nothing matched.
            return cause.unmatchedKind === undefined
              ? failure
              : Object.defineProperty(failure, ToolFailures.FailureCode, {
                  value: UNMATCHED_WAIT_CODES[cause.unmatchedKind],
                });
          }),
        );
    }),
  ),
  schedule_task: McpToolAccess.either(
    (input) => input.scheduledTaskId === undefined,
    McpToolAccess.withFacts(
      McpToolAccess.startsThreads(
        () => ({}),
        ({ prompt, schedule, ...input }) =>
          Effect.gen(function* () {
            if (prompt === undefined || schedule === undefined) {
              return yield* new OrchestratorMcpFailure({
                code: "invalid_request",
                message: "A new scheduled task needs `prompt` and `schedule`.",
              });
            }
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.scheduleTask(scope, { ...input, prompt, schedule });
          }),
        // A scheduled run starts long after its caller, with nothing to carry the link.
        { refused: "schedule tasks in this environment" },
        "environment",
      ),
      ({ clientRequestId, enabled = true, schedule }) =>
        Effect.gen(function* () {
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          if (schedule !== undefined) yield* service.assertScheduleAllowed({ enabled, schedule });
          return yield* firstRequest("schedule_task", clientRequestId);
        }),
    ),
    McpToolAccess.withFacts(
      McpToolAccess.writes(
        "environment",
        ({
          scheduledTaskId,
          prompt,
          title,
          schedule,
          enabled,
          freshSession,
          bindToCurrentThread,
          sendMode,
        }) =>
          Effect.gen(function* () {
            if (scheduledTaskId === undefined) return yield* Effect.die("unreachable");
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.updateScheduledTask(scope, {
              scheduledTaskId,
              prompt,
              title,
              schedule,
              enabled,
              freshSession,
              bindToCurrentThread,
              sendMode,
            });
          }),
      ),
      ({ scheduledTaskId, enabled, schedule }) =>
        scheduledTaskId === undefined
          ? Effect.succeed({})
          : editsScheduledTask(scheduledTaskId, { enabled, schedule }),
    ),
  ),
  list_scheduled_tasks: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.listScheduledTasks(scope, input);
    }),
  ),
  delete_scheduled_task: McpToolAccess.withFacts(
    McpToolAccess.writes("environment", (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.deleteScheduledTask(scope, input);
      }),
    ),
    ({ scheduledTaskId }) => editsScheduledTask(scheduledTaskId),
  ),
  request_secret: McpToolAccess.withFacts(
    McpToolAccess.actsAsCaller("own-thread", (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.requestSecret(scope, input);
      }),
    ),
    // A pasted value is saved without a card.
    ({ value }) =>
      Effect.succeed(
        value === undefined
          ? { approval: "T3 Code asks the user for the secret in a card, and they can decline." }
          : {},
      ),
  ),
  create_threads: McpToolAccess.withFacts(
    McpToolAccess.actsAsCaller("start-work", (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.createThreads(scope, input);
      }),
    ),
    ({ threads, clientRequestId }) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        yield* firstRequest("create_threads", clientRequestId);
        for (const thread of threads) yield* service.assertStartable(scope, thread);
        return {};
      }),
  ),
  t3_thread_list: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.listThreads(scope, input);
      }),
    ),
    (_input, _environmentId, listed) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) => ({
        ...listed,
        threads: listed.threads.map((thread) => {
          const row = OrchestratorMcpService.threadListRowFor(scope, listed.projectId, thread);
          return scope.threadGroups === true ? row : withoutGroup(row);
        }),
      })),
  ),
  t3_thread_read: McpToolAccess.afterForwarding(
    McpToolAccess.readsHistory((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.readThread(scope, input);
      }),
    ),
    (input, _environmentId, read) =>
      Effect.map(McpInvocationContext.McpInvocationContext, (scope) => {
        const page = OrchestratorMcpService.threadReadPageFor(scope, input, read);
        return scope.threadGroups === true ? page : { ...page, thread: withoutGroup(page.thread) };
      }),
  ),
  t3_thread_update: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* ThreadMetadataMcpService.ThreadMetadataMcpService;
        return yield* service.update(scope, input);
      }),
  ),
  t3_thread_send: McpToolAccess.afterForwarding(
    McpToolAccess.withFacts(
      McpToolAccess.writesThreads(
        (input) => [input.threadId],
        (input) =>
          Effect.gen(function* () {
            const scope = yield* McpInvocationContext.McpInvocationContext;
            const service = yield* OrchestratorMcpService.OrchestratorMcpService;
            return yield* service.sendToThread(scope, input);
          }),
      ),
      sendsUnderProfile,
    ),
    // There the thread's parent is here, so only this side can make a follow-up a task.
    (input, environmentId, sent) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const remote = yield* RemoteDelegation.RemoteDelegation;
        return yield* remote.followUp(scope, environmentId, input, sent);
      }),
  ),
  t3_thread_wait: McpToolAccess.reads((input) =>
    Effect.gen(function* () {
      const scope = yield* McpInvocationContext.McpInvocationContext;
      const service = yield* OrchestratorMcpService.OrchestratorMcpService;
      return yield* service.waitForThread(scope, input);
    }),
  ),
  t3_thread_handoff: McpToolAccess.withFacts(
    McpToolAccess.writesThreads(
      () => [],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const handoff = yield* ThreadHandoff.ThreadHandoff;
          // An agent only asks: the user confirms in the thread and picks the machine.
          const proposed = yield* handoff
            .propose(scope, {
              environmentId: input.environmentId,
              projectId: input.projectId,
              continuationPrompt: input.continuationPrompt,
            })
            .pipe(
              Effect.mapError(
                (error) =>
                  new OrchestratorMcpFailure({
                    code:
                      error.reason === "not_found"
                        ? "thread_not_found"
                        : error.reason === "refused"
                          ? "invalid_request"
                          : "orchestration_error",
                    message: error.message,
                  }),
              ),
            );
          return {
            state: "proposed" as const,
            environmentId: proposed.environmentId ?? null,
            label: proposed.label ?? null,
            message: `The user was asked to confirm the move${
              proposed.label === undefined ? "" : ` to ${proposed.label}`
            } in a card. End your turn: the thread moves if they accept and stays here if they decline. Do not ask again.`,
          };
        }),
    ),
    () =>
      readCaller().pipe(
        Effect.flatMap((caller) => assertNotLinked(caller, "move to another machine")),
        Effect.as({ approval: "T3 Code moves the thread only if the user agrees in a card." }),
      ),
  ),
  t3_environment_links: McpToolAccess.withFacts(
    McpToolAccess.reads(() =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const forwarding = yield* PeerForwarding.PeerForwarding;
        return yield* forwarding.links(scope);
      }),
    ),
    () =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        yield* PeerForwarding.linkingCaller;
        if (scope.linkedEnvironments === false) return yield* PeerForwarding.linkedEnvironmentsOff;
        return {};
      }),
  ),
  // A link lets every agent here reach the other environment, so it is an
  // environment setting: full access, and never for linked work.
  t3_environment_link: McpToolAccess.withFacts(
    McpToolAccess.writesEnvironment((input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const requests = yield* PeerLinkRequests.PeerLinkRequests;
        return yield* requests.request(scope, input);
      }),
    ),
    ({ environmentId }) =>
      Effect.gen(function* () {
        const requests = yield* PeerLinkRequests.PeerLinkRequests;
        const asks = yield* requests
          .asksUser(environmentId)
          .pipe(
            Effect.mapError(
              ({ message }) => new OrchestratorMcpFailure({ code: "orchestration_error", message }),
            ),
          );
        return asks
          ? { approval: "T3 Code links the machine only if the user agrees in a card." }
          : {};
      }),
  ),
  t3_environment_unlink: McpToolAccess.writesEnvironment(({ environmentId }) =>
    Effect.gen(function* () {
      const links = yield* PeerLinks.PeerLinks;
      const result = yield* links
        .unlink(environmentId)
        .pipe(
          Effect.mapError(
            (error) =>
              new OrchestratorMcpFailure({ code: "orchestration_error", message: error.message }),
          ),
        );
      return { environmentId, ...result };
    }),
  ),
  t3_thread_interrupt: McpToolAccess.withFacts(
    McpToolAccess.writesThreads(
      (input) => [input.threadId],
      (input) =>
        Effect.gen(function* () {
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const service = yield* OrchestratorMcpService.OrchestratorMcpService;
          return yield* service.interruptThread(scope, input);
        }),
    ),
    ({ threadId, runId, stop }) =>
      Effect.gen(function* () {
        const context = yield* readCaller();
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        if (stop === true) yield* service.assertStoppable(context.scope, threadId);
        else if (runId !== undefined) yield* assertQueueUnderProfile(context, threadId, runId);
        return {};
      }),
  ),
  t3_thread_force_stop: McpToolAccess.writesThreads(
    (input) => [input.threadId],
    (input) =>
      Effect.gen(function* () {
        const scope = yield* McpInvocationContext.McpInvocationContext;
        const service = yield* OrchestratorMcpService.OrchestratorMcpService;
        return yield* service.forceStopThread(scope, input);
      }),
  ),
} satisfies McpToolAccess.Handlers<typeof OrchestratorToolkit.tools>;

export const layer = McpToolAccess.toLayer("orchestration", OrchestratorToolkit, handlers);
