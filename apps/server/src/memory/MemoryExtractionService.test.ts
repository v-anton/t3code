import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  GuestShareId,
  type MemoryId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2RunStatus,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerSettings as Settings } from "@t3tools/contracts/settings";
import type { MemoryExtractionResult } from "@t3tools/provider-core/server/textGeneration";
import * as TextGenerationOperations from "@t3tools/provider-core/server/textGenerationOperations";
import { MemoryExtractionOutputSchema } from "@t3tools/provider-core/server/textGenerationPrompts";
import type { DeepPartial } from "@t3tools/shared/Struct";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeMessage,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as MemoryExtractionService from "./MemoryExtractionService.ts";
import * as MemoryService from "./MemoryService.ts";

const threadId = ThreadId.make("thread");
const project = ProjectId.make("project:notes");
const stalled = ProjectId.make("project:stalled");
const scope = { type: "project", scopeKey: "/work/notes" } as const;
const runIdOf = (ordinal: number) => RunId.make(`run-${ordinal}`);
const lesson = (topic: string) =>
  `The ${topic} tests fail outside UTC, so always run them with TZ=UTC set in the environment.`;

type Ops = MemoryExtractionResult["ops"];
const fact = (title: string, summary: string) => ({
  kind: "pitfall" as const,
  title,
  summary,
  body: `${summary} Details.`,
  cues: ["timezone failures"],
  symbols: [],
});

/** The model, faked where a provider would be called. */
interface FakeModel {
  readonly prompts: Array<string>;
  reply: Effect.Effect<Ops, TextGenerationError>;
}

const makeModel = (): FakeModel => ({ prompts: [], reply: Effect.succeed([]) });

const encodeReply = Schema.encodeSync(Schema.fromJsonString(MemoryExtractionOutputSchema));

const layerIdentities = Layer.succeed(
  RepositoryIdentityResolver.RepositoryIdentityResolver,
  RepositoryIdentityResolver.RepositoryIdentityResolver.of({
    resolve: (cwd) =>
      cwd === "/work/stalled"
        ? Effect.fail(new RepositoryIdentityResolver.RepositoryIdentityUnavailableError({ cwd }))
        : Effect.succeed(null),
  }),
);

const layerTest = (model: FakeModel, settings: DeepPartial<Settings> = {}) =>
  Layer.mergeAll(
    MemoryService.layer,
    ProjectionStore.layer,
    ProjectStore.layer,
    layerIdentities,
    ServerSettings.layerTest({ memory: { enabled: true }, ...settings }),
    ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-extraction-" }),
    Layer.succeed(
      TextGeneration.TextGeneration,
      TextGenerationOperations.fromRunner("Test", (request) =>
        Effect.suspend(() => {
          model.prompts.push(request.prompt);
          return model.reply;
        }).pipe(
          Effect.flatMap((ops) =>
            TextGenerationOperations.decodeJsonReply(request, "Test", encodeReply({ ops })),
          ),
        ),
      ),
    ),
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
    ),
  );

/** Runs one extraction in a service of its own, as after a restart. */
const extractNow = Effect.gen(function* () {
  yield* (yield* MemoryExtractionService.MemoryExtractionService).extractThreadNow(threadId);
}).pipe(Effect.provide(Layer.fresh(MemoryExtractionService.layer)));

const seedThread = Effect.fn("seedThread")(function* (
  overrides: Partial<OrchestrationV2AppThread> = {},
) {
  const projects = yield* ProjectStore.ProjectStoreV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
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
  const thread = makeThread(threadId, now, { projectId: project, ...overrides });
  yield* projections.apply(threadCreatedEvent("seed:thread", thread));
});

/** Stores a run's status and hands back the event that reports it. */
const setRun = Effect.fn("setRun")(function* (ordinal: number, status: OrchestrationV2RunStatus) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const known = yield* projections.getRun(threadId, runIdOf(ordinal));
  const event = runEvent(
    `run:${ordinal}:${status}`,
    known === undefined ? "run.created" : "run.updated",
    makeRun(threadId, runIdOf(ordinal), yield* DateTime.now, { ordinal, status }),
  );
  yield* projections.apply(event);
  return event;
});

