import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  CAPABILITY_PROFILES_MAX,
  type CapabilityProfile,
} from "@t3tools/contracts/capabilityProfile";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { ServerSettingsError } from "@t3tools/contracts/settings";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as McpServer from "effect/ai/McpServer";

import * as PersistenceFixtures from "../../testkit/PersistenceFixtures.ts";
import * as ToolServices from "../../testkit/ToolServices.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import type * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";

type JsonSchema = Readonly<Record<string, unknown>>;
type Arguments = Readonly<Record<string, unknown>>;

const sampleOf = (schema: JsonSchema, full: boolean, name: string, root: JsonSchema): unknown => {
  const nested = (inner: unknown, as = name) => sampleOf(inner as JsonSchema, full, as, root);
  if (typeof schema.$ref === "string") {
    return nested((root.$defs as JsonSchema)[schema.$ref.split("/").at(-1)!]);
  }
  if (Array.isArray(schema.enum)) return schema.enum[0];
  const variants = schema.anyOf ?? schema.oneOf ?? schema.allOf;
  if (Array.isArray(variants)) return nested(variants[0]);
  switch (schema.type) {
    case "object":
      return Object.fromEntries(
        Object.entries((schema.properties ?? {}) as JsonSchema)
          .filter(([key]) => full || ((schema.required ?? []) as Array<string>).includes(key))
          .map(([key, property]) => [key, nested(property, key)]),
      );
    case "array":
      return full || schema.minItems !== undefined ? [nested(schema.items)] : [];
    case "integer":
    case "number":
      return Math.max(1, Number(schema.minimum ?? 1));
    case "boolean":
      return true;
    default:
      return name === "mimeType" ? "image/png" : "xx";
  }
};

const samplesOf = (schema: JsonSchema, callerThreadId: ThreadId): ReadonlyArray<Arguments> => {
  const properties = Object.entries((schema.properties ?? {}) as Record<string, JsonSchema>);
  const minimal = sampleOf(schema, false, "", schema) as Arguments;
  const full = sampleOf(schema, true, "", schema) as Arguments;
  const samples = [
    minimal,
    full,
    ...properties.flatMap(([name, { enum: values }]) =>
      Array.isArray(values)
        ? values.flatMap((value) => [minimal, full].map((base) => ({ ...base, [name]: value })))
        : [{ ...minimal, [name]: full[name] }],
    ),
  ];
  return [
    ...samples,
    ...samples.flatMap((sample) =>
      "threadId" in sample ? [{ ...sample, threadId: callerThreadId }] : [],
    ),
  ];
};

const instanceId = ProviderInstanceId.make("codex");
const SCRATCH_PROJECT_ID = ProjectId.make("project:scratch");

const PROFILES = {
  reviewer: {
    profiles: [{ preset: "reviewer" }],
    all: ["t3_thread_read", "pull_request_read", "t3_submit_output"],
    some: ["t3_thread_configure", "t3_queue", "t3_thread_send"],
    none: ["delegate_task", "preview_open", "pull_request_create"],
  },
  implementer: {
    profiles: [{ preset: "implementer" }],
    all: ["delegate_task", "t3_thread_launch", "preview_open", "preview_act"],
    some: [],
    none: ["pull_request_create", "create_issue", "schedule_task", "t3_mcp_server_update"],
  },
  "deployer kept to its workspace": {
    profiles: [{ preset: "deployer", paths: "workspace" }],
    all: ["create_issue"],
    some: ["preview_act", "pull_request_create"],
    none: ["schedule_task", "t3_project_create", "t3_environment_preferences_update"],
  },
  "a tool and a toolkit": {
    profiles: [{ allow: ["t3_queue", "issues", "schedule_task"], deny: ["set_issue_state"] }],
    all: ["t3_queue", "create_issue", "t3_submit_output"],
    some: [],
    none: ["set_issue_state", "t3_thread_read", "pull_request_read", "schedule_task"],
  },
} as const satisfies Record<
  string,
  {
    readonly profiles: ReadonlyArray<CapabilityProfile>;
    readonly all: ReadonlyArray<string>;
    readonly some: ReadonlyArray<string>;
    readonly none: ReadonlyArray<string>;
  }
>;

const ALLOWED_TO_REVIEWER_BUT_NOT_READ_ONLY = {
  preview_snapshot: "save=true writes a PNG to T3's own folder; the page is only read",
  task_status: "marks the caller's own task result as delivered",
  request_secret: "asks the user, who can decline",
  t3_thread_read: "marks a child's result as delivered to the caller",
  t3_thread_handoff: "asks the user to move the calling thread, which keeps its profile",
  t3_attachment_prepare_upload: "holds a file for the caller's own next message",
  t3_attachment_discard: "drops a file the caller prepared",
};

const SERVED_BUT_NOT_LISTED_TO_A_THREAD = {
  t3_thread_force_stop: "for outside clients",
  t3_workflow: "for outside clients",
  t3_thread_import: "for linked environments",
  tool_search: "for a session with a deferred list, which each check below also opens",
  tool_call: "as tool_search",
};

const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface Reply {
  readonly result?: {
    readonly tools?: ReadonlyArray<{
      readonly name: string;
      readonly inputSchema: JsonSchema;
      readonly annotations?: { readonly readOnlyHint?: boolean };
    }>;
    readonly structuredContent?: Record<string, unknown>;
    readonly content?: ReadonlyArray<{ readonly text?: string }>;
  };
  readonly error?: { readonly code: number; readonly message: string };
}

const layerUnreachableThreads = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.map(ThreadManagement.ThreadManagementService, (real) =>
    ThreadManagement.ThreadManagementService.of({
      ...real,
      getThreadShell: () => Effect.die("handlers are out of reach here"),
    }),
  ),
);

const layerLiveThreads = Layer.effect(
  ThreadManagement.ThreadManagementService,
  Effect.map(ThreadManagement.ThreadManagementService, (real) =>
    ThreadManagement.ThreadManagementService.of({
      ...real,
      getThreadShell: (threadId) =>
        Effect.map(
          real.getThreadShell(threadId),
          (shell) => shell && { ...shell, activeRunId: RunId.make("run:live") },
        ),
    }),
  ),
);

