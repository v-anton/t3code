import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { WorkflowHook, WorkflowRun } from "@t3tools/contracts/workflow";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";

import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../../../persistence/Sqlite.ts";
import * as WorkflowHooks from "../../../workflows/WorkflowHooks.ts";
import * as Workflows from "../../../workflows/Workflows.ts";
import { layerWorkflowHooks } from "../../../../testkit/WorkflowHooksHarness.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkflowHandlers from "./handlers.ts";
import { ThreadWorkflowToolkit, WorkflowToolkit } from "./tools.ts";

const fullAccess = { sessionId: "session-1", label: "t3 CLI", access: "full-access" } as const;
const supervised = { sessionId: "session-2", label: "Bot", access: "approval-required" } as const;

const layerHooks = layerWorkflowHooks.pipe(
  Layer.provide(SqlitePersistence.layerMemory),
  Layer.provide(NodeServices.layer),
);

const handlersWith = (
  workflows: Partial<Workflows.Workflows["Service"]>,
  scope: Partial<McpInvocationContext.McpInvocationScope> = {},
) =>
  McpToolAccess.HandlersLayer.layer(WorkflowHandlers.layer).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        NodeCrypto.layer,
        McpToolAccessTestkit.liveThreadsLayer,
        layerHooks,
        Layer.succeed(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:workflow"),
          requestNamespace: "client:workflow",
          thread: undefined,
          client: fullAccess,
          capabilities: new Set(["orchestration" as const]),
          issuedAt: 0,
          ...scope,
        }),
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
      ),
    ),
  );

const agentThread = {
  threadId: ThreadId.make("thread:triage"),
  providerSessionId: "provider:triage",
  providerInstanceId: ProviderInstanceId.make("codex"),
};
const clientInfo = { name: "workflow-test", version: "1" };
const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo,
  initializePayload: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo },
  getClient: Effect.die("unused"),
});

type WorkflowCallInput = { readonly [key: string]: Schema.Json };

const makeRun = (runId: string): WorkflowRun => ({
  runId,
  workflow: "review",
  version: 1,
  title: runId,
  status: "completed",
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: "2026-11-20T00:00:00.000Z",
  updatedAt: "2026-11-20T00:00:00.000Z",
  endedAt: "2026-11-20T00:00:00.000Z",
});

const emptyRun = { run: makeRun("run-1"), steps: [], references: [], questions: [] };
const call = (input: WorkflowCallInput) =>
  Effect.gen(function* () {
    const toolkit = yield* WorkflowToolkit;
    return yield* toolkit.handle("t3_workflow", input).pipe(
      Stream.unwrap,
      Stream.runCollect,
      Effect.map((parts) => parts.at(-1)?.result),
    );
  });

const changes: ReadonlyArray<WorkflowCallInput> = [
  { action: "start", workflow: "release", idempotencyKey: "trial" },
  { action: "signal", runId: "run-1", wait: "review", value: { choice: "yes" } },
  { action: "resume", runId: "run-1" },
  { action: "cancel", runId: "run-1" },
  { action: "withdraw", runId: "run-1", wait: "review" },
  { action: "store_set", key: "switch", value: true },
  { action: "store_delete", key: "switch" },
  { action: "deliveries" },
  { action: "secret_set", secretName: "github", value: "hunter2" },
  { action: "secret_remove", secretName: "github" },
];

it.effect("a caller below the broadest mode reads runs but does not start or change them", () =>
  Effect.gen(function* () {
    const reached: Array<string> = [];
    const reach = (name: string) => () => Effect.sync(() => void reached.push(name));
    const results = yield* Effect.forEach(
      [...changes, { action: "list" as const }, { action: "questions" as const }],
      call,
    ).pipe(
      Effect.provide(
        handlersWith(
          {
            start: () => Effect.sync(() => (reached.push("start"), { runId: "run-1" })),
            signal: () => Effect.sync(() => (reached.push("signal"), "delivered" as const)),
            resume: reach("resume"),
            cancel: reach("cancel"),
            withdraw: () => Effect.sync(() => (reached.push("withdraw"), "withdrawn" as const)),
            storeSet: reach("storeSet"),
            storeDelete: reach("storeDelete"),
            list: () => Effect.succeed([]),
            questions: Effect.succeed([]),
          },
          { client: supervised },
        ),
      ),
    );
    for (const result of results.slice(0, changes.length)) {
      expect(result).toMatchObject({ code: "capability_denied" });
    }
    expect(reached).toEqual([]);
    expect(results.slice(changes.length)).toEqual([{ runs: [] }, { questions: [] }]);
  }),
);

