import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import {
  WorkflowHook,
  WorkflowHookDelivery,
  WorkflowHookRequest,
  WorkflowSecretName,
} from "@t3tools/contracts/workflow";
import * as Schema from "effect/Schema";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as McpSchema from "effect/ai/McpSchema";
import * as Tool from "effect/ai/Tool";
import * as Toolkit from "effect/ai/Toolkit";

import * as ThreadManagementService from "../../../orchestration-v2/ThreadManagementService.ts";
import * as WorkflowHooks from "../../../workflows/WorkflowHooks.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import { WorkflowRun, WorkflowRunStatus, WorkflowStep } from "../../../workflows/WorkflowStore.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

export const WORKFLOW_READ_ACTIONS = ["list", "read", "questions", "store"] as const;

// Wait names, store keys and channels match exactly, so they keep their spaces.
const ExactName = Schema.String.check(
  Schema.makeFilter((name: string) => name.trim().length > 0, { expected: "a non-blank string" }),
);

const WorkflowTool = Tool.make("t3_workflow", {
  description:
    "Durable workflow runs on this server. start: `workflow`, `input`, `idempotencyKey` (same key, same run). list: runs, newest first, by `status`, `tag` and `subject` (the web address or thread id a run is about); page with `limit` and `before` (the last run's id), and `more` says whether older runs follow (a page lists a skipped run no other run invoked only by `status`). read: one run and its steps. questions: what runs ask a person, by `kind`. hooks: the URL paths that start runs, each with its T3 Connect `url`, and the signing secret its file names. deliveries: the requests hooks got and what became of each, newest first, by `workflow`, `hook` and `limit`; with `deliveryId`, that one with its headers and body. secret_set: keep `value`, a string, as the signing secret `secretName`; no action shows it again. secret_remove. store: what workflows keep, under keys starting with `key`; store_set a `key` to `value`; store_delete. signal: wake a wait with `value`, addressed by `runId` and `wait`, or by `workflow` and `channel`; answers a question as `{choice, reason?}`. withdraw: end the question `wait` of `runId` unanswered, with an optional `reason`; its run goes on as if the question timed out. resume: run a paused run's failed step again. cancel.",
  parameters: Schema.Struct({
    action: Schema.Literals([
      ...WORKFLOW_READ_ACTIONS,
      "hooks",
      "deliveries",
      "secret_set",
      "secret_remove",
      "start",
      "signal",
      "resume",
      "cancel",
      "withdraw",
      "store_set",
      "store_delete",
    ]),
    workflow: Schema.optional(TrimmedNonEmptyString),
    input: Schema.optional(Schema.Json),
    idempotencyKey: Schema.optional(TrimmedNonEmptyString),
    runId: Schema.optional(TrimmedNonEmptyString),
    status: Schema.optional(WorkflowRunStatus),
    tag: Schema.optional(ExactName),
    subject: Schema.optional(ExactName),
    kind: Schema.optional(ExactName),
    wait: Schema.optional(ExactName),
    key: Schema.optional(ExactName),
    channel: Schema.optional(ExactName),
    value: Schema.optional(Schema.Json),
    signalId: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description: "Reuse it to retry the same signal. A new signal gets a new id.",
      }),
    ),
    threadId: Schema.optional(
      TrimmedNonEmptyString.annotate({
        description:
          "The T3 thread whose agent asks for this start, signal or withdraw. An agent answers and withdraws no question, and starts no loop of workflows.",
      }),
    ),
    reason: Schema.optional(Schema.String),
    hook: Schema.optional(ExactName),
    deliveryId: Schema.optional(TrimmedNonEmptyString),
    secretName: Schema.optional(WorkflowSecretName),
    before: Schema.optional(TrimmedNonEmptyString),
    limit: Schema.optional(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  success: Schema.Struct({
    run: Schema.optional(WorkflowRun),
    steps: Schema.optional(Schema.Array(WorkflowStep)),
    runs: Schema.optional(Schema.Array(WorkflowRun)),
    more: Schema.optional(Schema.Boolean),
    questions: Schema.optional(Schema.Array(Workflows.WorkflowQuestion)),
    hooks: Schema.optional(Schema.Array(WorkflowHook)),
    deliveries: Schema.optional(Schema.Array(WorkflowHookDelivery)),
    request: Schema.optional(WorkflowHookRequest),
    secretIsSet: Schema.optional(Schema.Boolean),
    entries: Schema.optional(
      Schema.Array(Schema.Struct({ key: Schema.String, value: Schema.Json })),
    ),
    delivery: Schema.optional(Schema.Literals(["delivered", "buffered"])),
    alreadyDelivered: Schema.optional(Schema.Boolean),
    withdrawal: Schema.optional(Schema.Literals(["withdrawn", "not_open"])),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Workflows.Workflows,
    WorkflowHooks.WorkflowHooks,
    ThreadManagementService.ThreadManagementService,
    SecureRandom.SecureRandom,
  ],
})
  .annotate(Tool.Title, "Workflow runs")
  .annotate(Tool.Destructive, true)
  // Outside clients and the CLI drive workflows. An agent in a thread has `t3_workflow_runs`,
  // which is smaller and leaves out what could hold a secret.
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromThreads);

export const WorkflowToolkit = Toolkit.make(WorkflowTool);

const ThreadRun = Schema.Struct({
  runId: Schema.String,
  workflow: Schema.String,
  title: Schema.String,
  status: WorkflowRunStatus,
  detail: Schema.optional(Schema.String),
  parentRunId: Schema.optional(Schema.String),
  startedAt: Schema.String,
});

const ThreadWorkflowTool = Tool.make("t3_workflow_runs", {
  description:
    "Durable T3 workflow runs (not your native Workflow tool). list: workflows and newest runs. read `runId`. start `workflow` with `input`. signal: wake a wait with `value`, by `runId` and `wait` or `workflow` and `channel`. Only the user answers a run's question.",
  parameters: Schema.Struct({
    action: Schema.Literals(["list", "read", "start", "signal"]),
    workflow: Schema.optional(Schema.String),
    input: Schema.optional(Schema.Record(Schema.String, Schema.Json)),
    runId: Schema.optional(Schema.String),
    wait: Schema.optional(Schema.String),
    channel: Schema.optional(Schema.String),
    value: Schema.optional(Schema.Json),
  }),
  success: Schema.Struct({
    workflows: Schema.optional(
      Schema.Array(Schema.Struct({ name: Schema.String, triggers: Schema.Array(Schema.String) })),
    ),
    runs: Schema.optional(Schema.Array(ThreadRun)),
    run: Schema.optional(ThreadRun),
    result: Schema.optional(Schema.Json),
    /** The newest steps, with how many came before them. */
    steps: Schema.optional(
      Schema.Array(
        Schema.Struct({
          name: Schema.String,
          kind: Schema.String,
          status: Schema.String,
          detail: Schema.optional(Schema.String),
          threadId: Schema.optional(Schema.String),
        }),
      ),
    ),
    earlierSteps: Schema.optional(Schema.Number),
    questions: Schema.optional(
      Schema.Array(Schema.Struct({ name: Schema.String, title: Schema.String })),
    ),
    delivery: Schema.optional(Schema.Literals(["delivered", "buffered", "already_delivered"])),
  }),
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Workflows.Workflows,
    ThreadManagementService.ThreadManagementService,
    Digest.Digest,
  ],
})
  .annotate(Tool.Title, "Workflow runs")
  .annotate(Tool.Destructive, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.threadsWhileWorkflowsOn);

export const ThreadWorkflowToolkit = Toolkit.make(ThreadWorkflowTool);
