import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  GuestShareId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { MemoryRecord, MemorySearchHit } from "@t3tools/contracts/memory";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  TEST_PROVIDER_INSTANCE_ID,
  threadCreatedEvent,
} from "../../../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../../../config.ts";
import * as MemoryService from "../../../memory/MemoryService.ts";
import * as ProjectionStore from "../../../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../../../orchestration-v2/ProjectStore.ts";
import * as RepositoryIdentityResolver from "../../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpSessionRegistry from "../../McpSessionRegistry.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { ToolSearchToolkit } from "../toolSearch/tools.ts";
import * as MemoryHandlers from "./handlers.ts";
import { MemoryToolkit } from "./tools.ts";

const environmentId = EnvironmentId.make("env-local");
const decodeFailure = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface MemoryReply {
  readonly hits?: ReadonlyArray<MemorySearchHit["card"] & { readonly score: number }>;
  readonly memories?: ReadonlyArray<MemoryRecord>;
  readonly memory?: MemorySearchHit["card"];
  readonly message?: string;
}
const REPOSITORY = "github.com/acme/app";

const projects = {
  app: ProjectId.make("project:app"),
  appCopy: ProjectId.make("project:app-copy"),
  notes: ProjectId.make("project:notes"),
};

const layerIdentities = Layer.succeed(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  RepositoryIdentityResolver.RepositoryIdentityResolver.of({
    resolve: (cwd) =>
      Effect.succeed(
        cwd.startsWith("/work/app")
          ? {
              canonicalKey: REPOSITORY,
              locator: {
                source: "git-remote",
                remoteName: "origin",
                remoteUrl: `https://${REPOSITORY}.git`,
              },
              rootPath: cwd,
            }
          : null,
      ),
  }),
);

const layerSupport = Layer.mergeAll(MemoryService.layer, layerIdentities).pipe(
  Layer.provideMerge(McpToolkitSupport.makeMcpTestBaseLayer({ prefix: "t3-mcp-memory-" })),
);

const threadOf = (name: string) => ThreadId.make(`thread:${name}`);
const runOf = (name: string) => RunId.make(`run:${name}`);