it.effect("hook paths go only to a caller at the broadest mode", () =>
  Effect.gen(function* () {
    const hooks: ReadonlyArray<WorkflowHook> = [
      { workflow: "release", name: "push", path: "/api/hooks/wf-release.push/token" },
    ];
    const read = (client: McpInvocationContext.McpClientCaller) =>
      call({ action: "hooks" }).pipe(
        Effect.provide(handlersWith({ hooks: Effect.succeed(hooks) }, { client })),
      );
    expect(yield* read(fullAccess)).toEqual({ hooks });
    const refused = yield* read(supervised);
    expect(refused).toMatchObject({ code: "capability_denied" });
    expect(JSON.stringify(refused)).not.toContain("token");
  }),
);

it.effect("a signing secret is kept by its name and no answer holds it", () =>
  Effect.gen(function* () {
    const hooks = yield* WorkflowHooks.WorkflowHooks;
    const secret = { action: "secret_set", secretName: "github" };
    expect(yield* call({ ...secret, value: "hunter2\n" })).toEqual({ secretIsSet: true });
    expect(yield* hooks.secret("github")).toBe("hunter2");
    const refused = yield* call({ ...secret, value: { typed: "hunter3" } });
    expect(refused).toMatchObject({ code: "invalid_request" });
    expect(JSON.stringify(refused)).not.toContain("hunter3");
    expect(yield* call({ ...secret, action: "secret_remove" })).toEqual({ secretIsSet: false });
    expect(yield* hooks.secret("github")).toBeNull();
  }).pipe(Effect.provide(handlersWith({}))),
);

it.effect("under an administrator's ceiling, a caller at the ceiling starts runs", () =>
  Effect.gen(function* () {
    const start: WorkflowCallInput = {
      action: "start",
      workflow: "release",
      idempotencyKey: "trial",
    };
    const started: Array<string> = [];
    const workflows = {
      start: (name: string) => Effect.sync(() => (started.push(name), { runId: "run-1" })),
      get: () => Effect.succeed(emptyRun),
    };
    const narrowedTo = (runtimeMode: "auto" | "approval-required") => ({
      runtimeModeCeiling: "auto" as const,
      client: { ...fullAccess, narrowedTo: { runtimeMode, interactionMode: "default" as const } },
    });
    expect(
      yield* call(start).pipe(Effect.provide(handlersWith(workflows, narrowedTo("auto")))),
    ).toEqual(emptyRun);
    expect(started).toEqual(["release"]);
    expect(
      yield* call(start).pipe(
        Effect.provide(handlersWith(workflows, narrowedTo("approval-required"))),
      ),
    ).toMatchObject({ code: "capability_denied" });
    expect(started).toEqual(["release"]);
  }),
);

it.effect(
  "the server refuses a thread's call, so no answer sent through the tool lacks a client",
  () =>
    Effect.gen(function* () {
      const named: Array<string | undefined> = [];
      const scope: McpInvocationContext.McpInvocationScope = {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "client:workflow",
        thread: undefined,
        client: fullAccess,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
      };
      const result = yield* Effect.gen(function* () {
        const server = yield* McpServer.McpServer;
        const answer = (invocation: McpInvocationContext.McpInvocationScope) =>
          server
            .callTool({
              name: "t3_workflow",
              arguments: {
                action: "signal",
                runId: "run-1",
                wait: "review",
                value: { choice: "Yes" },
              },
            })
            .pipe(
              Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
              Effect.provideService(McpSchema.McpServerClient, mcpClient),
            );
        // A full-access thread with every capability, and with or without a client beside it.
        const refusals = yield* Effect.forEach(
          [
            { ...scope, client: undefined, thread: agentThread },
            { ...scope, thread: agentThread },
          ],
          (invocation) => answer(invocation).pipe(Effect.flip),
        );
        const sent = yield* answer(scope);
        return { refusals: refusals.map((error) => error.message), sent: sent.isError };
      }).pipe(
        Effect.provide(
          McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer).pipe(
            Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
            Layer.provide(NodeCrypto.layer),
            Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
            Layer.provide(layerHooks),
            Layer.provide(
              Layer.succeed(
                Workflows.Workflows,
                Workflows.Workflows.of({
                  ...Workflows.disabled,
                  signal: (_address, _value, options) =>
                    Effect.sync(() => (named.push(options.answeredBy), "delivered" as const)),
                }),
              ),
            ),
          ),
        ),
      );
      expect(result.refusals).toEqual([
        "Tool 't3_workflow' not found",
        "Tool 't3_workflow' not found",
      ]);
      expect(result.sent).toBe(false);
      expect(named).toEqual(["t3 CLI"]);
    }),
);