const layerEveryProjectOnForge = Layer.effect(
  PullRequestService.PullRequestService,
  Effect.map(PullRequestService.PullRequestService, (real) =>
    PullRequestService.PullRequestService.of({
      ...real,
      servesProject: () => Effect.succeed(true),
    }),
  ),
);

const SEEDED_AT = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");

const seedThread = (
  threadId: ThreadId,
  capabilityProfiles: ReadonlyArray<CapabilityProfile>,
  over: Partial<OrchestrationV2AppThread> = {},
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`created:${threadId}`),
      type: "thread.created",
      threadId,
      occurredAt: SEEDED_AT,
      payload: {
        ...McpToolAccessTestkit.idleThreadProjection(McpToolAccessTestkit.liveThreadShell(threadId))
          .thread,
        capabilityProfiles,
        ...over,
      },
    }),
  );

const seedRun = (
  threadId: ThreadId,
  over: Partial<OrchestrationV2Run> = {},
  runId = RunId.make(`run:${threadId}`),
) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply(
      PersistenceFixtures.runEvent(
        runId,
        "run.created",
        PersistenceFixtures.makeRun(threadId, runId, SEEDED_AT, { status: "running", ...over }),
      ),
    ),
  );

/** A child task of a thread, as `delegate_task` leaves it. */
const seedTask = (threadId: ThreadId, childThreadId: ThreadId) =>
  Effect.flatMap(ProjectionStore.ProjectionStoreV2, (projections) =>
    projections.apply({
      id: EventId.make(`task:${childThreadId}`),
      type: "subagent.updated",
      threadId,
      occurredAt: SEEDED_AT,
      payload: {
        id: NodeId.make(`node:${childThreadId}`),
        threadId,
        runId: null,
        parentNodeId: NodeId.make(`node:${threadId}`),
        origin: "app_owned",
        createdBy: "agent",
        driver: ProviderDriverKind.make("codex"),
        providerInstanceId: instanceId,
        providerThreadId: null,
        childThreadId,
        nativeTaskRef: null,
        prompt: "Look",
        title: null,
        model: "gpt-5",
        status: "running",
        result: null,
        startedAt: null,
        completedAt: null,
        updatedAt: SEEDED_AT,
      },
    }),
  );

const openSession = Effect.fnUntraced(function* (
  services: Context.Context<McpSessionRegistry.McpSessionRegistry>,
  threadId: ThreadId,
  {
    exposure,
    providerInstanceId = instanceId,
    authorization,
  }: {
    readonly exposure?: string;
    readonly providerInstanceId?: ProviderInstanceId;
    readonly authorization?: string;
  } = {},
) {
  const registry = Context.get(services, McpSessionRegistry.McpSessionRegistry);
  const httpClient = yield* HttpClient.HttpClient;
  const { config } = yield* registry.issue({
    threadId,
    providerInstanceId,
    capabilities: new Set(["preview", "device", "background-wait"]),
  });
  const headers: Record<string, string> = {
    accept: "application/json, text/event-stream",
    authorization: authorization ?? config.t3.authorizationHeader,
    ...(exposure === undefined ? {} : { "t3-tool-exposure": exposure }),
  };
  const post = (method: string, params: object) =>
    httpClient.post("/mcp", {
      headers,
      body: HttpBody.text(
        encodeJson({ jsonrpc: "2.0", id: 1, method, params }),
        "application/json",
      ),
    });
  const initialized = yield* post("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "matrix", version: "1" },
  });
  headers["mcp-session-id"] = initialized.headers["mcp-session-id"]!;
  headers["mcp-protocol-version"] = "2025-06-18";
  const rpc = (method: string, params: object) =>
    post(method, params).pipe(
      Effect.flatMap((response) => response.text),
      Effect.map((text) => {
        const messages = text
          .split("\n")
          .filter((line) => line.startsWith("data: ") || line.startsWith("{"))
          .map((line) => decodeJson(line.replace(/^data: /u, "")) as Reply & { id?: number });
        return messages.find((message) => message.id === 1) as Reply;
      }),
    );
  return {
    requestNamespace: config.t3.providerSessionId,
    listed: Effect.map(
      rpc("tools/list", {}),
      ({ result }) => new Map(result!.tools!.map((tool) => [tool.name, tool] as const)),
    ),
    call: (name: string, args: object) => rpc("tools/call", { name, arguments: args }),
  };
});

const textOf = ({ result, error }: Reply) =>
  error?.message ?? (result?.content ?? []).map(({ text }) => text ?? "").join("");
const INVALID_PARAMS = -32602;
const refusedByProfile = (reply: Reply) => textOf(reply).includes("T3 tool profile");

const OUTSIDE_CLIENT: Omit<McpInvocationContext.McpInvocationScope, "environmentId"> = {
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Claude Code", access: "full-access" },
  capabilities: new Set(["orchestration", "worktree", "pull-requests"]),
  issuedAt: 0,
};

const LINKED_CLIENTS: Record<string, Pick<typeof OUTSIDE_CLIENT, "client">> = {
  "Bearer linked": {
    client: { sessionId: "link", label: "Box", access: "full-access", linked: true },
  },
  "Bearer limited link": {
    client: { sessionId: "limited", label: "Box", access: "auto", linked: true },
  },
};