const finishRun = Effect.fn("finishRun")(function* (
  ordinal: number,
  user: string,
  assistant = "Done.",
) {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const event = yield* setRun(ordinal, "completed");
  for (const [role, text] of [
    ["user", user],
    ["assistant", assistant],
  ] as const) {
    const id = MessageId.make(`message:${ordinal}:${role}`);
    const message = makeMessage(threadId, id, now, { runId: runIdOf(ordinal), role, text });
    yield* projections.apply(messageUpdatedEvent(`event:${id}`, message));
  }
  return event;
});

const remember = Effect.fn("remember")(function* (
  title: string,
  summary: string,
  scopeKey: string = scope.scopeKey,
) {
  const memories = yield* MemoryService.MemoryService;
  const saved = yield* memories.save({
    scope: { type: "project", scopeKey },
    kind: "decision",
    title,
    summary,
    body: summary,
  });
  return "memory" in saved ? saved.memory.id : yield* Effect.die(saved.outcome);
});

const statusOf = Effect.fn("statusOf")(function* (id: MemoryId) {
  const memories = yield* MemoryService.MemoryService;
  return (yield* memories.get([id]))[0]?.status;
});

const activeTitles = Effect.gen(function* () {
  const memories = yield* MemoryService.MemoryService;
  return (yield* memories.list({ status: "active" })).map((memory) => memory.title);
});

