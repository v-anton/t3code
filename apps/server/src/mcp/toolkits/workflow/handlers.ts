import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { WorkflowRun } from "@t3tools/contracts/workflow";
import { graphemePrefix } from "@t3tools/shared/graphemes";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import type * as Schema from "effect/Schema";

import { withoutWebhookUrlToken } from "../../../scheduledTasks/webhookUrlToken.ts";
import * as WorkflowHooks from "../../../workflows/WorkflowHooks.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import { jsonText, jsonValue } from "../../../workflows/WorkflowStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import type { Caller } from "../../threadAccess.ts";
import { ThreadWorkflowToolkit, WORKFLOW_READ_ACTIONS, WorkflowToolkit } from "./tools.ts";

const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const required = <A>(value: A | undefined, name: string) =>
  value === undefined
    ? Effect.fail(invalid(`This action needs \`${name}\`.`))
    : Effect.succeed(value);
const refused = (error: { readonly message: string }) => invalid(error.message);
const isRead = (action: string): action is (typeof WORKFLOW_READ_ACTIONS)[number] =>
  (WORKFLOW_READ_ACTIONS as ReadonlyArray<string>).includes(action);

const signalAddress = Effect.fn("WorkflowTool.signalAddress")(function* (input: {
  readonly runId?: string | undefined;
  readonly wait?: string | undefined;
  readonly workflow?: string | undefined;
  readonly channel?: string | undefined;
}) {
  const { runId, wait, workflow, channel } = input;
  if (
    (runId !== undefined || wait !== undefined) &&
    (workflow !== undefined || channel !== undefined)
  ) {
    return yield* invalid(
      "Address a signal with `runId` and `wait`, or with `workflow` and `channel`, not both.",
    );
  }
  if (runId !== undefined && wait !== undefined) return { runId, wait };
  if (workflow !== undefined && channel !== undefined) return { workflow, channel };
  return yield* invalid("Address a signal with `runId` and `wait`, or `workflow` and `channel`.");
});