const serveTools = Effect.fnUntraced(function* (
  overSettings: Partial<ServerSettings.ServerSettingsService["Service"]> = {},
  layerThreads: typeof layerUnreachableThreads = layerUnreachableThreads,
) {
  const services = yield* Layer.build(
    McpSessionRegistry.layer.pipe(Layer.provideMerge(ToolServices.layerToolServices)),
  );
  const settings = Context.get(services, ServerSettings.ServerSettingsService);
  yield* settings.updateSettings({
    workflowsEnabled: true,
    threadGroupsEnabled: true,
    agentFeedback: { mode: "on-request" },
  });
  const { environmentId } = yield* Context.get(services, ServerEnvironment.ServerEnvironment)
    .getDescriptor;
  let served: McpServer.McpServer["Service"]["tools"] = [];
  yield* Layer.build(
    HttpRouter.serve(
      McpHttpServer.layerMcpTransport(
        Layer.mergeAll(
          McpHttpServer.layerTools,
          McpHttpServer.layerToolSearch,
          Layer.effectDiscard(
            Effect.map(McpServer.McpServer, ({ tools }) => {
              served = tools;
            }),
          ),
        ),
      ),
      { disableListenLog: true, disableLogger: true },
    ).pipe(
      Layer.provide(Layer.merge(layerThreads, layerEveryProjectOnForge)),
      Layer.provide(
        Layer.succeedContext(
          services.pipe(
            Context.add(ServerSettings.ServerSettingsService, {
              ...settings,
              ...overSettings,
            }),
            Context.add(McpHttpServer.McpClientAuthenticator, {
              authenticate: ({ headers }) =>
                Effect.succeed({
                  ...OUTSIDE_CLIENT,
                  ...LINKED_CLIENTS[headers.authorization ?? ""],
                  environmentId,
                }),
            }),
            Context.add(ManagedProjectFolders.ManagedProjectFolders, {
              ...Context.get(services, ManagedProjectFolders.ManagedProjectFolders),
              isScratchProject: (projectId) => Effect.succeed(projectId === SCRATCH_PROJECT_ID),
            }),
          ),
        ),
      ),
    ),
  );
  return { services, served };
});