it.effect("a client that names the thread it acts for is held to what that thread may do", () =>
  Effect.gen(function* () {
    const held: Array<string | undefined> = [];
    const workflows: Partial<Workflows.Workflows["Service"]> = {
      start: (_name, _input, { fromThread }) =>
        Effect.sync(() => (held.push(fromThread), { runId: "run-1" })),
      signal: (_address, _value, { fromThread }) =>
        Effect.sync(() => (held.push(fromThread), "delivered" as const)),
      withdraw: (_runId, _name, { fromThread }) =>
        Effect.sync(() => (held.push(fromThread), "withdrawn" as const)),
      resume: (_runId, by) => Effect.sync(() => void held.push(by?.fromThread)),
      cancel: (_runId, _reason, by) => Effect.sync(() => void held.push(by?.fromThread)),
      get: () => Effect.succeed(emptyRun),
    };
    const acts = changes.filter(({ action }) =>
      ["start", "signal", "withdraw", "resume", "cancel"].includes(String(action)),
    );
    yield* Effect.forEach(acts, (input) => call({ ...input, threadId: "thread:triage" })).pipe(
      Effect.provide(handlersWith(workflows)),
    );
    expect(held).toEqual(Array(5).fill("thread:triage"));
  }),
);

it.effect("a paged list asks for one run more than its limit to say whether more follow", () =>
  Effect.gen(function* () {
    const asked: Array<unknown> = [];
    const runs = ["r1", "r2", "r3"].map(makeRun);
    const workflows = {
      list: (filter?: { readonly limit?: number }) =>
        Effect.sync(() => (asked.push(filter), runs.slice(0, filter?.limit))),
    };
    const listed = (input: WorkflowCallInput) =>
      call({ action: "list", ...input }).pipe(Effect.provide(handlersWith(workflows)));
    expect(yield* listed({ limit: 2 })).toEqual({ runs: runs.slice(0, 2), more: true });
    expect(yield* listed({ limit: 3, before: "r0" })).toEqual({ runs, more: false });
    expect(yield* listed({})).toEqual({ runs });
    expect(asked).toEqual([{ limit: 3 }, { limit: 4, before: "r0" }, {}]);
  }),
);

interface ThreadCall {
  readonly tool?: string;
  readonly modes?: Parameters<typeof McpToolAccessTestkit.liveThreadShell>[1];
  readonly scope?: Partial<McpInvocationContext.McpInvocationScope>;
}
const serverFor = Effect.fnUntraced(function* (workflows: Partial<Workflows.Workflows["Service"]>) {
  let modes: ThreadCall["modes"];
  const context = yield* Layer.build(
    Layer.mergeAll(
      McpHttpServer.toolkitRegistration(WorkflowToolkit, WorkflowHandlers.layer),
      McpHttpServer.toolkitRegistration(ThreadWorkflowToolkit, WorkflowHandlers.layerThread),
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(layerHooks),
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              getThreadShell: (threadId) =>
                Effect.sync(() => McpToolAccessTestkit.liveThreadShell(threadId, modes)),
            }),
          ),
        ).pipe(Layer.provide(McpToolAccessTestkit.liveThreadsLayer)),
      ),
      Layer.provide(
        Layer.succeed(
          Workflows.Workflows,
          Workflows.Workflows.of({ ...Workflows.disabled, ...workflows }),
        ),
      ),
    ),
  );
  const server = Context.get(context, McpServer.McpServer);
  return (input: WorkflowCallInput, as: ThreadCall = {}) =>
    Effect.suspend(() => {
      modes = as.modes;
      return server.callTool({ name: as.tool ?? "t3_workflow_runs", arguments: input });
    }).pipe(
      Effect.map(({ isError, structuredContent, content }) => ({
        isError,
        answer: isError ? content : structuredContent,
      })),
      Effect.catch((error) => Effect.succeed({ isError: true, answer: error.message })),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("environment:workflow"),
        requestNamespace: "provider:triage",
        thread: agentThread,
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
        workflows: true,
        ...as.scope,
      }),
      Effect.provideService(McpSchema.McpServerClient, mcpClient),
    );
});