const serve = Effect.gen(function* () {
  const support = yield* Layer.build(layerSupport);
  const registryContext = yield* Layer.build(McpSessionRegistry.layer).pipe(
    Effect.provide(support),
  );
  const registry = Context.get(registryContext, McpSessionRegistry.McpSessionRegistry);
  const projectStore = Context.get(support, ProjectStore.ProjectStoreV2);
  const projections = Context.get(support, ProjectionStore.ProjectionStoreV2);
  const now = DateTime.makeUnsafe(0);
  const tokens = new Map<string, string>();
  for (const [index, [name, projectId]] of Object.entries(projects).entries()) {
    const occurredAt = DateTime.formatIso(now);
    yield* projectStore.apply({
      sequence: index + 1,
      eventId: EventId.make(`seed:${projectId}`),
      aggregateKind: "project",
      aggregateId: projectId,
      occurredAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId,
        title: name,
        workspaceRoot: `/work/${name}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });
    const threadId = threadOf(name);
    yield* projections.apply(
      threadCreatedEvent(`seed:${threadId}`, makeThread(threadId, now, { projectId })),
    );
    const run = makeRun(threadId, runOf(name), now, { ordinal: 7, status: "running" });
    yield* projections.apply(runEvent(`seed:run:${name}`, "run.created", run));
    const issued = yield* registry.issue({
      threadId,
      providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
      capabilities: new Set(["orchestration"]),
    });
    tokens.set(name, issued.config.authorizationHeader.slice("Bearer ".length));
  }
  const guestThreadId = threadOf("guest");
  yield* projections.apply(
    threadCreatedEvent(
      `seed:${guestThreadId}`,
      makeThread(guestThreadId, now, {
        projectId: projects.app,
        guestShare: {
          id: GuestShareId.make("share:guest"),
          host: "guest.example.com",
          guestName: "Guest",
          createdAt: DateTime.formatIso(now),
          expiresAt: DateTime.formatIso(DateTime.add(now, { hours: 1 })),
          messages: [],
        },
      }),
    ),
  );
  const guestIssued = yield* registry.issue({
    threadId: guestThreadId,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    capabilities: new Set(["orchestration"]),
  });
  tokens.set("guest", guestIssued.config.authorizationHeader.slice("Bearer ".length));
  const subagentThreadId = threadOf("subagent");
  yield* projections.apply(
    threadCreatedEvent(
      `seed:${subagentThreadId}`,
      makeThread(subagentThreadId, now, {
        projectId: projects.app,
        lineage: {
          parentThreadId: threadOf("app"),
          relationshipToParent: "subagent",
          rootThreadId: threadOf("app"),
        },
      }),
    ),
  );
  const subagentIssued = yield* registry.issue({
    threadId: subagentThreadId,
    providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
    capabilities: new Set(["orchestration"]),
  });
  tokens.set("subagent", subagentIssued.config.authorizationHeader.slice("Bearer ".length));
  const linkedScope: McpInvocationContext.McpInvocationScope = {
    environmentId,
    requestNamespace: "link",
    thread: undefined,
    client: { sessionId: "link", label: "Laptop", access: "auto", linked: true },
    capabilities: new Set(["orchestration"]),
    issuedAt: 0,
  };
  yield* HttpRouter.serve(
    McpHttpServer.layerMcpTransport(McpHttpServer.layerMemoryToolkit).pipe(
      Layer.provide(
        Layer.succeed(McpHttpServer.McpClientAuthenticator, {
          authenticate: (request) =>
            Effect.succeed(
              request.headers.authorization === "Bearer link" ? linkedScope : undefined,
            ),
        }),
      ),
      Layer.provide(Layer.succeedContext(registryContext)),
      Layer.provide(Layer.succeedContext(support)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(Layer.build);

  const httpClient = yield* HttpClient.HttpClient;
  const rpc = Effect.fn("rpc")(function* (
    caller: keyof typeof projects | "guest" | "subagent" | "link",
    method: string,
    params: object,
  ) {
    const headers = {
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${tokens.get(caller) ?? caller}`,
    };
    const post = (extra: Record<string, string>, body: object) =>
      httpClient.post("/mcp", {
        headers: { ...headers, ...extra },
        body: HttpBody.text(JSON.stringify({ jsonrpc: "2.0", ...body }), "application/json"),
      });
    const initialized = yield* post(
      {},
      {
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "test", version: "1.0.0" },
        },
      },
    );
    const response = yield* post(
      {
        "mcp-session-id": initialized.headers["mcp-session-id"]!,
        "mcp-protocol-version": "2025-06-18",
      },
      { id: 2, method, params },
    );
    return (yield* response.json) as {
      readonly error?: { readonly message: string };
      readonly result?: {
        readonly isError?: boolean;
        readonly content?: ReadonlyArray<{ readonly text: string }>;
        readonly structuredContent?: unknown;
        readonly tools?: ReadonlyArray<{ readonly name: string }>;
      };
    };
  });
  type Caller = Parameters<typeof rpc>[0];
  return {
    support,
    settings: Context.get(support, ServerSettings.ServerSettingsService),
    memories: Context.get(support, MemoryService.MemoryService),
    listed: (caller: Caller) =>
      rpc(caller, "tools/list", {}).pipe(
        Effect.map(({ result }) => result?.tools?.map(({ name }) => name)),
      ),
    call: (caller: Caller, input: object) =>
      rpc(caller, "tools/call", { name: "t3_memory", arguments: input }).pipe(
        Effect.map(
          ({ error, result }) =>
            (error ??
              (result?.isError === true
                ? decodeFailure(result.content?.[0]?.text)
                : result?.structuredContent)) as MemoryReply,
        ),
      ),
  };
});