it.live("a profile decides the same in lists, search, calls, tool_call and dry runs", () =>
  Effect.gen(function* () {
    const { services, served } = yield* serveTools();
    const sessionUnder = Effect.fnUntraced(function* (
      label: string,
      profiles: ReadonlyArray<CapabilityProfile>,
    ) {
      const threadId = ThreadId.make(`thread:${label.replaceAll(" ", "-")}`);
      yield* seedThread(threadId, profiles).pipe(Effect.provide(services));
      const direct = yield* openSession(services, threadId);
      const proxying = yield* openSession(services, threadId, { exposure: "deferred-proxy" });
      return { threadId, direct, proxying, listed: yield* direct.listed };
    });

    const { listed: everyTool } = yield* sessionUnder("no profile", []);
    expect(served.map(({ tool }) => tool.name).filter((name) => !everyTool.has(name))).toEqual(
      Object.keys(SERVED_BUT_NOT_LISTED_TO_A_THREAD),
    );
    const disagreements: Array<string> = [];
    const reviewerDiffersFromHint: Array<string> = [];
    for (const [label, { profiles, ...expected }] of Object.entries(PROFILES)) {
      const { threadId, direct, proxying, listed } = yield* sessionUnder(label, profiles);
      for (const [name, { annotations, inputSchema }] of everyTool) {
        const note = (what: string) => disagreements.push(`${label} / ${name}: ${what}`);
        const offered = listed.has(name);
        const found = textOf(yield* proxying.call("tool_search", { query: name }));
        if (found.includes(`"name":"${name}"`) !== offered)
          note(`listed ${offered}, search differs`);
        const malformed = yield* proxying.call("tool_call", { name, arguments: { "": true } });
        if (!offered && textOf(malformed).includes("Expected inputSchema")) {
          note("not listed, but tool_call shows its schema");
        }

        const refusals = yield* Effect.forEach(
          samplesOf(inputSchema, threadId),
          Effect.fnUntraced(function* (args) {
            const called = yield* direct.call(name, args);
            if (called.error?.code === INVALID_PARAMS) return [];
            const refused = refusedByProfile(called);
            const proxied = yield* proxying.call("tool_call", { name, arguments: args });
            if (refusedByProfile(proxied) !== refused)
              note(`refused ${refused}, tool_call differs`);
            const checked = yield* direct.call("t3_tool_check", { tool: name, arguments: args });
            if (refusedByProfile(checked) !== refused) {
              note(`refused ${refused}, but its dry run says ${textOf(checked)}`);
            }
            return [refused];
          }),
          { concurrency: 8 },
        ).pipe(Effect.map((results) => results.flat()));
        if (refusals.length === 0) note("no sample decodes");
        if (refusals.includes(false) !== offered) note(`listed ${offered}, refused ${refusals}`);
        const passed = !refusals.includes(true)
          ? "all"
          : refusals.includes(false)
            ? "some"
            : "none";
        if (label === "reviewer") {
          if ((annotations?.readOnlyHint === true) !== (passed === "all")) {
            reviewerDiffersFromHint.push(name);
          }
        }
        for (const [amount, names] of Object.entries(expected)) {
          if ((names as ReadonlyArray<string>).includes(name) && amount !== passed) {
            note(`lets ${passed} calls through, not ${amount}`);
          }
        }
      }
    }
    expect(disagreements).toEqual([]);
    expect(reviewerDiffersFromHint).toEqual(Object.keys(ALLOWED_TO_REVIEWER_BUT_NOT_READ_ONLY));
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("a change of profile holds from the next call of a session that is already open", () =>
  Effect.gen(function* () {
    const unreadable = yield* Ref.make<Effect.Effect<boolean, ServerSettingsError>>(
      Effect.succeed(false),
    );
    const { services } = yield* serveTools(
      { hidesCapabilityProfile: Effect.flatten(Ref.get(unreadable)) },
      layerLiveThreads,
    );
    const threads = Context.get(services, ThreadManagement.ThreadManagementService);
    const threadId = ThreadId.make("thread:changing-profile");
    yield* seedThread(threadId, []).pipe(Effect.provide(services));
    const { call, listed } = yield* openSession(services, threadId);
    const delegates = Effect.gen(function* () {
      const refused = refusedByProfile(yield* call("delegate_task", { task: "Look" }));
      expect((yield* listed).has("delegate_task")).toBe(!refused);
      return !refused;
    });
    const setProfiles = (id: string, capabilityProfiles: ReadonlyArray<CapabilityProfile>) =>
      threads.dispatch({
        type: "thread.capability-profiles.set",
        commandId: CommandId.make(id),
        threadId,
        capabilityProfiles: [...capabilityProfiles],
      });

    expect(yield* delegates).toBe(true);
    yield* setProfiles("narrow", [{ preset: "reviewer" }]);
    expect(yield* delegates).toBe(false);
    yield* setProfiles("lift", []);
    expect(yield* delegates).toBe(true);

    yield* seedRun(threadId, { outputSchema: { type: "object" } }).pipe(Effect.provide(services));
    const readFails = new ServerSettingsError({ settingsPath: "s.json", operation: "read-file" });
    for (const state of [Effect.succeed(true), Effect.fail(readFails)]) {
      yield* Ref.set(unreadable, state);
      expect(yield* delegates).toBe(false);
      const reading = yield* call("t3_project_list", {});
      expect(textOf(reading)).toContain("check that T3 Code's settings.json is valid");
      expect(textOf(yield* call("t3_submit_output", { json: "{}" }))).toContain("runId");
    }
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live(
  "a session is under its own provider's profile, and one T3 cannot make out refuses every tool",
  () =>
    Effect.gen(function* () {
      const { services } = yield* serveTools();
      const threadId = ThreadId.make("thread:switched-provider");
      yield* seedThread(threadId, []).pipe(Effect.provide(services));
      const providerInstanceId = ProviderInstanceId.make("claude_reviews");
      const limitProvider = (capabilityProfile: CapabilityProfile) =>
        Context.get(services, ServerSettings.ServerSettingsService).updateSettings({
          providerInstances: {
            [providerInstanceId]: {
              driver: ProviderDriverKind.make("claudeAgent"),
              capabilityProfile,
            },
          },
        });
      yield* limitProvider({ preset: "reviewer" });
      const reads = ["t3_project_list", {}] as const;
      const delegates = ["delegate_task", { task: "Look" }] as const;

      const current = yield* openSession(services, threadId);
      expect(refusedByProfile(yield* current.call(...delegates))).toBe(false);
      const before = yield* openSession(services, threadId, { providerInstanceId });
      expect(refusedByProfile(yield* before.call(...reads))).toBe(false);
      expect(refusedByProfile(yield* before.call(...delegates))).toBe(true);
      yield* limitProvider({ deny: ["renamed_tool"] });
      expect(refusedByProfile(yield* before.call(...reads))).toBe(true);

      const unknown = yield* openSession(services, ThreadId.make("thread:unknown"));
      expect(refusedByProfile(yield* unknown.call(...reads))).toBe(true);
    }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("a dry run sees what a call's arguments would have refused", () =>
  Effect.gen(function* () {
    const { services } = yield* serveTools(undefined, layerLiveThreads);
    const threadId = ThreadId.make("thread:dry-run");
    yield* seedThread(threadId, []).pipe(Effect.provide(services));
    const limitCodex = (capabilityProfile?: CapabilityProfile) =>
      Context.get(services, ServerSettings.ServerSettingsService).updateSettings({
        providerInstances: {
          [instanceId]: {
            driver: ProviderDriverKind.make("codex"),
            ...(capabilityProfile && { capabilityProfile }),
          },
        },
      });
    const { call } = yield* openSession(services, threadId);
    const dryRun = (tool: string, args: Arguments) =>
      Effect.map(
        call("t3_tool_check", { tool, arguments: args }),
        ({ result }) => result?.structuredContent,
      );
    const unknownNames = { capabilityProfile: { deny: ["no_such_tool"] } };
    const unknownKey = { capabilityProfile: { presets: "reviewer" } };
    const there = { task: "Look", target: { environmentId: "environment:box" } };
    const launch = { title: "Look" };

    yield* limitCodex({ preset: "implementer", paths: "workspace" });
    expect(yield* dryRun("t3_thread_launch", launch)).toMatchObject({ verdict: "allowed" });
    for (const [tool, args, decidedBy] of [
      ["t3_thread_launch", { ...launch, projectId: "project:another" }, "workspace_paths"],
      ["t3_thread_launch", { ...launch, scratch: true }, "workspace_paths"],
      ["delegate_task", there, "workspace_paths"],
      [
        "t3_thread_configure",
        { modelSelection: { instanceId: "codex_open", model: "gpt-5" } },
        "tool_profile",
      ],
      ["t3_thread_launch", { ...launch, ...unknownNames }, "arguments"],
      ["delegate_task", { task: "Look", ...unknownNames }, "arguments"],
      ["create_threads", { threads: [unknownNames] }, "arguments"],
      ["create_threads", { threads: [unknownKey] }, "arguments"],
    ] as const) {
      const verdict = yield* dryRun(tool, args);
      expect(verdict, encodeJson([tool, args])).toMatchObject({ verdict: "denied", decidedBy });
      if (decidedBy === "workspace_paths") {
        expect(refusedByProfile(yield* call(tool, args)), encodeJson([tool, args])).toBe(true);
      }
    }

    const inWorktreeId = ThreadId.make("thread:dry-run-worktree");
    const worktreePath = "/a/worktree";
    yield* seedThread(inWorktreeId, [], { worktreePath }).pipe(Effect.provide(services));
    const inWorktree = yield* openSession(services, inWorktreeId);
    const workspaceStrategy = { type: "worktree", baseRef: "main" };
    for (const [args, verdict] of [
      [launch, "denied"],
      [{ ...launch, workspaceStrategy }, "denied"],
      [{ ...launch, workspaceStrategy, message: "Look" }, "allowed"],
    ] as const) {
      const foretold = yield* inWorktree.call("t3_tool_check", {
        tool: "t3_thread_launch",
        arguments: args,
      });
      expect(foretold.result?.structuredContent, encodeJson(args)).toMatchObject({ verdict });
      expect(refusedByProfile(yield* inWorktree.call("t3_thread_launch", args))).toBe(
        verdict === "denied",
      );
    }

    const startedId = ThreadId.make("thread:dry-run-started");
    const launchedFrom = { threadId };
    yield* seedThread(startedId, [], { worktreePath, launchedFrom }).pipe(Effect.provide(services));
    const fork = { action: "fork", threadId: startedId };
    expect(yield* dryRun("t3_thread_transfer", fork)).toMatchObject({
      verdict: "denied",
      decidedBy: "workspace_paths",
    });

    yield* limitCodex({ preset: "implementer" });
    expect(yield* dryRun("delegate_task", there)).toMatchObject({
      verdict: "unknown",
      decidedBy: "linked_environment",
    });

    yield* limitCodex({});
    const threads = Context.get(services, ThreadManagement.ThreadManagementService);
    const setProfiles = (id: ThreadId, capabilityProfiles: Array<CapabilityProfile>) =>
      threads.dispatch({
        type: "thread.capability-profiles.set",
        commandId: CommandId.make(`profiles:${id}:${capabilityProfiles.length}`),
        threadId: id,
        capabilityProfiles,
      });
    yield* setProfiles(threadId, [{ preset: "implementer" }]);
    yield* setProfiles(inWorktreeId, [{ preset: "implementer" }]);
    const openSideChat = (sourceThreadId: ThreadId) => {
      const targetThreadId = ThreadId.make(`side-chat:${sourceThreadId}`);
      return threads
        .dispatch({
          type: "thread.fork",
          commandId: CommandId.make(targetThreadId),
          sourceThreadId,
          targetThreadId,
          sourcePoint: { type: "latest_stable" },
          sideChat: true,
          createdBy: "user",
          creationSource: "web",
        })
        .pipe(Effect.as(targetThreadId));
    };
    const sideChatId = yield* openSideChat(inWorktreeId);
    const archive = { action: "archive", threadId: inWorktreeId };
    expect(yield* dryRun("t3_thread_organize", archive)).toMatchObject({ verdict: "allowed" });
    yield* setProfiles(sideChatId, []);
    yield* seedRun(inWorktreeId).pipe(Effect.provide(services));
    yield* seedTask(inWorktreeId, startedId).pipe(Effect.provide(services));
    yield* setProfiles(startedId, [{ preset: "implementer" }]);
    const stop = { threadId: inWorktreeId, stop: true };
    expect(yield* dryRun("t3_thread_interrupt", stop)).toMatchObject({ verdict: "allowed" });
    yield* setProfiles(startedId, []);
    for (const [session, tool, args] of [
      [call, "t3_thread_organize", archive],
      [call, "t3_thread_organize", { ...archive, action: "unarchive" }],
      [inWorktree.call, "t3_thread_organize", { action: "archive" }],
      [call, "t3_thread_interrupt", stop],
    ] as const) {
      const foretold = yield* session("t3_tool_check", { tool, arguments: args });
      expect(foretold.result?.structuredContent, encodeJson(args)).toMatchObject({
        verdict: "denied",
        decidedBy: "tool_profile",
      });
      expect(refusedByProfile(yield* session(tool, args)), encodeJson(args)).toBe(true);
    }
    const { runs: working } = yield* threads.getThreadRecords(inWorktreeId, ["runs"]);
    expect(working.map(({ status }) => status)).not.toContain("cancelled");

    yield* limitCodex();
    const { id: projectId } = yield* Context.get(services, ProjectService.ProjectService).create({
      commandId: CommandId.make("project:dry-run"),
      projectId: ProjectId.make("project:dry-run"),
      title: "Dry run",
      workspaceRoot: yield* Context.get(services, FileSystem.FileSystem).makeTempDirectoryScoped(),
      defaultModelSelection: { instanceId, model: "gpt-5" },
    });
    const again = { projectId, clientRequestId: "again" };
    const schedule = {
      ...again,
      prompt: "Look",
      schedule: { type: "webhook" },
      freshSession: true,
    };
    const repeating = yield* openSession(services, startedId);
    for (const [tool, args] of [
      ["schedule_task", schedule],
      ["t3_thread_launch", { ...launch, ...again }],
    ] as const) {
      const foretold = Effect.map(
        repeating.call("t3_tool_check", { tool, arguments: args }),
        ({ result }) => result?.structuredContent,
      );
      expect(yield* foretold, tool).toMatchObject({ verdict: "allowed" });
      expect(textOf(yield* repeating.call(tool, args)), tool).toContain(projectId);
      // The user may have widened what the first call made, and the repeat acts on that.
      expect(yield* foretold, tool).toMatchObject({ verdict: "unknown" });
    }
    yield* seedThread(ThreadId.make(`thread:mcp:${repeating.requestNamespace}:again:0`), []).pipe(
      Effect.provide(services),
    );
    yield* threads.dispatch({
      type: "thread.metadata.update",
      commandId: CommandId.make(`command:mcp:${repeating.requestNamespace}:delegate-task:again`),
      threadId: startedId,
      title: "Delegated once",
    });
    for (const [tool, args] of [
      ["create_threads", { threads: [{}] }],
      ["delegate_task", { task: "Look" }],
    ] as const) {
      for (const [clientRequestId, verdict] of [
        ["again", "unknown"],
        ["another", "allowed"],
      ] as const) {
        const foretold = yield* repeating.call("t3_tool_check", {
          tool,
          arguments: { ...args, clientRequestId },
        });
        expect(foretold.result?.structuredContent, tool).toMatchObject({ verdict });
      }
    }

    const plansId = ThreadId.make("thread:dry-run-plans");
    yield* seedThread(plansId, [], { runtimeMode: "auto", interactionMode: "plan" }).pipe(
      Effect.provide(services),
    );
    const linkedId = ThreadId.make("thread:dry-run-linked");
    yield* seedThread(linkedId, [], {
      runtimeMode: "auto",
      linkOrigin: {
        label: "Origin",
        sessionId: "session:origin",
        access: "auto",
      },
    }).pipe(Effect.provide(services));
    const fullId = ThreadId.make("thread:dry-run-limits");
    const limits = [
      "t3_feedback",
      "t3_theme_read",
      "t3_widget_list",
      "t3_environment_read",
      "t3_mcp_servers_read",
      "list_scheduled_tasks",
      "t3_worktree_list",
      "t3_worktree_status",
    ].map((tool) => ({ deny: [tool] }));
    expect(limits).toHaveLength(CAPABILITY_PROFILES_MAX);
    yield* seedThread(fullId, limits).pipe(Effect.provide(services));
    const oneMore = { capabilityProfile: { deny: ["t3_thread_search"] } };
    const agentMode = {
      modelSelection: {
        instanceId,
        model: "gpt-5",
        options: [{ id: "_t3/session-mode", value: "bypassPermissions" }],
      },
    };
    const autoId = ThreadId.make("thread:dry-run-auto");
    yield* seedThread(autoId, [], { runtimeMode: "auto" }).pipe(Effect.provide(services));
    yield* seedTask(autoId, startedId).pipe(Effect.provide(services));
    for (const id of [plansId, linkedId, fullId, autoId]) {
      yield* seedRun(id, {
        rootNodeId: NodeId.make(`node:${id}`),
        providerInstanceId: instanceId,
      }).pipe(Effect.provide(services));
    }
    const scratchId = ThreadId.make("thread:dry-run-scratch");
    yield* seedThread(scratchId, [{ paths: "workspace" }], { projectId: SCRATCH_PROJECT_ID }).pipe(
      Effect.provide(services),
    );
    const box = { environmentId: "environment:box" };
    const onBox = { target: { ...box, projectId: "project:there", model: "gpt-5" } };
    for (const [id, tool, args, decidedBy, refusal] of [
      ...[{ runtimeMode: "full-access" }, { interactionMode: "default" }].flatMap(
        (modes) =>
          [
            // No provider is registered here, so this call does not get as far as the modes.
            [plansId, "delegate_task", { task: "Look", ...modes }, "permission_mode", undefined],
            // The second thread is refused before the first one is made.
            [
              plansId,
              "create_threads",
              { threads: [{}, modes] },
              "permission_mode",
              "_escalation_denied",
            ],
            [
              plansId,
              "delegate_task",
              { task: "Look", ...onBox, ...modes },
              "permission_mode",
              "_escalation_denied",
            ],
          ] as const,
      ),
      [linkedId, "t3_environment_links", {}, "access", "capability_denied"],
      [
        linkedId,
        "t3_thread_send",
        { ...box, threadId, message: "Look" },
        "access",
        "capability_denied",
      ],
      [linkedId, "delegate_task", { task: "Look", ...onBox }, "access", "capability_denied"],
      [linkedId, "t3_thread_handoff", {}, "access", "limited link"],
      [
        fullId,
        "t3_thread_launch",
        { title: "Look", scratch: true, ...oneMore },
        "tool_profile",
        "at most 8",
      ],
      [fullId, "delegate_task", { task: "Look", ...oneMore }, "tool_profile", undefined],
      [fullId, "create_threads", { threads: [{}, oneMore] }, "tool_profile", "at most 8"],
      [autoId, "t3_thread_launch", { ...launch, ...agentMode }, "permission_mode", "agent's own"],
      [autoId, "t3_thread_configure", agentMode, "permission_mode", "agent's own"],
      [
        autoId,
        "t3_thread_interrupt",
        { threadId: autoId, stop: true },
        "permission_mode",
        "broader than",
      ],
      [autoId, "delete_scheduled_task", { scheduledTaskId: "none" }, "access", "not found"],
      [autoId, "schedule_task", { scheduledTaskId: "none" }, "access", "not found"],
      [
        scratchId,
        "t3_thread_launch",
        { ...launch, workspaceStrategy, message: "Look" },
        "workspace_paths",
        "keeps it to its own workspace",
      ],
      [scratchId, "t3_thread_launch", launch, "workspace_paths", "keeps it to its own workspace"],
    ] as const) {
      const session = yield* openSession(services, id);
      const foretold = yield* session.call("t3_tool_check", { tool, arguments: args });
      expect(foretold.result?.structuredContent, encodeJson([tool, args])).toMatchObject({
        verdict: "denied",
        decidedBy,
      });
      const throughToolCall = yield* session.call("t3_tool_check", {
        tool: "tool_call",
        arguments: { name: tool, arguments: args },
      });
      expect(throughToolCall.result?.structuredContent).toEqual(foretold.result?.structuredContent);
      if (refusal !== undefined) {
        expect(textOf(yield* session.call(tool, args)), encodeJson([tool, args])).toContain(
          refusal,
        );
      }
    }

    yield* limitCodex(oneMore.capabilityProfile);
    const crowded = yield* openSession(services, fullId);
    const forksItself = yield* crowded.call("t3_tool_check", {
      tool: "t3_thread_transfer",
      arguments: { action: "fork", threadId: fullId },
    });
    expect(forksItself.result?.structuredContent).toMatchObject({
      verdict: "denied",
      decidedBy: "tool_profile",
    });

    yield* limitCodex({ preset: "reviewer" });
    const elsewhere = ProviderInstanceId.make("codex_open");
    const waitsElsewhere = (id: ThreadId) =>
      seedRun(
        id,
        {
          status: "queued",
          ordinal: 2,
          providerInstanceId: elsewhere,
          userMessageId: MessageId.make(`message:waiting:${id}`),
        },
        RunId.make(`run:waiting:${id}`),
      ).pipe(Effect.provide(services));
    yield* setProfiles(threadId, []);
    yield* waitsElsewhere(threadId);
    const waiting = { queuedRunId: `run:waiting:${threadId}` };
    const refusedForQueue = Effect.fnUntraced(function* (
      tool: string,
      args: Arguments,
      waitsIn = threadId,
    ) {
      expect(yield* dryRun(tool, args), encodeJson(args)).toMatchObject({
        verdict: "denied",
        decidedBy: "tool_profile",
      });
      expect(textOf(yield* call(tool, args)), encodeJson(args)).toContain(
        `A message waiting in thread ${waitsIn} is for`,
      );
    });
    yield* refusedForQueue("t3_queue", { ...waiting, action: "edit", text: "Edited" });
    yield* refusedForQueue("t3_queue", { ...waiting, action: "cancel" });
    yield* refusedForQueue("t3_queue", { ...waiting, action: "reorder", beforeRunId: null });
    yield* refusedForQueue("t3_thread_interrupt", { threadId, runId: waiting.queuedRunId });
    expect(yield* dryRun("t3_queue", { action: "list" })).toMatchObject({ verdict: "allowed" });
    const image = {
      type: "image",
      id: "pending-image",
      name: "a.png",
      mimeType: "image/png",
      sizeBytes: 1,
    };
    for (const [tool, args] of [
      ["t3_thread_send", { threadId, message: "Look" }],
      ["t3_thread_send_attachments", { attachments: [image] }],
      ["t3_pending_request", { action: "respond", requestId: "request:none", answers: {} }],
    ] as const) {
      expect(yield* dryRun(tool, args), tool).toMatchObject({ verdict: "unknown" });
    }
    yield* limitCodex({ preset: "implementer" });
    yield* refusedForQueue("t3_worktree_handoff", { branch: "feat/look" });
    // An agent's own thread settles after its turn, too late to tell the agent.
    yield* refusedForQueue("t3_thread_organize", { action: "settle" });
    const taskThreadId = ThreadId.make("thread:dry-run-task");
    yield* seedThread(taskThreadId, []).pipe(Effect.provide(services));
    yield* seedTask(threadId, taskThreadId).pipe(Effect.provide(services));
    const cancel = { taskId: `node:${taskThreadId}` };
    expect(yield* dryRun("task_cancel", cancel)).toMatchObject({ verdict: "allowed" });
    const archiveTask = { action: "archive", threadId: taskThreadId };
    const taskSideChatId = yield* openSideChat(taskThreadId);
    expect(yield* dryRun("t3_thread_organize", archiveTask)).toMatchObject({ verdict: "allowed" });
    yield* waitsElsewhere(taskSideChatId);
    yield* refusedForQueue("t3_thread_organize", archiveTask, taskSideChatId);
    yield* waitsElsewhere(taskThreadId);
    yield* refusedForQueue("t3_thread_organize", archiveTask, taskThreadId);
    yield* refusedForQueue(
      "t3_thread_organize",
      { ...archiveTask, action: "settle" },
      taskThreadId,
    );
    yield* seedRun(taskThreadId).pipe(Effect.provide(services));
    yield* refusedForQueue("task_cancel", cancel, taskThreadId);
    const { runs: taskRuns } = yield* threads.getThreadRecords(taskThreadId, ["runs"]);
    expect(taskRuns.map(({ status }) => status).toSorted()).toEqual(["queued", "running"]);
    yield* limitCodex({ preset: "reviewer" });

    const itsOwnIdThere = { environmentId: "environment:box", threadId, message: "Look" };
    expect(yield* dryRun("t3_thread_send", itsOwnIdThere)).toMatchObject({
      verdict: "denied",
      decidedBy: "tool_profile",
    });
    expect(yield* dryRun("schedule_task", { "": true })).toMatchObject({
      verdict: "denied",
      decidedBy: "tool_profile",
    });
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.live("a dry run sees what an administrator's policy or a client's sign-in would refuse", () =>
  Effect.gen(function* () {
    const { services } = yield* serveTools(
      {
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: [
            "defaultProjectScripts",
            "defaultTheme",
            "eagerMcpServers",
            "mcpServers.docs",
            "sourceControlWritingStyle.customInstructions",
          ],
          limits: { webhookTasks: false },
        },
      },
      layerLiveThreads,
    );
    const threadId = ThreadId.make("thread:managed");
    yield* seedThread(threadId, []).pipe(Effect.provide(services));
    const { id: projectId } = yield* Context.get(services, ProjectService.ProjectService).create({
      commandId: CommandId.make("project:managed"),
      projectId: ProjectId.make("project:managed"),
      title: "Managed",
      workspaceRoot: yield* Context.get(services, FileSystem.FileSystem).makeTempDirectoryScoped(),
      defaultModelSelection: { instanceId, model: "gpt-5" },
    });
    const webhook = { type: "webhook" } as const;
    const { task } = yield* Context.get(services, ScheduledTaskService.ScheduledTaskService).upsert(
      {
        title: "Look",
        prompt: "Look",
        enabled: false,
        schedule: webhook,
        projectId,
        threadId: null,
        workspaceStrategy: { type: "root" },
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        createdBy: "user",
        creationSource: "web",
      },
    );
    const inThread = yield* openSession(services, threadId);
    const outside = yield* openSession(services, threadId, { authorization: "Bearer outside" });
    const linked = yield* openSession(services, threadId, { authorization: "Bearer linked" });
    const limitedLink = yield* openSession(services, threadId, {
      authorization: "Bearer limited link",
    });
    const verdictOf = (session: typeof inThread, tool: string, args: Arguments) =>
      Effect.map(
        session.call("t3_tool_check", { tool, arguments: args }),
        ({ result }) => result?.structuredContent,
      );

    const disagreements: Array<string> = [];
    for (const [name, { inputSchema }] of yield* outside.listed) {
      yield* Effect.forEach(
        samplesOf(inputSchema, threadId),
        Effect.fnUntraced(function* (args) {
          const called = textOf(yield* outside.call(name, args));
          if (
            !/capability_denied|_credential_required|(?:running in|requires) a T3 thread/u.test(
              called,
            )
          )
            return;
          const verdict = yield* verdictOf(outside, name, args);
          if (verdict?.verdict !== "denied") disagreements.push(`${name}: ${called}`);
        }),
        { concurrency: 8 },
      );
    }
    expect(disagreements).toEqual([]);

    const create = { projectId, prompt: "Look", schedule: webhook };
    const existing = { scheduledTaskId: task.id };
    const moved = {
      source: { environmentId: "environment:box", threadId: "thread:there", handoffId: "handoff" },
      projectId,
      title: "Moved",
      modelSelection: {
        instanceId,
        model: "gpt-5",
        options: [{ id: "_t3/session-mode", value: "bypassPermissions" }],
      },
      messages: [{ role: "user", text: "Look", createdAt: "2026-01-01T00:00:00.000Z" }],
    };
    const settings = Context.get(services, ServerSettings.ServerSettingsService);
    yield* settings.updateSettings({ workflowsEnabled: false });
    const report = {
      kind: "bug",
      subject: "t3_queue",
      expected: "A list",
      actual: "An error",
      workaround: "None",
      userRequested: false,
    };
    const docs = { name: "docs", server: { command: "docs" } };
    const script = {
      id: "run",
      name: "Run",
      command: "ls",
      icon: "play",
      runOnWorktreeCreate: false,
    };
    for (const [session, tool, args, refusal] of [
      [inThread, "schedule_task", create, "does not allow webhook tasks"],
      [inThread, "schedule_task", { ...existing, enabled: true }, "does not allow webhook tasks"],
      [
        inThread,
        "t3_mcp_server_update",
        { name: "other", server: { command: "other", eager: true } },
        "A policy sets which servers start",
      ],
      [outside, "list_issues", { projectId }, "issues"],
      [outside, "t3_workflow", { action: "list" }, "Workflows are off"],
      [inThread, "device_list", {}, "Device support is off"],
      [inThread, "device_open", {}, "Device support is off"],
      [inThread, "t3_feedback", report, "only when the user asks"],
      [outside, "t3_feedback", { ...report, userRequested: true }, "no active thread turn"],
      [limitedLink, "t3_thread_import", moved, "agent's own mode"],
      [linked, "t3_thread_import", { ...moved, runtimeMode: "auto" }, "agent's own mode"],
    ] as const) {
      expect(yield* verdictOf(session, tool, args), encodeJson([tool, args])).toMatchObject({
        verdict: "denied",
      });
      expect(textOf(yield* session.call(tool, args)), encodeJson([tool, args])).toContain(refusal);
    }
    expect(yield* verdictOf(linked, "t3_thread_import", moved)).toMatchObject({
      verdict: "allowed",
    });
    const runId = RunId.make("run:live");
    const running = { rootNodeId: NodeId.make("node:live"), providerInstanceId: instanceId };
    yield* seedRun(threadId, running, runId).pipe(Effect.provide(services));
    for (const [tool, args, asked] of [
      ["t3_feedback", { ...report, userRequested: true }, "awaiting_approval"],
      ["t3_environment_link", { hint: "The desktop" }, "pending"],
      ["t3_thread_handoff", { continuationPrompt: "Go on" }, "proposed"],
    ] as const) {
      expect(yield* verdictOf(inThread, tool, args), tool).toMatchObject({
        verdict: "needs_approval",
      });
      expect(textOf(yield* inThread.call(tool, args)), tool).toContain(asked);
    }
    const secret = { label: "Token", reason: "To sign in" };
    expect(yield* verdictOf(inThread, "request_secret", secret)).toMatchObject({
      verdict: "needs_approval",
    });
    const pasted = { ...secret, value: "pasted" };
    expect(yield* verdictOf(inThread, "request_secret", pasted)).toMatchObject({
      verdict: "allowed",
    });
    expect(yield* verdictOf(inThread, "device_screenshot", {})).toMatchObject({
      verdict: "denied",
      reason: expect.stringContaining("Device support is off"),
    });
    const guides = { pullRequests: [{ url: "https://github.com/example/repo/pull/1" }] };
    for (const [switches, verdict] of [
      [{ enableAgentDeviceAccess: false, reviewGuidesEnabled: false }, "denied"],
      [{ enableAgentDeviceAccess: true, reviewGuidesEnabled: true }, "allowed"],
    ] as const) {
      yield* settings.updateSettings({ enableDeviceSupport: true, ...switches });
      for (const tool of ["device_list", "device_screenshot"]) {
        expect(yield* verdictOf(inThread, tool, {}), tool).toMatchObject({ verdict: "allowed" });
      }
      expect(yield* verdictOf(inThread, "device_open", {})).toMatchObject({ verdict });
      expect(yield* verdictOf(inThread, "write_pull_request_guides", guides)).toMatchObject({
        verdict,
      });
    }
    for (const [tool, args, verdict] of [
      ["schedule_task", { ...create, enabled: false }, "allowed"],
      ["schedule_task", { ...existing, title: "Look again" }, "allowed"],
      [
        "schedule_task",
        { ...existing, enabled: true, schedule: { type: "interval", everyMs: 3_600_000 } },
        "allowed",
      ],
      ["list_issues", { projectId }, "allowed"],
      ["t3_theme_set", { themeId: "ocean" }, "unknown"],
      ["t3_theme_set", { appearance: "dark" }, "allowed"],
      [
        "t3_environment_preferences_update",
        { sourceControlWritingStyle: { customInstructions: "Short" } },
        "unknown",
      ],
      ["t3_environment_preferences_update", { environmentName: "Box" }, "allowed"],
      ["t3_mcp_server_update", docs, "unknown"],
      ["t3_mcp_server_update", { ...docs, name: "other" }, "allowed"],
      ["t3_project_update", { projectId, scripts: [script] }, "unknown"],
      ["t3_project_update", { projectId, title: "Renamed" }, "allowed"],
      ["t3_project_create", { title: "New", workspaceRoot: "/new", scripts: [script] }, "unknown"],
      ["t3_project_create", { title: "New" }, "allowed"],
    ] as const) {
      expect(yield* verdictOf(inThread, tool, args), encodeJson([tool, args])).toMatchObject({
        verdict,
      });
    }
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