export const layer = McpToolAccess.toLayer(WorkflowToolkit, {
  t3_workflow: McpToolAccess.either(
    (input) => isRead(input.action),
    McpToolAccess.reads((input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        if (input.action === "questions") {
          const questions = yield* workflows.questions.pipe(Effect.mapError(refused));
          return {
            questions:
              input.kind === undefined
                ? questions
                : questions.filter((question) => question.kind === input.kind),
          };
        }
        if (input.action === "store") {
          return {
            entries: yield* workflows.stored(input.key ?? "").pipe(Effect.mapError(refused)),
          };
        }
        if (input.action === "list") {
          const paged = input.limit !== undefined || input.before !== undefined;
          const limit = input.limit ?? 500;
          const runs = yield* workflows
            .list({
              ...(input.status === undefined ? {} : { status: input.status }),
              ...(input.tag === undefined ? {} : { tag: input.tag }),
              ...(input.subject === undefined ? {} : { subject: input.subject }),
              // One more than asked, to tell whether more follow.
              ...(paged ? { limit: limit + 1 } : {}),
              ...(input.before === undefined ? {} : { before: input.before }),
            })
            .pipe(Effect.mapError(refused));
          return paged ? { runs: runs.slice(0, limit), more: runs.length > limit } : { runs };
        }
        const runId = yield* required(input.runId, "runId");
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
    McpToolAccess.writesOwnerWork("start or change workflow runs, or use their hooks", (input) =>
      Effect.gen(function* () {
        const workflows = yield* Workflows.Workflows;
        // A hook's path holds its secret, and posting to it starts a run.
        if (input.action === "hooks") {
          return { hooks: yield* workflows.hooks.pipe(Effect.mapError(refused)) };
        }
        const hooks = yield* WorkflowHooks.WorkflowHooks;
        // What a hook was sent is as private as the runs it starts are to change.
        if (input.action === "deliveries") {
          if (input.deliveryId === undefined) {
            const { workflow, hook, limit } = input;
            return { deliveries: yield* hooks.deliveries({ workflow, hook, limit }) };
          }
          const found = yield* hooks.delivery(input.deliveryId);
          if (Option.isNone(found)) {
            return yield* invalid(`No delivery ${input.deliveryId} is in the log.`);
          }
          return { deliveries: [found.value.delivery], request: found.value.request };
        }
        if (input.action === "secret_set") {
          const name = yield* required(input.secretName, "secretName");
          const value = typeof input.value === "string" ? input.value.trim() : "";
          if (value === "") return yield* invalid("This action needs `value`, the secret's text.");
          yield* hooks.setSecret(name, value).pipe(Effect.mapError(refused));
          return { secretIsSet: true };
        }
        if (input.action === "secret_remove") {
          const name = yield* required(input.secretName, "secretName");
          yield* hooks.removeSecret(name).pipe(Effect.mapError(refused));
          return { secretIsSet: false };
        }
        if (input.action === "start") {
          const name = yield* required(input.workflow, "workflow");
          const idempotencyKey = yield* required(input.idempotencyKey, "idempotencyKey");
          const { runId } = yield* workflows
            .start(name, input.input === undefined ? {} : input.input, {
              idempotencyKey,
              fromThread: input.threadId,
            })
            .pipe(Effect.mapError(refused));
          return yield* workflows.get(runId).pipe(Effect.mapError(refused));
        }
        if (input.action === "signal") {
          const value = yield* required(input.value, "value");
          const address = yield* signalAddress(input);
          const random = yield* SecureRandom.SecureRandom;
          const id = input.signalId ?? (yield* random.uuidV4());
          // The server refuses a thread's call to this tool, so the caller is a client. An agent's
          // shell is one too, through the CLI, which names its thread.
          const answeredBy = (yield* McpInvocationContext.McpInvocationContext).client?.label;
          const delivery = yield* workflows
            .signal(address, value, { id, answeredBy, fromThread: input.threadId })
            .pipe(Effect.mapError(refused));
          // Older CLIs read only `delivered` and `buffered`.
          return delivery === "already_delivered"
            ? { delivery: "delivered", alreadyDelivered: true }
            : { delivery };
        }
        if (input.action === "withdraw") {
          const runId = yield* required(input.runId, "runId");
          const wait = yield* required(input.wait, "wait");
          const scope = yield* McpInvocationContext.McpInvocationContext;
          const by =
            scope.thread !== undefined
              ? `thread ${scope.thread.threadId}`
              : (scope.client?.label ?? "a person");
          const withdrawal = yield* workflows
            .withdraw(runId, wait, { by, reason: input.reason, fromThread: input.threadId })
            .pipe(Effect.mapError(refused));
          return { withdrawal, ...(yield* workflows.get(runId).pipe(Effect.mapError(refused))) };
        }
        if (input.action === "store_set" || input.action === "store_delete") {
          const key = yield* required(input.key, "key");
          const value =
            input.action === "store_set" ? yield* required(input.value, "value") : undefined;
          yield* (
            value === undefined ? workflows.storeDelete(key) : workflows.storeSet(key, value)
          ).pipe(Effect.mapError(refused));
          return { entries: yield* workflows.stored(key).pipe(Effect.mapError(refused)) };
        }
        const runId = yield* required(input.runId, "runId");
        yield* (
          input.action === "resume"
            ? workflows.resume(runId)
            : workflows.cancel(runId, input.reason)
        ).pipe(Effect.mapError(refused));
        return yield* workflows.get(runId).pipe(Effect.mapError(refused));
      }),
    ),
  ),
});

const RUNS_LISTED = 20;
const STEPS_READ = 50;
const TEXT_KEPT = 300;
const RESULT_KEPT = 8_000;
const shown = (text: string) => {
  const safe = withoutWebhookUrlToken(text);
  return safe.length <= TEXT_KEPT ? safe : `${graphemePrefix(safe, TEXT_KEPT)}…`;
};
const shownRun = (run: WorkflowRun) => ({
  runId: run.runId,
  workflow: run.workflow,
  title: shown(run.title),
  status: run.status,
  ...(run.detail === null ? {} : { detail: shown(run.detail) }),
  ...(run.parentRunId === null ? {} : { parentRunId: run.parentRunId }),
  startedAt: run.startedAt,
});
/** The run's own result, or its start as text when it is large. */
const shownResult = (result: Schema.Json) => {
  const text = withoutWebhookUrlToken(jsonText(result));
  return text.length <= RESULT_KEPT ? jsonValue(text) : `${graphemePrefix(text, RESULT_KEPT)}…`;
};
const shownQuestion = ({ name, request }: Workflows.WorkflowQuestion) => {
  const title =
    typeof request === "object" && request !== null && "title" in request ? request.title : "";
  return { name, title: typeof title === "string" ? shown(title) : "" };
};

/** A run as an agent sees it. What each step returned can be a stored value, so it is left out. */
const readForThread = Effect.fn("ThreadWorkflow.read")(function* (runId: string) {
  const workflows = yield* Workflows.Workflows;
  const { run, steps, questions } = yield* workflows.get(runId).pipe(Effect.mapError(refused));
  const earlierSteps = Math.max(0, steps.length - STEPS_READ);
  return {
    run: shownRun(run),
    ...(run.result === null ? {} : { result: shownResult(run.result) }),
    steps: steps.slice(earlierSteps).map((step) => ({
      name: step.name,
      kind: step.kind,
      status: step.status,
      ...(step.detail === null ? {} : { detail: shown(step.detail) }),
      ...(step.threadId === null ? {} : { threadId: step.threadId }),
    })),
    ...(earlierSteps === 0 ? {} : { earlierSteps }),
    questions: questions.map(shownQuestion),
  };
});

/** Names this call by its turn, so the same call again in one turn is one start or one signal. */
const callId = Effect.fn("ThreadWorkflow.callId")(function* (
  { caller }: Caller,
  ...parts: ReadonlyArray<Schema.Json>
) {
  const digest = yield* Digest.Digest;
  const turn = caller?.activeRunId ?? caller?.latestRunId ?? null;
  const bytes = new TextEncoder().encode(jsonText([caller?.id ?? null, turn, ...parts]));
  return Hex.encode(yield* Effect.orDie(digest.digest(Digest.sha256, bytes)));
});

export const layerThread = McpToolAccess.toLayer(ThreadWorkflowToolkit, {
  t3_workflow_runs: McpToolAccess.either(
    ({ action }) => action === "list" || action === "read",
    McpToolAccess.readsAsCaller((input) =>
      Effect.gen(function* () {
        if (input.action === "read") {
          return yield* readForThread(yield* required(input.runId, "runId"));
        }
        const workflows = yield* Workflows.Workflows;
        const registered = yield* workflows.registered.pipe(Effect.mapError(refused));
        const runs = yield* workflows.list({ limit: RUNS_LISTED }).pipe(Effect.mapError(refused));
        return {
          workflows: registered.map(({ name, triggers }) => ({ name, triggers })),
          runs: runs.map(shownRun),
        };
      }),
    ),
    McpToolAccess.writesOwnerWork("start or signal workflow runs", (input, caller) =>
      Effect.gen(function* () {
        const { thread } = yield* McpInvocationContext.requireThreadScope(
          caller.scope,
          "This tool",
        );
        const fromThread = thread.threadId;
        const workflows = yield* Workflows.Workflows;
        if (input.action === "start") {
          const name = yield* required(input.workflow, "workflow");
          const payload = input.input ?? {};
          const { runId } = yield* workflows
            .start(name, payload, {
              idempotencyKey: `thread:${yield* callId(caller, name, payload)}`,
              title: `${name} from ${caller.caller?.title ?? "a thread"}`,
              fromThread,
            })
            .pipe(Effect.mapError(refused));
          return yield* readForThread(runId);
        }
        const value = yield* required(input.value, "value");
        const address = yield* signalAddress(input);
        const id = yield* callId(caller, address, value);
        const delivery = yield* workflows
          .signal(address, value, { id, fromThread })
          .pipe(Effect.mapError(refused));
        return { delivery };
      }),
    ),
  ),
});