const parent = ThreadId.make("parent");
const lineage = { parentThreadId: parent, relationshipToParent: null, rootThreadId: parent };
it.effect.each<{
  readonly name: string;
  readonly calls: number;
  readonly optedOut?: boolean;
  readonly settings?: DeepPartial<Settings>;
  readonly thread?: Partial<OrchestrationV2AppThread>;
  readonly said?: readonly [string, string];
}>([
  { name: "a thread with something to learn", calls: 1 },
  { name: "the Labs setting off", calls: 0, settings: { memory: { enabled: false } } },
  {
    name: "learning from runs turned off",
    calls: 0,
    settings: { memory: { enabled: true, autoExtractEnabled: false } },
  },
  {
    name: "a daily limit of zero",
    calls: 0,
    settings: { memory: { enabled: true, dailyExtractCap: 0 } },
  },
  {
    name: "memory turned off for the project",
    calls: 0,
    settings: { projectSettingsOverrides: { [project]: { memoryEnabled: false } } },
  },
  { name: "a thread the user turned memory off for", calls: 0, optedOut: true },
  {
    name: "a delegated agent",
    calls: 0,
    thread: { lineage: { ...lineage, relationshipToParent: "subagent" } },
  },
  { name: "a side chat", calls: 0, thread: { lineage: { ...lineage, sideChat: true } } },
  { name: "a workflow step", calls: 0, thread: { lineage: { ...lineage, workflowStep: true } } },
  {
    name: "a thread shared with a guest",
    calls: 0,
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
  {
    name: "a thread a linked environment started",
    calls: 0,
    thread: { linkOrigin: { sessionId: "session", label: "Linked laptop" } },
  },
  { name: "a project Git cannot identify", calls: 0, thread: { projectId: stalled } },
  { name: "a short exchange", calls: 0, said: ["continue", "Sure, the build passes now."] },
  {
    name: "a slash command with long arguments",
    calls: 0,
    said: [`/review ${lesson("billing")}`, "ok"],
  },
])(
  "calls the model $calls times for $name",
  ({ calls, optedOut = false, settings, thread, said }) =>
    Effect.gen(function* () {
      const model = makeModel();
      yield* Effect.gen(function* () {
        yield* seedThread(thread);
        yield* (yield* MemoryService.MemoryService).setThreadOptOut(threadId, optedOut);
        const [user, assistant] = said ?? [lesson("billing")];
        yield* finishRun(1, user, assistant);
        yield* extractNow;
        assert.lengthOf(model.prompts, calls);
      }).pipe(Effect.provide(layerTest(model, settings)));
    }),
);

it.effect("reads back-to-back runs once, when the thread goes idle", () => {
  const model = makeModel();
  return Effect.gen(function* () {
    const service = yield* MemoryExtractionService.MemoryExtractionService;
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const handled = yield* Queue.unbounded<void>();
    const publish = Effect.fn("publish")(function* (event: OrchestrationV2DomainEvent) {
      yield* Queue.offer(events, event);
      yield* Queue.take(handled);
    });
    yield* seedThread();
    yield* service.start(
      Stream.fromQueue(events).pipe(
        // The signal is pulled only after the service handled the event before it.
        Stream.flatMap((event) =>
          Stream.concat(
            Stream.succeed(event),
            Stream.fromEffectDrain(Queue.offer(handled, undefined)),
          ),
        ),
      ),
      { idleDelay: "1 minute" },
    );
    const topics = ["billing", "invoice", "ledger"];
    for (const [index, topic] of topics.entries()) {
      yield* publish(yield* finishRun(index + 1, lesson(topic)));
      yield* TestClock.adjust("50 seconds");
    }
    yield* publish(yield* setRun(4, "running"));
    yield* TestClock.adjust("10 minutes");
    assert.lengthOf(model.prompts, 0);

    const asked = yield* Deferred.make<void>();
    const answer = yield* Deferred.make<Ops>();
    model.reply = Deferred.succeed(asked, undefined).pipe(Effect.andThen(Deferred.await(answer)));
    yield* publish(yield* finishRun(4, lesson("refund")));
    yield* TestClock.adjust("1 minute");
    yield* Deferred.await(asked);
    // The call is already paid for, so the next run must not cancel it.
    yield* publish(yield* setRun(5, "running"));
    // Waits for that call, then finds nothing left to read.
    const second = yield* service
      .extractThreadNow(threadId)
      .pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.succeed(answer, [
      { op: "add", scope: "project", ...fact("Billing tests", "Run them in UTC.") },
    ]);
    yield* Fiber.join(second);
    assert.lengthOf(model.prompts, 1);
    for (const topic of [...topics, "refund"]) assert.include(model.prompts[0], lesson(topic));
    assert.deepEqual(yield* activeTitles, ["Billing tests"]);
  }).pipe(Effect.provide(MemoryExtractionService.layer.pipe(Layer.provideMerge(layerTest(model)))));
});

it.effect("stops at the daily limit across restarts, and reads what it missed the next day", () => {
  const model = makeModel();
  return Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse("2026-12-24T23:00:00Z"));
    yield* seedThread();
    yield* finishRun(1, lesson("billing"));
    model.reply = Effect.fail(
      new TextGenerationError({ operation: "extractMemories", detail: "The model is down." }),
    );
    yield* extractNow;
    model.reply = Effect.succeed([]);
    yield* extractNow;
    assert.equal(model.prompts[1], model.prompts[0]);
    yield* finishRun(2, lesson("invoice"));
    yield* extractNow;
    assert.lengthOf(model.prompts, 2);

    yield* TestClock.adjust("2 hours");
    yield* extractNow;
    yield* extractNow;
    assert.lengthOf(model.prompts, 3);
    assert.include(model.prompts[2], lesson("invoice"));
    assert.notInclude(model.prompts[2], lesson("billing"));
  }).pipe(Effect.provide(layerTest(model, { memory: { enabled: true, dailyExtractCap: 2 } })));
});