const portFact = {
  action: "save",
  kind: "fact",
  title: "Relay listens on port 4319",
  summary: "The relay binds port 4319 in development.",
  body: "Set RELAY_PORT to change it. The tunnel reads the same variable.",
};

it.effect("shares a memory with the repository's threads until an agent forgets it", () =>
  Effect.gen(function* () {
    const { support, settings, memories, call } = yield* serve;
    yield* settings.updateSettings({ memory: { enabled: true, markdownExportEnabled: true } });
    const search = { action: "search", query: "relay port" };

    const saved = yield* call("app", portFact);
    expect(saved).toMatchObject({ outcome: "created", memory: { title: portFact.title } });
    const { id } = saved.memory!;
    expect((yield* memories.get([id]))[0]).toMatchObject({
      scope: { type: "project", scopeKey: REPOSITORY },
      origin: "inline",
      provenance: { threadId: threadOf("app"), runId: runOf("app"), runOrdinal: 7 },
      lastRecalledAt: null,
    });

    const { hits } = yield* call("appCopy", search);
    expect(hits).toEqual([{ ...saved.memory, score: expect.any(Number) }]);
    expect(hits?.[0]).not.toHaveProperty("body");
    expect(yield* call("notes", search)).toEqual({ hits: [] });

    const read = yield* call("appCopy", { action: "get", ids: [id] });
    expect(read.memories).toMatchObject([
      { id, body: portFact.body, lastRecalledAt: expect.any(String) },
    ]);

    const fs = Context.get(support, FileSystem.FileSystem);
    const { join } = Context.get(support, Path.Path);
    const folder = join(Context.get(support, ServerConfig.ServerConfig).baseDir, "memory");
    const [exported, ...others] = yield* fs.readDirectory(folder);
    expect(others).toEqual([]);
    expect(yield* fs.readFileString(join(folder, exported!))).toContain(portFact.body);

    expect(
      yield* call("app", {
        ...portFact,
        title: "Deploy login",
        summary: "How to sign in to deploy.",
        body: "password: hV7#kq2LmZ9x",
      }),
    ).toMatchObject({
      code: "invalid_request",
      message: "Not saved: it contains a password or key.",
    });
    expect(yield* memories.list()).toHaveLength(1);

    expect(yield* call("appCopy", { action: "forget", id })).toEqual({ retracted: true, id });
    expect(yield* call("app", search)).toEqual({ hits: [] });
    expect(yield* call("app", { action: "get", ids: [id] })).toEqual({ memories: [] });
    expect(yield* fs.readFileString(join(folder, exported!))).not.toContain(portFact.body);

    const everywhere = yield* call("app", { ...portFact, scope: "global" });
    expect(yield* fs.readFileString(join(folder, exported!))).toContain(portFact.body);
    yield* call("app", { action: "forget", id: everywhere.memory!.id });
    expect(yield* fs.readFileString(join(folder, exported!))).not.toContain(portFact.body);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("lets a link below full access read memories but not change them", () =>
  Effect.gen(function* () {
    const { settings, call } = yield* serve;
    yield* settings.updateSettings({ memory: { enabled: true } });
    const { id } = (yield* call("app", portFact)).memory!;

    expect((yield* call("link", { action: "search", query: "relay port" })).hits).toMatchObject([
      { id },
    ]);
    expect((yield* call("link", { action: "get", ids: [id] })).memories).toHaveLength(1);
    for (const change of [portFact, { action: "forget", id }]) {
      const refused = yield* call("link", change);
      expect(refused).toMatchObject({
        code: "capability_denied",
        message: expect.stringContaining("change this environment's memories"),
      });
    }
    expect((yield* call("app", { action: "get", ids: [id] })).memories).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("follows the calling thread's own switch and its project's Labs setting", () =>
  Effect.gen(function* () {
    const { support, settings, memories, listed, call } = yield* serve;
    const search = { action: "search", query: "relay port" };
    const offered = Effect.all({
      app: listed("app"),
      notes: listed("notes"),
      link: listed("link"),
    });

    expect(yield* offered).toEqual({ app: [], notes: [], link: [] });
    yield* settings.updateSettings({
      projectSettingsOverrides: { [projects.app]: { memoryEnabled: true } },
    });
    expect(yield* offered).toEqual({ app: ["t3_memory"], notes: [], link: [] });
    yield* settings.updateSettings({
      memory: { enabled: true },
      projectSettingsOverrides: { [projects.app]: { memoryEnabled: false } },
    });
    expect(yield* offered).toEqual({ app: [], notes: ["t3_memory"], link: ["t3_memory"] });
    expect(yield* call("app", search)).toMatchObject({ message: "Tool 't3_memory' not found" });

    yield* memories.setThreadOptOut(threadOf("notes"), true);
    expect(yield* offered).toEqual({ app: [], notes: [], link: ["t3_memory"] });
    expect(yield* call("notes", portFact)).toMatchObject({
      message: "Tool 't3_memory' not found",
    });
    expect(yield* memories.list()).toEqual([]);
    yield* memories.setThreadOptOut(threadOf("notes"), false);
    expect(yield* offered).toEqual({ app: [], notes: ["t3_memory"], link: ["t3_memory"] });

    yield* settings.updateSettings({
      memory: { enabled: true },
      projectSettingsOverrides: { [projects.app]: { memoryEnabled: true } },
    });
    expect(yield* listed("guest")).toEqual([]);
    expect(yield* call("guest", search)).toMatchObject({ message: "Tool 't3_memory' not found" });
    expect(yield* listed("subagent")).toEqual([]);
    expect(yield* call("subagent", search)).toMatchObject({
      message: "Tool 't3_memory' not found",
    });

    const refused = yield* Effect.gen(function* () {
      const toolkit = yield* MemoryToolkit;
      return yield* toolkit
        .handle("t3_memory", { action: "search", query: "relay port" })
        .pipe(Stream.unwrap, Stream.runCollect);
    }).pipe(
      Effect.provide(McpToolAccess.HandlersLayer.layer(MemoryHandlers.layer)),
      Effect.provideService(McpInvocationContext.McpInvocationContext, {
        environmentId,
        requestNamespace: "agent",
        thread: {
          threadId: threadOf("app"),
          providerSessionId: "agent",
          providerInstanceId: TEST_PROVIDER_INSTANCE_ID,
        },
        client: undefined,
        capabilities: new Set(["orchestration" as const]),
        issuedAt: 0,
        memory: false,
      }),
      Effect.provide(support),
    );
    expect(refused.at(-1)?.result).toMatchObject({ code: "capability_denied" });

    const toolSearchDesc = ToolSearchToolkit.tools.tool_search.description ?? "";
    expect(toolSearchDesc).not.toContain("t3_memory");
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);

it.effect("isolates project memories on get, forget, and supersedesId across projects", () =>
  Effect.gen(function* () {
    const { settings, call } = yield* serve;
    yield* settings.updateSettings({ memory: { enabled: true } });

    const appMemory = (yield* call("app", portFact)).memory!;
    const globalMemory = (yield* call("app", {
      ...portFact,
      title: "Shared style",
      scope: "global",
    })).memory!;

    expect(yield* call("notes", { action: "get", ids: [appMemory.id] })).toEqual({ memories: [] });
    expect((yield* call("notes", { action: "get", ids: [globalMemory.id] })).memories).toHaveLength(
      1,
    );
    expect(yield* call("notes", { action: "forget", id: appMemory.id })).toMatchObject({
      code: "invalid_request",
    });
    expect(
      yield* call("notes", {
        ...portFact,
        title: "Hijack",
        supersedesId: appMemory.id,
      }),
    ).toMatchObject({ code: "invalid_request" });
    expect((yield* call("app", { action: "get", ids: [appMemory.id] })).memories).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(NodeHttpServer.layerTest)),
);
