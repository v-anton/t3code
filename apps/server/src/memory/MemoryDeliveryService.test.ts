import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  GuestShareId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2AppThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as MemoryDeliveryService from "./MemoryDeliveryService.ts";
import * as MemoryService from "./MemoryService.ts";

const claude = ProviderInstanceId.make("claude");
const copilot = ProviderInstanceId.make("copilot");
const providerThreadId = ProviderThreadId.make("provider-thread");
const threadId = ThreadId.make("thread");
const runId = RunId.make("run");
const now = DateTime.makeUnsafe(0);
const project = ProjectId.make("project:notes");
const stalled = ProjectId.make("project:stalled");
const scope = { type: "project", scopeKey: "/work/notes" } as const;

const layerIdentities = Layer.succeed(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  RepositoryIdentityResolver.RepositoryIdentityResolver.of({
    resolve: (cwd) =>
      cwd === "/work/stalled"
        ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
        : Effect.succeed(null),
  }),
);

const layerTest = (enabled = true) =>
  MemoryDeliveryService.layer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        MemoryService.layer,
        ProjectionStore.layer,
        ProjectStore.layer,
        layerIdentities,
        ServerSettings.layerTest({
          memory: { enabled, providerNativeModes: { [claude]: "t3-authoritative" } },
        }),
        ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-delivery-" }),
      ),
    ),
    Layer.provideMerge(
      Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
    ),
  );