it.effect("applies operations only to memories it showed the model, and stores no secret", () => {
  const model = makeModel();
  return Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    yield* seedThread();
    const port = yield* remember("Postgres port", "Local Postgres listens on port 5432.");
    const staging = yield* remember("Staging box", "Deploy previews to the staging box.");
    const unseen = yield* remember(
      "Other project",
      "Belongs to another repository.",
      "/work/other",
    );
    yield* finishRun(1, lesson("billing"));
    yield* finishRun(2, "We moved Postgres to 5439. The staging box is gone.");
    model.reply = Effect.succeed([
      { op: "add", scope: "project", ...fact("Billing tests", "Run them with TZ=UTC.") },
      { op: "supersede", targetId: port, ...fact("Postgres port", "It listens on port 5439.") },
      { op: "retract", targetId: staging, reason: "The box is gone." },
    ]);
    yield* extractNow;
    const kept = ["Billing tests", "Postgres port", "Other project"];
    assert.sameMembers(yield* activeTitles, kept);
    assert.equal(yield* statusOf(port), "superseded");
    assert.equal(yield* statusOf(staging), "retracted");
    const [hit] = yield* memories.search({ query: "billing tests", scopeKey: scope.scopeKey });
    const [added] = yield* memories.get([hit!.card.id]);
    assert.deepInclude(added, {
      scope,
      origin: "async_extract",
      provenance: { threadId, runId: runIdOf(2), runOrdinal: 2 },
    });

    yield* finishRun(3, lesson("ledger"));
    model.reply = Effect.succeed([
      { op: "retract", targetId: unseen, reason: "Made up." },
      { op: "supersede", targetId: "mem_invented", ...fact("Invented", "Replaces nothing.") },
      { op: "add", scope: "project", ...fact("Database", "Log in with password=swordfish1") },
    ]);
    yield* extractNow;
    assert.lengthOf(model.prompts, 2);
    assert.include(model.prompts[1], hit!.card.id);
    assert.notInclude(model.prompts[1], unseen);
    assert.sameMembers(yield* activeTitles, kept);
  }).pipe(Effect.provide(layerTest(model)));
});

it.effect("changes nothing when a run it read is rolled back before the model answers", () => {
  const model = makeModel();
  return Effect.gen(function* () {
    const context = yield* Effect.context<ProjectionStore.ProjectionStoreV2>();
    yield* seedThread();
    yield* finishRun(1, lesson("billing"));
    yield* finishRun(2, lesson("invoice"));
    const staging = yield* remember("Staging box", "Deploy previews to the staging box.");
    const ops: Ops = [
      { op: "add", scope: "project", ...fact("Billing tests", "Run them with TZ=UTC.") },
      { op: "retract", targetId: staging, reason: "The box is gone." },
    ];
    model.reply = setRun(2, "rolled_back").pipe(
      Effect.orDie,
      Effect.provide(context),
      Effect.as(ops),
    );
    yield* extractNow;
    assert.lengthOf(model.prompts, 1);
    assert.deepEqual(yield* activeTitles, ["Staging box"]);

    // The run that stayed is read again, because nothing it taught was kept.
    model.reply = Effect.succeed(ops);
    yield* extractNow;
    assert.include(model.prompts[1], lesson("billing"));
    assert.notInclude(model.prompts[1], lesson("invoice"));
    assert.deepEqual(yield* activeTitles, ["Billing tests"]);
  }).pipe(Effect.provide(layerTest(model)));
});

it.effect("reads a run again when the extraction that covered it is rolled back", () => {
  const model = makeModel();
  return Effect.gen(function* () {
    yield* seedThread();
    yield* finishRun(1, lesson("billing"));
    yield* finishRun(2, lesson("invoice"));
    yield* extractNow;
    yield* extractNow;
    assert.lengthOf(model.prompts, 1);

    yield* setRun(2, "rolled_back");
    yield* extractNow;
    assert.lengthOf(model.prompts, 2);
    assert.include(model.prompts[1], lesson("billing"));
    assert.notInclude(model.prompts[1], lesson("invoice"));
  }).pipe(Effect.provide(layerTest(model)));
});

it.effect.each(["everywhere", "for the thread"])(
  "saves nothing when memory is turned off %s before the model answers",
  (where) => {
    const model = makeModel();
    return Effect.gen(function* () {
      const settings = yield* ServerSettings.ServerSettingsService;
      const memories = yield* MemoryService.MemoryService;
      yield* seedThread();
      yield* finishRun(1, lesson("billing"));
      const turnOff =
        where === "everywhere"
          ? settings.updateSettings({ memory: { enabled: false } }).pipe(Effect.orDie)
          : memories.setThreadOptOut(threadId, true).pipe(Effect.orDie);
      model.reply = turnOff.pipe(
        Effect.as([
          { op: "add", scope: "project", ...fact("Billing tests", "Run them with TZ=UTC.") },
        ] satisfies Ops),
      );
      yield* extractNow;
      assert.lengthOf(model.prompts, 1);
      assert.deepEqual(yield* activeTitles, []);
    }).pipe(Effect.provide(layerTest(model)));
  },
);
