import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { EventId, MemoryId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as RpcTest from "effect/rpc/RpcTest";

import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import * as ServerConfig from "../config.ts";
import * as RpcInstrumentation from "../observability/RpcInstrumentation.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerMemoryWsRpc, MemoryWsRpcGroup } from "../ws.ts";
import * as MemoryManagementService from "./MemoryManagementService.ts";
import * as MemoryService from "./MemoryService.ts";
import { memoryMarkdownPath } from "./memoryScope.ts";

const REPOSITORY = "github.com/acme/app";
const app = ProjectId.make("project:app");
const stalled = ProjectId.make("project:stalled");

const layerIdentities = Layer.succeed(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  RepositoryIdentityResolver.RepositoryIdentityResolver.of({
    resolve: (cwd) =>
      cwd === "/work/stalled"
        ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
        : Effect.succeed({
            canonicalKey: REPOSITORY,
            locator: {
              source: "git-remote",
              remoteName: "origin",
              remoteUrl: `https://${REPOSITORY}.git`,
            },
            rootPath: cwd,
          }),
  }),
);

const layerTest = layerMemoryWsRpc.pipe(
  Layer.provideMerge(MemoryManagementService.layer),
  Layer.provideMerge(
    Layer.mergeAll(
      MemoryService.layer,
      ProjectStore.layer,
      layerIdentities,
      ServerSettings.layerTest({ memory: { markdownExportEnabled: true } }),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-rpc-" }),
    ),
  ),
  Layer.provideMerge(
    Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
  ),
);

const seedProjects = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const occurredAt = DateTime.formatIso(yield* DateTime.now);
  for (const [index, projectId] of [app, stalled].entries()) {
    yield* projects.apply({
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
        title: projectId,
        workspaceRoot: `/work/${projectId.split(":")[1]}`,
        defaultModelSelection: null,
        scripts: [],
        createdAt: occurredAt,
        updatedAt: occurredAt,
      },
    });
  }
});

const connect = (
  scopes: Parameters<typeof RpcAuthorization.layer>[0] = [
    AuthOrchestrationReadScope,
    AuthOrchestrationOperateScope,
    AuthFilesystemReadScope,
  ],
) =>
  RpcTest.makeClient(MemoryWsRpcGroup).pipe(
    Effect.provide(
      Layer.merge(
        RpcAuthorization.layer(scopes),
        RpcInstrumentation.makeRpcInstrumentationLayer({
          userAgent: undefined,
          surface: undefined,
        }),
      ),
    ),
  );

const note = {
  projectId: app,
  scopeType: "project",
  kind: "fact",
  title: "Relay port",
  summary: "The relay listens on port 4319.",
  body: "Set RELAY_PORT to change it.",
} as const;