const seed = Effect.gen(function* () {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const occurredAt = DateTime.formatIso(now);
  for (const [index, projectId] of [project, stalled].entries()) {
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
  const thread = makeThread(threadId, now, { projectId: project });
  yield* projections.apply(threadCreatedEvent("seed:thread", thread));
  yield* projections.apply(
    runEvent(
      "seed:run",
      "run.created",
      makeRun(threadId, runId, now, { ordinal: 7, status: "running" }),
    ),
  );
  return thread;
});

const remember = Effect.fn("remember")(function* (title: string, summary: string, pinned = true) {
  const memories = yield* MemoryService.MemoryService;
  yield* memories.save({ scope, kind: "decision", title, summary, body: summary, pinned });
});

it.effect("keeps one index per native context and offers each unpinned hint to it once", () =>
  Effect.gen(function* () {
    const thread = yield* seed;
    const delivery = yield* MemoryDeliveryService.MemoryDeliveryService;
    const target = { thread, providerThreadId, providerInstanceId: claude };
    const ask = (prompt: string, resume = false) =>
      delivery.prepareTurn({ ...target, prompt, resume });
    const prompt = "Which package manager installs dependencies here?";
    yield* remember("Package manager", "Install dependencies with pnpm, never npm.", true);
    yield* remember(
      "Registry mirror",
      "Dependencies resolve through the internal pnpm package registry.",
      false,
    );

    const session = yield* delivery.prepareSession(target);
    assert.include(session.memoryManifest, "Install dependencies with pnpm");
    assert.equal(session.nativeMemoryMode, "t3-authoritative");

    for (const skipped of [
      yield* ask(prompt, true),
      yield* ask(`/review ${prompt}`),
      yield* ask("dependencies"),
    ]) {
      assert.equal(skipped.memoryManifest, session.memoryManifest);
      assert.isUndefined(skipped.memoryHints);
    }

    const first = yield* ask(prompt);
    assert.include(first.memoryHints, "internal pnpm package registry");
    assert.notInclude(first.memoryHints, "Install dependencies with pnpm");
    yield* remember(
      "Lockfile",
      "Dependencies install from the frozen package lockfile in CI.",
      false,
    );
    const second = yield* ask(prompt);
    assert.include(second.memoryHints, "frozen package lockfile");
    assert.notInclude(second.memoryHints, "internal pnpm package registry");
    const third = yield* ask(prompt);
    assert.isUndefined(third.memoryHints);
    for (const { memoryManifest } of [first, second, third, yield* delivery.prepareSession(target)])
      assert.equal(memoryManifest, session.memoryManifest);

    yield* delivery.invalidateProviderThread(providerThreadId);
    const renewed = yield* ask(prompt);
    assert.include(renewed.memoryManifest, "lockfile");
    assert.include(renewed.memoryHints, "internal pnpm package registry");
  }).pipe(Effect.provide(layerTest())),
);

const parent = ThreadId.make("parent");
const lineage = { parentThreadId: parent, relationshipToParent: null, rootThreadId: parent };
it.effect.each<{
  readonly name: string;
  readonly enabled?: boolean;
  readonly optedOut?: boolean;
  readonly thread?: Partial<OrchestrationV2AppThread>;
}>([
  { name: "with the Labs setting off", enabled: false },
  { name: "a thread the user turned memory off for", optedOut: true },
  {
    name: "a delegated agent",
    thread: { lineage: { ...lineage, relationshipToParent: "subagent" } },
  },
  { name: "a side chat", thread: { lineage: { ...lineage, sideChat: true } } },
  { name: "a workflow step", thread: { lineage: { ...lineage, workflowStep: true } } },
  {
    name: "a thread shared with a guest",
    thread: {
      guestShare: {
        id: GuestShareId.make("share"),
        host: "guest.example.com",
        createdAt: "2026-01-01T00:00:00.000Z",
        expiresAt: "2026-01-02T00:00:00.000Z",
        guestName: null,
        messages: [],
      },
    },
  },
  { name: "a project Git cannot identify", thread: { projectId: stalled } },
])("delivers nothing: $name", ({ enabled, optedOut = false, thread: overrides }) =>
  Effect.gen(function* () {
    const thread = { ...(yield* seed), ...overrides };
    const delivery = yield* MemoryDeliveryService.MemoryDeliveryService;
    yield* (yield* MemoryService.MemoryService).setThreadOptOut(threadId, optedOut);
    yield* remember("Package manager", "Install dependencies with pnpm, never npm.");
    const target = { thread, providerThreadId, providerInstanceId: claude };
    assert.deepEqual(yield* delivery.prepareSession(target), {});
    assert.deepEqual(
      yield* delivery.prepareTurn({ ...target, prompt: "How do I install dependencies?" }),
      {},
    );
  }).pipe(Effect.provide(layerTest(enabled))),
);

it.effect("keeps what a provider's memory tool stores until memory is turned off", () =>
  Effect.gen(function* () {
    const thread = yield* seed;
    const delivery = yield* MemoryDeliveryService.MemoryDeliveryService;
    const memories = yield* MemoryService.MemoryService;
    const settings = yield* ServerSettings.ServerSettingsService;
    const session = yield* delivery.prepareSession({
      thread,
      providerThreadId,
      providerInstanceId: copilot,
    });
    assert.equal(session.nativeMemoryMode, "bridge");
    const capture = session.onNativeMemoryCapture!;
    const longFact = `Migrations run before the server starts. ${"Details. ".repeat(600)}`;

    yield* capture({ subject: "deploys", fact: "Deploy with DB_PASSWORD=swordfish here" });
    assert.deepEqual(yield* memories.list(), []);
    yield* capture({ subject: "migrations", fact: longFact, citations: "src/main.ts:10" });
    yield* capture({
      subject: "imports",
      fact: "Import from subpaths.",
      citations: "AGENTS.md:4",
      reason: "The repository has no barrel files.",
    });
    yield* memories.setThreadOptOut(threadId, true);
    yield* capture({ subject: "secret plans", fact: "Launch slips to May." });
    yield* memories.setThreadOptOut(threadId, false);
    yield* settings.updateSettings({ memory: { enabled: false } });
    yield* capture({ subject: "tests", fact: "Tests run with vitest." });

    const saved = yield* memories.list();
    assert.sameMembers(
      saved.map(({ title }) => title),
      ["migrations", "imports"],
    );
    const imports = saved.find(({ title }) => title === "imports")!;
    assert.equal(
      imports.body,
      "Import from subpaths.\n\nReason: The repository has no barrel files.\n\nCitations: AGENTS.md:4",
    );
    assert.deepInclude(imports, {
      scope,
      kind: "fact",
      summary: "Import from subpaths.",
      origin: "copilot_hook",
      provenance: { threadId, runId, runOrdinal: 7 },
    });
  }).pipe(Effect.provide(layerTest())),
);