const start: WorkflowCallInput = { action: "start", workflow: "release", input: { tag: "v1" } };
const signal: WorkflowCallInput = { action: "signal", runId: "run-1", wait: "go", value: true };

it.effect("a thread reads runs in every mode, and starts and signals only in the broadest", () =>
  Effect.gen(function* () {
    const sent: Array<readonly [string, unknown]> = [];
    const callAsThread = yield* serverFor({
      get: () => Effect.succeed(emptyRun),
      start: (_name, _input, options) =>
        Effect.sync(() => (sent.push([options.idempotencyKey, options.fromThread]), emptyRun.run)),
      signal: (_address, _value, options) =>
        Effect.sync(() => (sent.push([options.id, options.fromThread]), "delivered" as const)),
    });
    for (const modes of [
      { runtimeMode: "approval-required" },
      { runtimeMode: "auto-accept-edits" },
      { runtimeMode: "auto" },
      { interactionMode: "plan" },
    ] as const) {
      const results = yield* Effect.forEach(
        [{ action: "list" }, { action: "read", runId: "run-1" }, start, signal],
        (input) => callAsThread(input, { modes }),
      );
      expect(results.map(({ isError }) => isError)).toEqual([false, false, true, true]);
      for (const refused of results.slice(2)) {
        expect(JSON.stringify(refused)).toContain("Only a caller with full-access/default access");
      }
    }
    expect(sent).toEqual([]);

    for (const input of [start, start, signal, signal, { ...signal, value: false }]) {
      expect(yield* callAsThread(input)).toMatchObject({ isError: false });
    }
    const [first, again, woke, wokeAgain, other] = sent.map(([key]) => key);
    expect([again, wokeAgain]).toEqual([first, woke]);
    expect(other).not.toBe(woke);
    expect(new Set(sent.map(([, fromThread]) => fromThread))).toEqual(
      new Set([agentThread.threadId]),
    );
  }),
);

it.effect("a thread is shown no hook, stored value or step result, and only its own tool", () =>
  Effect.gen(function* () {
    const secret = "/api/hooks/wf-release.push/SECRET-TOKEN";
    const callAsThread = yield* serverFor({
      registered: Effect.succeed([{ name: "release", version: 1, triggers: ["webhook push"] }]),
      list: () => Effect.succeed([{ ...makeRun("run-1"), title: `Push to ${secret}` }]),
      get: () =>
        Effect.succeed({
          ...emptyRun,
          run: { ...makeRun("run-1"), detail: `called ${secret}`, result: { hook: secret } },
          steps: [
            {
              name: "read the key",
              kind: "step",
              status: "completed",
              attempts: 1,
              detail: null,
              threadId: null,
              environmentId: null,
              result: { stored: "SECRET-VALUE" },
              said: "SECRET-VALUE",
              startedAt: "2026-11-20T00:00:00.000Z",
              endedAt: null,
            },
          ],
        }),
      start: () => Effect.succeed({ runId: "run-1" }),
      hooks: Effect.succeed([{ workflow: "release", name: "push", path: secret }]),
      stored: () => Effect.succeed([{ key: "k", value: "SECRET-VALUE" }]),
    });
    const seen = yield* Effect.forEach(
      [{ action: "list" }, { action: "read", runId: "run-1" }, start],
      (input) => callAsThread(input),
    );
    expect(seen.map(({ isError }) => isError)).toEqual([false, false, false]);
    expect(seen[0]?.answer).toMatchObject({ workflows: [{ name: "release" }] });
    expect(seen[1]?.answer).toMatchObject({ steps: [{ name: "read the key" }] });

    const actions = ["hooks", "store", "questions", "withdraw", "resume", "cancel", "store_set"];
    for (const action of actions) {
      const refused = yield* callAsThread({ action, runId: "run-1", key: "k" });
      expect(refused.isError, action).toBe(true);
      seen.push(refused);
    }
    expect(JSON.stringify(seen)).not.toContain("SECRET");

    const hidden = (tool: string) => ({ isError: true, answer: `Tool '${tool}' not found` });
    const list = { action: "list" };
    expect(yield* callAsThread(list, { tool: "t3_workflow" })).toEqual(hidden("t3_workflow"));
    for (const scope of [{ workflows: false }, { thread: undefined, client: fullAccess }]) {
      expect(yield* callAsThread(list, { scope })).toEqual(hidden("t3_workflow_runs"));
    }
  }),
);