it.effect("manages a project's memories and keeps its Markdown copy current", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const fs = yield* FileSystem.FileSystem;
    const memories = yield* MemoryService.MemoryService;
    const client = yield* connect();
    const list = client[WS_METHODS.memoryList];
    const copy = memoryMarkdownPath(REPOSITORY).pipe(Effect.flatMap(fs.readFileString));

    const saved = yield* client[WS_METHODS.memorySave](note);
    if (saved.outcome !== "created") return assert.fail(`Not created: ${saved.outcome}`);
    const { id } = saved.memory;
    assert.deepInclude(saved.memory, {
      scope: { type: "project", scopeKey: REPOSITORY },
      origin: "user_ui",
    });
    assert.isNotNull(saved.memory.reviewedAt);
    assert.include(yield* copy, note.body);
    const learned = yield* memories.save({
      ...note,
      scope: { type: "path", scopeKey: REPOSITORY, pathPrefix: "apps/web" },
      title: "Web dev server",
      summary: "Vite proxies the API.",
    });
    if (learned.outcome !== "created") return assert.fail(`Not created: ${learned.outcome}`);
    yield* memories.save({
      ...note,
      scope: { type: "project", scopeKey: "github.com/acme/other" },
      title: "Another project",
      summary: "Not this one.",
    });

    const listed = yield* list({ projectId: app, pinnedOnly: true });
    assert.deepEqual(listed, { memories: [], unreviewedCount: 1, scopeKey: REPOSITORY });
    assert.lengthOf((yield* list({ projectId: app })).memories, 2);
    const folders = yield* list({ scopeKey: REPOSITORY, scopeType: "path" });
    assert.deepEqual(folders.memories, [learned.memory]);
    assert.deepInclude(yield* list({}), { unreviewedCount: 2, scopeKey: null });

    const search = client[WS_METHODS.memorySearch]({ query: "relay port", projectId: app });
    assert.deepEqual(
      (yield* search).hits.map((hit) => hit.card.id),
      [id],
    );

    assert.deepEqual(yield* client[WS_METHODS.memoryMarkReviewed]({ ids: [learned.memory.id] }), {
      reviewedCount: 1,
    });
    assert.equal((yield* list({ projectId: app })).unreviewedCount, 0);
    const reopened = yield* client[WS_METHODS.memoryUpdate]({ id, reviewed: false, pinned: true });
    assert.deepInclude(reopened, { outcome: "updated" });
    const unreviewed = yield* list({ projectId: app, unreviewedOnly: true });
    assert.deepEqual(
      unreviewed.memories.map((memory) => [memory.id, memory.pinned]),
      [[id, true]],
    );
    yield* client[WS_METHODS.memoryUpdate]({ id, body: "It moved to RELAY_ADDRESS." });
    assert.include(yield* copy, "RELAY_ADDRESS");
    assert.deepInclude(
      yield* client[WS_METHODS.memoryUpdate]({ id, body: "password: hunter2hunter2" }),
      { outcome: "rejected_secret" },
    );

    const retracted = yield* client[WS_METHODS.memoryRetract]({ id, reason: "Outdated" });
    assert.equal(retracted.memory.status, "retracted");
    assert.deepEqual((yield* search).hits, []);
    assert.notInclude(yield* copy, "RELAY_ADDRESS");
    assert.equal((yield* client[WS_METHODS.memoryGet]({ id })).memory?.status, "retracted");

    const everything = yield* client[WS_METHODS.memoryExportMarkdown]({});
    assert.equal(everything.count, 2);
    assert.include(yield* fs.readFileString(everything.path), "Another project");
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("imports the memories agents kept for a project from their own folders", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-homes-" });
    const claude = path.join(home, ".claude", "projects", "-work-app", "memory");
    const codex = path.join(home, "codex", "memories");
    for (const [folder, title] of [
      [claude, "Release notes"],
      [codex, "Mobile builds"],
    ] as const) {
      yield* fs.makeDirectory(folder, { recursive: true });
      yield* fs.writeFileString(path.join(folder, "note.md"), `# ${title}\n\nAbout ${title}.\n`);
    }
    yield* fs.writeFileString(path.join(claude, "login.md"), "# Login\n\nPassword is swordfish\n");
    const layerHome = Layer.mergeAll(
      Layer.succeed(HostProcess.HomeDirectory, home),
      Layer.succeed(HostProcess.Environment, { CODEX_HOME: path.join(home, "codex") }),
    );

    yield* Effect.gen(function* () {
      const client = yield* connect();
      const importNative = client[WS_METHODS.memoryImportNative];
      assert.deepEqual(yield* importNative({ source: "claude", projectId: app }), {
        imported: 1,
        deduplicated: 0,
        skipped: 1,
      });
      assert.deepInclude(yield* importNative({ source: "codex" }), { imported: 1 });
      const { memories } = yield* client[WS_METHODS.memoryList]({ projectId: app });
      assert.sameDeepMembers(
        memories.map(({ title, scope }) => ({ title, scope })),
        [
          { title: "Release notes", scope: { type: "project", scopeKey: REPOSITORY } },
          { title: "Mobile builds", scope: { type: "global" } },
        ],
      );
      for (const input of [{}, { sourcePath: "notes" }]) {
        const refused = yield* Effect.flip(importNative({ source: "claude", ...input }));
        assert.deepInclude(refused, { _tag: "MemoryRpcError", reason: "invalid_request" });
      }
    }).pipe(Effect.provide(layerHome));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("names the reason a request failed", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const client = yield* connect();
    const list = client[WS_METHODS.memoryList];
    const missing = MemoryId.make("mem_missing");

    assert.isNull((yield* client[WS_METHODS.memoryGet]({ id: missing })).memory);
    assert.deepEqual(
      yield* Effect.all([
        Effect.flip(client[WS_METHODS.memoryRetract]({ id: missing })),
        Effect.flip(client[WS_METHODS.memoryUpdate]({ id: missing, pinned: true })),
        Effect.flip(list({ projectId: ProjectId.make("project:gone") })),
        Effect.flip(client[WS_METHODS.memorySave]({ ...note, projectId: stalled })),
      ]).pipe(Effect.map((errors) => errors.map((error) => "reason" in error && error.reason))),
      ["memory_not_found", "memory_not_found", "project_not_found", "failed"],
    );
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("lets a read-only session look at memories and thread switches, not change them", () =>
  Effect.gen(function* () {
    yield* seedProjects;
    const threadId = ThreadId.make("thread");
    const memories = yield* MemoryService.MemoryService;
    const operator = yield* connect();
    const reader = yield* connect([AuthOrchestrationReadScope]);
    const saved = yield* operator[WS_METHODS.memorySave](note);
    if (saved.outcome !== "created") return assert.fail(`Not created: ${saved.outcome}`);
    const { id } = saved.memory;
    yield* operator[WS_METHODS.memorySetThreadOptOut]({ threadId, disabled: true });

    assert.lengthOf((yield* reader[WS_METHODS.memoryList]({ projectId: app })).memories, 1);
    assert.lengthOf((yield* reader[WS_METHODS.memorySearch]({ query: "relay port" })).hits, 1);
    assert.equal((yield* reader[WS_METHODS.memoryGet]({ id })).memory?.id, id);
    assert.deepEqual(yield* reader[WS_METHODS.memoryGetThreadOptOut]({ threadId }), {
      threadId,
      disabled: true,
    });

    const refusals = yield* Effect.all([
      Effect.flip(reader[WS_METHODS.memorySave]({ ...note, title: "Another" })),
      Effect.flip(reader[WS_METHODS.memoryUpdate]({ id, pinned: true })),
      Effect.flip(reader[WS_METHODS.memoryRetract]({ id })),
      Effect.flip(reader[WS_METHODS.memoryMarkReviewed]({ ids: [id] })),
      Effect.flip(reader[WS_METHODS.memoryImportNative]({ source: "codex" })),
      Effect.flip(reader[WS_METHODS.memoryExportMarkdown]({})),
      Effect.flip(reader[WS_METHODS.memorySetThreadOptOut]({ threadId, disabled: false })),
    ]);
    for (const refusal of refusals) {
      assert.deepInclude(refusal, {
        _tag: "EnvironmentAuthorizationError",
        requiredPermission: AuthOrchestrationOperateScope,
      });
    }
    assert.deepEqual(yield* memories.list(), [saved.memory]);
    assert.isTrue(yield* memories.isThreadOptedOut(threadId));

    const operateOnly = yield* connect([AuthOrchestrationReadScope, AuthOrchestrationOperateScope]);
    const refusedImport = yield* Effect.flip(
      operateOnly[WS_METHODS.memoryImportNative]({ source: "codex" }),
    );
    assert.deepInclude(refusedImport, {
      _tag: "EnvironmentAuthorizationError",
      requiredPermission: AuthFilesystemReadScope,
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
