import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  CAPABILITY_PROFILES_MAX,
  type CapabilityProfile,
} from "@t3tools/contracts/capabilityProfile";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CapabilityLimit } from "./CapabilityLimit.ts";
import { DispatchModeLimit } from "./DispatchModeLimit.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as PersistenceFixtures from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed for metadata commands"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  layerDatabase,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest), Layer.provide(layerDatabase)),
  ProviderReplayHarness.layerWithRegistry(
    { name: "dispatch-mode-limit" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: layerDatabase, runEffectWorker: false },
  ),
);

const supervised = { runtimeMode: "approval-required", interactionMode: "default" } as const;

const createThread = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${threadId}`),
      threadId,
      projectId: ProjectId.make("project:dispatch-mode-limit"),
      title: "Before",
      modelSelection: { instanceId, model: "gpt-5" },
      ...supervised,
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
  });

it.layer(layerTest)("DispatchModeLimit", (it) => {
  it.effect("refuses a limited command on a thread its user raised, and records nothing", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:limit-raised");
      yield* createThread(threadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise"),
        threadId,
        runtimeMode: "full-access",
      });
      const rename = {
        type: "thread.metadata.update",
        commandId: CommandId.make("rename"),
        threadId,
        title: "After",
      } as const;
      const refused = yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(refused._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "Before");

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower"),
        threadId,
        runtimeMode: "approval-required",
      });
      yield* orchestrator
        .dispatch(rename)
        .pipe(Effect.provideService(DispatchModeLimit, supervised));
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );

  it.effect("refuses to fork a source thread its user raised", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sourceThreadId = ThreadId.make("thread:limit-fork-source");
      const targetThreadId = ThreadId.make("thread:limit-fork-target");
      yield* createThread(sourceThreadId);
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-source"),
        threadId: sourceThreadId,
        runtimeMode: "full-access",
      });
      const fork = {
        type: "thread.fork",
        commandId: CommandId.make("fork"),
        sourceThreadId,
        targetThreadId,
        sourcePoint: { type: "latest_stable" },
        createdBy: "agent",
        creationSource: "mcp",
      } as const;
      const refused = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.ok(refused._tag === "OrchestratorThreadAboveModeLimitError");
      assert.equal(refused.threadId, sourceThreadId);
      assert.isNull(yield* projections.getThreadShell(targetThreadId));

      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower-source"),
        threadId: sourceThreadId,
        runtimeMode: "approval-required",
      });
      const retried = yield* orchestrator
        .dispatch(fork)
        .pipe(Effect.provideService(DispatchModeLimit, supervised), Effect.flip);
      assert.equal(retried._tag, "OrchestratorDispatchError");
    }),
  );
});

const layerPolicyDatabase = SqlitePersistence.layerMemory;
const layerWithCeiling = Layer.mergeAll(
  layerPolicyDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerPolicyDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "runtime-mode-ceiling" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerPolicyDatabase,
      runEffectWorker: false,
      managedPolicy: {
        schemaVersion: 1,
        organization: "Example Corp",
        limits: { maxRuntimeMode: "auto-accept-edits" },
      },
    },
  ),
);

const sendMessage = (threadId: ThreadId, id: string) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${id}`),
  threadId,
  messageId: MessageId.make(`message:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type: "start_immediately" as const },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** A thread that ran in full access before the policy arrived, as an import or an older build leaves it. */
const raiseBehindPolicy = (threadId: ThreadId) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const sink = yield* EventSink.EventSinkV2;
    yield* createThread(threadId);
    const { thread } = yield* orchestrator.getThreadRecords(threadId, []);
    yield* sink.write({
      events: [
        {
          id: EventId.make(`event:raise-behind-policy:${threadId}`),
          type: "thread.runtime-mode-updated",
          threadId,
          occurredAt: yield* DateTime.now,
          payload: { ...thread, runtimeMode: "full-access" },
        },
      ],
    });
  });

it.layer(layerWithCeiling)("runtime mode ceiling", (it) => {
  it.effect("refuses the user's own thread and mode changes above the ceiling", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-user");
      const create = {
        type: "thread.create",
        commandId: CommandId.make("create:ceiling-user:full"),
        threadId,
        projectId: ProjectId.make("project:dispatch-mode-limit"),
        title: "Full",
        modelSelection: { instanceId, model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      } as const;
      const refusedCreate = yield* orchestrator.dispatch(create).pipe(Effect.flip);
      assert.ok(refusedCreate._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refusedCreate.refused, "mode");
      assert.equal(refusedCreate.message, "Example Corp limits threads to Auto-accept edits.");
      assert.isNull(yield* projections.getThreadShell(threadId));

      yield* createThread(threadId);
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-user"),
          threadId,
          runtimeMode: "auto",
        })
        .pipe(Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("raise-to-ceiling:ceiling-user"),
        threadId,
        runtimeMode: "auto-accept-edits",
      });
      assert.equal((yield* projections.getThreadShell(threadId))?.runtimeMode, "auto-accept-edits");
    }),
  );

  it.effect("narrows an MCP caller's limit to the ceiling inside the lock", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-mcp");
      yield* createThread(threadId);
      const fullAccessCaller = { runtimeMode: "full-access", interactionMode: "default" } as const;
      const raise = yield* orchestrator
        .dispatch({
          type: "thread.runtime-mode.set",
          commandId: CommandId.make("raise:ceiling-mcp"),
          threadId,
          runtimeMode: "full-access",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(raise._tag, "OrchestratorRuntimeModeAboveCeilingError");

      const raisedThreadId = ThreadId.make("thread:ceiling-mcp-raised");
      yield* raiseBehindPolicy(raisedThreadId);
      const rename = yield* orchestrator
        .dispatch({
          type: "thread.metadata.update",
          commandId: CommandId.make("rename:ceiling-mcp"),
          threadId: raisedThreadId,
          title: "After",
        })
        .pipe(Effect.provideService(DispatchModeLimit, fullAccessCaller), Effect.flip);
      assert.equal(rename._tag, "OrchestratorThreadAboveModeLimitError");
      assert.equal((yield* projections.getThreadShell(raisedThreadId))?.title, "Before");
    }),
  );

  it.effect("refuses turns on a thread above the ceiling until its mode is lowered", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:ceiling-raised");
      yield* raiseBehindPolicy(threadId);

      const refused = yield* orchestrator
        .dispatch(sendMessage(threadId, "first"))
        .pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorRuntimeModeAboveCeilingError");
      assert.equal(refused.refused, "turn");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 0);

      // The user's own housekeeping and the way back down stay open.
      yield* orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("rename:ceiling-raised"),
        threadId,
        title: "After",
      });
      yield* orchestrator.dispatch({
        type: "thread.runtime-mode.set",
        commandId: CommandId.make("lower:ceiling-raised"),
        threadId,
        runtimeMode: "approval-required",
      });
      // Refusals record no receipt, so the same command goes through once the mode is lowered.
      yield* orchestrator.dispatch(sendMessage(threadId, "first"));
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 1);
      assert.equal((yield* projections.getThreadShell(threadId))?.title, "After");
    }),
  );
});

const reviewerInstanceId = ProviderInstanceId.make("codex-reviewer");
const offInstanceId = ProviderInstanceId.make("codex-off");
const layerProfileDatabase = SqlitePersistence.layerMemory;
const layerWithProfiles = Layer.mergeAll(
  layerProfileDatabase,
  ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provide(layerProfileDatabase),
  ),
  ProviderReplayHarness.layerWithRegistry(
    { name: "capability-limit" },
    ProviderAdapterRegistry.layerFromAdapters([
      adapter,
      {
        ...adapter,
        instanceId: reviewerInstanceId,
        openSession: ({ providerSessionId }) =>
          Effect.map(
            DateTime.now,
            (now) =>
              ({
                instanceId: reviewerInstanceId,
                driver: adapter.driver,
                providerSessionId,
                providerSession: PersistenceFixtures.makeProviderSession(providerSessionId, now, {
                  providerInstanceId: reviewerInstanceId,
                }),
                events: Stream.never,
              }) as unknown as ProviderAdapter.ProviderAdapterSessionRuntime,
          ),
      },
      { ...adapter, instanceId: offInstanceId },
    ]),
    {
      databaseLayer: layerProfileDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [reviewerInstanceId]: {
            driver: ProviderDriverKind.make("codex"),
            capabilityProfile: { preset: "reviewer" },
          },
          [offInstanceId]: {
            driver: ProviderDriverKind.make("codex"),
            capabilityProfile: { preset: "off" },
          },
        },
      },
    },
  ),
);

const profileProjectId = ProjectId.make("project:dispatch-mode-limit");
const callerId = ThreadId.make("thread:profiled-caller");
const under = (
  profile: CapabilityProfile,
  source: "thread" | "provider" = "thread",
  worktreePath: string | null = null,
) =>
  Effect.provideService(CapabilityLimit, {
    ceiling: [{ source, profile }],
    workspace: { threadId: callerId, projectId: profileProjectId, worktreePath },
  });

const threadCreate = (
  threadId: ThreadId,
  options: Partial<Extract<OrchestrationV2ServerCommand, { type: "thread.create" }>> = {},
) =>
  ({
    type: "thread.create",
    commandId: CommandId.make(`create:${threadId}`),
    threadId,
    projectId: profileProjectId,
    title: "Before",
    modelSelection: { instanceId, model: "gpt-5" },
    ...supervised,
    branch: null,
    worktreePath: null,
    createdBy: "agent",
    creationSource: "mcp",
    ...options,
  }) as const satisfies OrchestrationV2ServerCommand;

it.layer(layerWithProfiles)("CapabilityLimit", (it) => {
  it.effect("puts every thread a profiled call creates under its profile", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const profilesOf = (threadId: ThreadId) =>
        Effect.map(projections.getThreadShell(threadId), (shell) => shell?.capabilityProfiles);
      const implementer = { preset: "implementer" } as const;
      const deployer = { preset: "deployer" } as const;
      const reviewer = { preset: "reviewer" } as const;

      for (const [id, asked, source, stored] of [
        ["nothing", undefined, "thread", implementer],
        ["wider", [deployer], "thread", implementer],
        ["narrower", [reviewer], "thread", reviewer],
        ["by-provider", undefined, "provider", implementer],
      ] as const) {
        for (const starts of [false, true]) {
          const threadId = ThreadId.make(`thread:profiled-${id}-${starts}`);
          const initialMessage = {
            messageId: MessageId.make(`message:first-${threadId}`),
            text: "Look",
            titleSeed: "Look",
            attachments: [],
          };
          yield* orchestrator
            .dispatch(
              threadCreate(threadId, {
                ...(asked === undefined ? {} : { capabilityProfiles: [...asked] }),
                ...(starts ? { initialMessage } : {}),
              }),
            )
            .pipe(under(implementer, source));
          assert.deepEqual(yield* profilesOf(threadId), [stored], threadId);
        }
      }

      const crowdedId = ThreadId.make("thread:profiled-crowded");
      const capabilityProfiles = Array.from({ length: CAPABILITY_PROFILES_MAX }, (_, index) => ({
        deny: [`tool_${index}`],
      }));
      const crowded = yield* orchestrator
        .dispatch(threadCreate(crowdedId, { capabilityProfiles }))
        .pipe(under(implementer), Effect.exit);
      assert.isTrue(Exit.isFailure(crowded));
      assert.isNull(yield* projections.getThreadShell(crowdedId));

      const parentId = ThreadId.make("thread:profiled-parent");
      yield* orchestrator.dispatch(
        threadCreate(parentId, {
          modelSelection: { instanceId: reviewerInstanceId, model: "gpt-5" },
        }),
      );
      yield* orchestrator.dispatch(sendMessage(parentId, "profiled-parent"));
      const parent = yield* orchestrator.getThreadRecords(parentId, ["runs", "nodes"]);
      yield* orchestrator
        .dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate:profiled-parent"),
          parentThreadId: parentId,
          parentRunId: parent.runs[0]!.id,
          parentNodeId: parent.nodes[0]!.id,
          task: "Look",
          modelSelection: { instanceId, model: "gpt-5" },
          ...supervised,
          createdBy: "agent",
          creationSource: "mcp",
        })
        .pipe(under(implementer, "provider"));
      const { subagents } = yield* orchestrator.getThreadRecords(parentId, ["subagents"]);
      assert.deepEqual(yield* profilesOf(subagents[0]!.childThreadId!), [implementer]);
    }),
  );

  it.effect(
    "refuses to drive or fork a thread its profile does not cover, and records nothing",
    () =>
      Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const implementer = { preset: "implementer" } as const;
        const coveredId = ThreadId.make("thread:covered");
        const freeId = ThreadId.make("thread:free");
        yield* orchestrator.dispatch(threadCreate(freeId));
        yield* orchestrator.dispatch(
          threadCreate(coveredId, { capabilityProfiles: [implementer] }),
        );

        const fork = {
          type: "thread.fork",
          commandId: CommandId.make("fork:free"),
          sourceThreadId: freeId,
          targetThreadId: ThreadId.make("thread:free-fork"),
          sourcePoint: { type: "latest_stable" },
          createdBy: "agent",
          creationSource: "mcp",
        } as const;
        for (const command of [
          sendMessage(freeId, "free"),
          {
            type: "thread.metadata.update",
            commandId: CommandId.make("rename:free"),
            threadId: freeId,
            title: "After",
          },
          fork,
        ] as const satisfies ReadonlyArray<OrchestrationV2ServerCommand>) {
          const refused = yield* orchestrator
            .dispatch(command)
            .pipe(under(implementer), Effect.flip);
          assert.equal(refused._tag, "OrchestratorCapabilityRefusedError", command.type);
        }
        assert.equal((yield* projections.getThreadShell(freeId))?.title, "Before");
        assert.isNull(yield* projections.getThreadShell(fork.targetThreadId));
        assert.lengthOf((yield* orchestrator.getThreadRecords(freeId, ["runs"])).runs, 0);

        yield* orchestrator.dispatch(sendMessage(coveredId, "covered")).pipe(under(implementer));
        assert.lengthOf((yield* orchestrator.getThreadRecords(coveredId, ["runs"])).runs, 1);
      }),
  );

  it.effect("refuses to move a thread off the provider whose profile limits the caller", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const threadId = ThreadId.make("thread:on-reviewer-provider");
      yield* orchestrator.dispatch(
        threadCreate(threadId, {
          modelSelection: { instanceId: reviewerInstanceId, model: "gpt-5" },
        }),
      );
      const selectModel = (selected: ProviderInstanceId, id: string) =>
        orchestrator
          .dispatch({
            type: "thread.model-selection.set",
            commandId: CommandId.make(`select:${id}`),
            threadId,
            modelSelection: { instanceId: selected, model: "gpt-5-codex" },
          })
          .pipe(under({ preset: "reviewer" }, "provider"));

      yield* selectModel(reviewerInstanceId, "same");
      const refused = yield* selectModel(instanceId, "other").pipe(Effect.flip);
      assert.equal(refused._tag, "OrchestratorCapabilityRefusedError");
      const shell = yield* projections.getThreadShell(threadId);
      assert.equal(shell?.modelSelection.instanceId, reviewerInstanceId);
      assert.equal(shell?.modelSelection.model, "gpt-5-codex");

      yield* orchestrator.dispatch(sendMessage(threadId, "running"));
      const queue = (selected: ProviderInstanceId, id: string) =>
        orchestrator
          .dispatch({
            ...sendMessage(threadId, id),
            dispatchMode: { type: "queue_after_active" },
            modelSelection: { instanceId: selected, model: "gpt-5" },
          })
          .pipe(under({ preset: "reviewer" }, "provider"));
      const queuedElsewhere = yield* queue(instanceId, "queued-other").pipe(Effect.flip);
      assert.equal(queuedElsewhere._tag, "OrchestratorCapabilityRefusedError");
      yield* queue(reviewerInstanceId, "queued-same");
      assert.lengthOf((yield* orchestrator.getThreadRecords(threadId, ["runs"])).runs, 2);
    }),
  );

  it.effect("changes no queue where a message waits for a provider outside its profile", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const parentId = ThreadId.make("thread:mixed-queue-parent");
      const threadId = ThreadId.make("thread:mixed-queue");
      const onReviewer = { instanceId: reviewerInstanceId, model: "gpt-5" };
      yield* orchestrator.dispatch(threadCreate(parentId, { modelSelection: onReviewer }));
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("mixed-side-chat"),
        sourceThreadId: parentId,
        targetThreadId: threadId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      yield* orchestrator.dispatch(sendMessage(threadId, "mixed-running"));
      const limited = under({ preset: "reviewer" }, "provider");
      const waiting = (id: string) => ({
        ...sendMessage(threadId, `mixed-${id}`),
        dispatchMode: { type: "queue_after_active" as const },
      });
      const queue = Effect.map(
        orchestrator.getThreadRecords(threadId, ["runs", "messages"]),
        ({ runs, messages }) =>
          runs
            .filter(({ status }) => status === "queued")
            .toSorted((a, b) => (a.queuePosition ?? a.ordinal) - (b.queuePosition ?? b.ordinal))
            .map((run) => ({
              id: run.id,
              text: messages.find(({ id }) => id === run.userMessageId)?.text,
            })),
      );
      yield* orchestrator.dispatch(waiting("agents")).pipe(limited);
      yield* orchestrator.dispatch({
        ...waiting("users"),
        modelSelection: { instanceId, model: "gpt-5" },
      });
      // Its last message is within the profile, so only the one before it refuses another.
      yield* orchestrator.dispatch({ ...waiting("users-last"), modelSelection: onReviewer });
      const before = yield* queue;
      const [agents, users] = before;
      const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
      const active = runs.find(({ status }) => status !== "queued");
      if (agents === undefined || users === undefined || active === undefined) {
        return assert.fail("the thread should have one active and three queued runs");
      }
      const common = (id: string) => ({ threadId, commandId: CommandId.make(`mixed:${id}`) });
      const moveLast = {
        type: "queued-run.reorder",
        runId: agents.id,
        beforeRunId: null,
        ...common("move"),
      } as const;
      const edit = { type: "queued-run.edit", runId: agents.id, text: "Edited" } as const;
      const refused = [
        // Behind the user's message this one, which names no model, would run on that provider.
        moveLast,
        { ...edit, ...common("edit") },
        { type: "queued-run.cancel", runId: users.id, ...common("cancel") },
        {
          type: "queued-message.promote-to-steer",
          queuedRunId: users.id,
          targetRunId: active.id,
          ...common("steer"),
        },
        waiting("agents-again"),
        { type: "thread.archive", ...common("archive") },
        // Takes its side chat along, and with it the messages waiting there.
        { type: "thread.archive", ...common("archive-parent"), threadId: parentId },
      ] as const satisfies ReadonlyArray<OrchestrationV2ServerCommand>;
      for (const command of refused) {
        const error = yield* orchestrator.dispatch(command).pipe(limited, Effect.flip);
        assert.equal(error._tag, "OrchestratorCapabilityRefusedError", command.type);
      }
      assert.deepEqual(yield* queue, before);

      yield* orchestrator.dispatch({
        type: "queued-run.cancel",
        runId: users.id,
        ...common("user-cancels"),
      });
      yield* orchestrator.dispatch(waiting("agents-again")).pipe(limited);
      yield* orchestrator.dispatch(moveLast).pipe(limited);
      const elsewhere = yield* orchestrator
        .dispatch({
          ...edit,
          ...common("edit-elsewhere"),
          modelSelection: { instanceId, model: "gpt-5" },
        })
        .pipe(limited, Effect.flip);
      assert.equal(elsewhere._tag, "OrchestratorCapabilityRefusedError");
      yield* orchestrator.dispatch({ ...edit, ...common("edit") }).pipe(limited);
      assert.deepEqual(
        (yield* queue).map(({ text }) => text),
        ["mixed-users-last", "mixed-agents-again", "Edited"],
      );

      // Settling cancels what waits there unless a user wrote it.
      const settlingId = ThreadId.make("thread:mixed-queue-settling");
      yield* orchestrator.dispatch(threadCreate(settlingId, { modelSelection: onReviewer }));
      yield* orchestrator.dispatch(sendMessage(settlingId, "settling-running"));
      yield* orchestrator.dispatch({
        ...sendMessage(settlingId, "settling-waiting"),
        createdBy: "agent",
        creationSource: "mcp",
        dispatchMode: { type: "queue_after_active" },
        modelSelection: { instanceId, model: "gpt-5" },
      });
      const settling = (type: "thread.stop" | "thread.settle") =>
        orchestrator
          .dispatch({ type, commandId: CommandId.make(`mixed:${type}`), threadId: settlingId })
          .pipe(limited);
      yield* settling("thread.stop");
      const settled = yield* Effect.flip(settling("thread.settle"));
      assert.equal(settled._tag, "OrchestratorCapabilityRefusedError");
      const { runs: left } = yield* orchestrator.getThreadRecords(settlingId, ["runs"]);
      assert.deepEqual(
        left.map(({ status }) => status),
        ["interrupted", "queued"],
      );
    }),
  );

  it.effect("steers no turn while a message for a provider outside its profile waits", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:steered");
      const modelSelection = { instanceId: reviewerInstanceId, model: "gpt-5" };
      const onReviewer = { providerInstanceId: reviewerInstanceId };
      const sessionId = ProviderSessionId.make("session:steered");
      const providerThreadId = ProviderThreadId.make("provider-thread:steered");
      const runId = RunId.make("run:steered");
      const nodeId = NodeId.make("node:steered");
      const attemptId = RunAttemptId.make("attempt:steered");
      const turnId = ProviderTurnId.make("turn:steered");
      yield* orchestrator.dispatch(threadCreate(threadId, { modelSelection }));
      yield* sessions.open({
        threadId,
        providerSessionId: sessionId,
        modelSelection,
        runtimePolicy: { cwd: process.cwd(), ...supervised },
      });
      const event = { threadId, occurredAt: now };
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:session"),
        type: "provider-session.attached",
        payload: PersistenceFixtures.makeProviderSession(sessionId, now, onReviewer),
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:provider-thread"),
        type: "provider-thread.updated",
        payload: PersistenceFixtures.makeProviderThread(threadId, providerThreadId, now, {
          ...onReviewer,
          providerSessionId: sessionId,
        }),
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:run"),
        type: "run.created",
        payload: PersistenceFixtures.makeRun(threadId, runId, now, {
          ...onReviewer,
          modelSelection,
          providerThreadId,
          rootNodeId: nodeId,
          activeAttemptId: attemptId,
          status: "running",
        }),
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:node"),
        type: "node.updated",
        payload: PersistenceFixtures.makeNode(threadId, nodeId, now, {
          runId,
          kind: "root_turn",
          countsForRun: true,
          providerThreadId,
          providerTurnId: turnId,
        }),
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:attempt"),
        type: "run-attempt.created",
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          ...onReviewer,
          providerThreadId,
          providerTurnId: turnId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        ...event,
        id: EventId.make("steered:turn"),
        type: "provider-turn.updated",
        payload: {
          id: turnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: null,
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });

      const steer = (id: string) =>
        orchestrator
          .dispatch({
            ...sendMessage(threadId, `steered-${id}`),
            createdBy: "agent",
            creationSource: "mcp",
            dispatchMode: { type: "steer_active", targetRunId: runId },
          })
          .pipe(under({ preset: "reviewer" }, "provider"));
      yield* steer("alone");
      yield* orchestrator.dispatch({
        ...sendMessage(threadId, "steered-users"),
        dispatchMode: { type: "queue_after_active" },
        modelSelection: { instanceId, model: "gpt-5" },
      });
      const refused = yield* Effect.flip(steer("behind"));
      assert.equal(refused._tag, "OrchestratorCapabilityRefusedError");
      const { messages } = yield* orchestrator.getThreadRecords(threadId, ["messages"]);
      assert.deepEqual(
        messages.map(({ text }) => text),
        ["steered-alone", "steered-users"],
      );
    }),
  );

  it.effect("keeps the threads of a caller kept to its workspace in that workspace", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const kept = { preset: "implementer", paths: "workspace" } as const;
      for (const [id, elsewhere] of [
        ["project", { projectId: ProjectId.make("project:another") }],
        ["worktree", { worktreePath: "/another/worktree" }],
      ] as const) {
        const refused = yield* orchestrator
          .dispatch(threadCreate(ThreadId.make(`thread:kept-${id}`), elsewhere))
          .pipe(under(kept), Effect.flip);
        assert.equal(refused._tag, "OrchestratorCapabilityRefusedError", id);
      }
      yield* orchestrator.dispatch(threadCreate(ThreadId.make("thread:kept"))).pipe(under(kept));
    }),
  );

  const typed = (threadId: ThreadId, id: string) => ({
    ...sendMessage(threadId, id),
    outputSchema: { type: "object" },
  });
  const setProfiles = (threadId: ThreadId, id: string, profile?: CapabilityProfile) =>
    Effect.flatMap(Orchestrator.OrchestratorV2, (orchestrator) =>
      orchestrator.dispatch({
        type: "thread.capability-profiles.set",
        commandId: CommandId.make(`profiles:${id}`),
        threadId,
        capabilityProfiles: profile ? [profile] : [],
      }),
    );

  it.effect("takes no message that needs a typed result while T3 tools are off", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const runsOf = (threadId: ThreadId) =>
        Effect.map(orchestrator.getThreadRecords(threadId, ["runs"]), ({ runs }) => runs);
      const refusalOf = (command: OrchestrationV2ServerCommand) =>
        orchestrator.dispatch(command).pipe(
          Effect.flip,
          Effect.map((error) => {
            assert.ok(error._tag === "OrchestratorCapabilityRefusedError");
            return error.message;
          }),
        );

      const threadId = ThreadId.make("thread:typed-off");
      yield* orchestrator.dispatch(threadCreate(threadId));
      yield* setProfiles(threadId, "typed-off", { preset: "off" });
      const byThread = yield* refusalOf(typed(threadId, "typed"));
      assert.include(byThread, "T3 tools are off");
      assert.include(byThread, "under T3 tools in the thread's menu or settings");
      assert.lengthOf(yield* runsOf(threadId), 0);

      // A refusal records no receipt, so the same message goes through once T3 tools are back.
      yield* setProfiles(threadId, "typed-on");
      yield* orchestrator.dispatch(typed(threadId, "typed"));
      const queued = {
        ...typed(threadId, "queued"),
        dispatchMode: { type: "queue_after_active" as const },
      };
      yield* orchestrator.dispatch(queued);
      yield* setProfiles(threadId, "queued-off", { preset: "off" });
      const [, waiting] = yield* runsOf(threadId);
      yield* refusalOf({
        type: "queued-run.edit",
        commandId: CommandId.make("edit:typed-off"),
        threadId,
        runId: waiting!.id,
        text: "Edited",
      });
      yield* refusalOf({ ...typed(threadId, "queued-too"), dispatchMode: queued.dispatchMode });
      yield* orchestrator.dispatch({
        ...sendMessage(threadId, "untyped"),
        dispatchMode: queued.dispatchMode,
      });

      // A queued message runs on the provider that the ones before it leave the thread on.
      for (const [name, first, next] of [
        ["behind-off", instanceId, offInstanceId],
        ["behind-on", offInstanceId, instanceId],
      ] as const) {
        const behindId = ThreadId.make(`thread:typed-${name}`);
        const on = (id: ProviderInstanceId) => ({
          modelSelection: { instanceId: id, model: "gpt-5" },
        });
        yield* orchestrator.dispatch(threadCreate(behindId, on(first)));
        yield* orchestrator.dispatch(sendMessage(behindId, `running-${name}`));
        const { dispatchMode } = queued;
        yield* orchestrator.dispatch({
          ...sendMessage(behindId, `switches-${name}`),
          ...on(next),
          dispatchMode,
        });
        const last = { ...typed(behindId, `typed-${name}`), dispatchMode };
        const edit = (runId: RunId) => ({
          type: "queued-run.edit" as const,
          commandId: CommandId.make(`edit:${runId}:${name}`),
          threadId: behindId,
          runId,
          text: "Edited",
        });
        if (next === offInstanceId) {
          yield* refusalOf(last);
          continue;
        }
        yield* orchestrator.dispatch(last);
        yield* orchestrator.dispatch({
          ...sendMessage(behindId, `switches-back-${name}`),
          ...on(first),
          dispatchMode,
        });
        const [, switching, waitingBehind] = yield* runsOf(behindId);
        yield* orchestrator.dispatch(edit(waitingBehind!.id));
        yield* orchestrator.dispatch({ ...edit(switching!.id), ...on(first) });
        yield* refusalOf({ ...edit(waitingBehind!.id), commandId: CommandId.make("edit:behind") });
      }

      const stoppedId = ThreadId.make("thread:typed-stopped");
      yield* orchestrator.dispatch(threadCreate(stoppedId));
      yield* orchestrator.dispatch(typed(stoppedId, "typed-stopped"));
      yield* orchestrator.dispatch({
        type: "thread.stop",
        commandId: CommandId.make("stop:typed-stopped"),
        threadId: stoppedId,
      });
      yield* setProfiles(stoppedId, "typed-stopped", { preset: "off" });
      const [stopped] = yield* runsOf(stoppedId);
      yield* refusalOf({
        ...sendMessage(stoppedId, "continue-typed"),
        text: "",
        manualContinuationOfRunId: stopped!.id,
      });
      assert.lengthOf(yield* runsOf(stoppedId), 1);

      const providerThreadId = ThreadId.make("thread:typed-provider-off");
      const byProvider = yield* refusalOf(
        threadCreate(providerThreadId, {
          modelSelection: { instanceId: offInstanceId, model: "gpt-5" },
          initialMessage: {
            messageId: MessageId.make("message:typed-provider-off"),
            text: "Review it",
            attachments: [],
            outputSchema: { type: "object" },
          },
        }),
      );
      assert.include(byProvider, "Settings → Providers");
      assert.isNull(yield* projections.getThreadShell(providerThreadId));
    }),
  );

  it.effect("fails a waiting run that needs a typed result once T3 tools are off", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const threadId = ThreadId.make("thread:typed-off-late");
      yield* orchestrator.dispatch(threadCreate(threadId));
      yield* orchestrator.dispatch(typed(threadId, "typed-late"));
      yield* setProfiles(threadId, "typed-late", { preset: "off" });
      yield* worker.drain();
      const { runs, turnItems } = yield* orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        runs.map((run) => run.status),
        ["failed"],
      );
      const failure = turnItems.find((item) => item.type === "error");
      assert.ok(failure?.type === "error");
      assert.include(failure.failure.message, "T3 tools are off");
    }),
  );

  it.effect("a caller kept to its workspace acts only there or on threads it started", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const kept = { preset: "implementer", paths: "workspace" } as const;
      const projectId = ProjectId.make("project:another");
      const worktreePath = "/another/worktree";
      const launchedFrom = { threadId: callerId };
      const startedId = ThreadId.make("thread:driven-started");
      for (const [threadId, options, acts] of [
        [ThreadId.make("thread:driven-here"), {}, true],
        [callerId, { worktreePath }, true],
        [startedId, { worktreePath, launchedFrom }, true],
        [
          ThreadId.make("thread:driven-started-by-started"),
          { worktreePath: "/a/third/worktree", launchedFrom: { threadId: startedId } },
          true,
        ],
        [ThreadId.make("thread:driven-worktree"), { worktreePath }, false],
        [ThreadId.make("thread:driven-project"), { projectId }, false],
        [ThreadId.make("thread:driven-started-project"), { projectId, launchedFrom }, false],
      ] as const) {
        yield* orchestrator.dispatch(
          threadCreate(threadId, { capabilityProfiles: [kept], ...options }),
        );
        yield* Effect.forEach(
          [
            sendMessage(threadId, `driven-${threadId}`),
            {
              type: "thread.metadata.update" as const,
              commandId: CommandId.make(`rename:${threadId}`),
              threadId,
              title: "After",
            },
          ],
          (command) => orchestrator.dispatch(command).pipe(under(kept), Effect.exit),
        );
        const { thread, runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
        assert.deepEqual(
          [runs.length, thread.title],
          acts ? [1, "After"] : [0, "Before"],
          threadId,
        );
      }

      const preparingId = ThreadId.make("thread:driven-preparing");
      yield* orchestrator.dispatch(
        threadCreate(preparingId, {
          capabilityProfiles: [kept],
          launchedFrom,
          initialMessage: {
            messageId: MessageId.make("message:driven-preparing"),
            text: "Look",
            attachments: [],
            workspaceStrategy: { type: "worktree", baseRef: "main" },
          },
        }),
      );
      const asCaller = under(kept, "thread", worktreePath);
      for (const type of ["thread.archive", "thread.unarchive"] as const) {
        yield* orchestrator
          .dispatch({ type, commandId: CommandId.make(type), threadId: preparingId })
          .pipe(asCaller, Effect.exit);
      }
      yield* orchestrator
        .dispatch(sendMessage(preparingId, "driven-into-project-folder"))
        .pipe(asCaller, Effect.exit);
      const { thread, runs } = yield* orchestrator.getThreadRecords(preparingId, ["runs"]);
      assert.deepEqual(
        [thread.worktreePath, runs.map(({ status }) => status)],
        [null, ["cancelled"]],
      );
    }),
  );

  it.effect("refuses to archive a thread whose side chat its profile does not cover", () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const implementer = { preset: "implementer" } as const;
      const threadId = ThreadId.make("thread:with-side-chat");
      const sideChatId = ThreadId.make("thread:side-chat");
      yield* orchestrator.dispatch(threadCreate(threadId, { capabilityProfiles: [implementer] }));
      yield* orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("side-chat"),
        sourceThreadId: threadId,
        targetThreadId: sideChatId,
        sourcePoint: { type: "latest_stable" },
        sideChat: true,
        createdBy: "user",
        creationSource: "web",
      });
      const setProfiles = (id: string, capabilityProfiles: ReadonlyArray<CapabilityProfile>) =>
        orchestrator.dispatch({
          type: "thread.capability-profiles.set",
          commandId: CommandId.make(id),
          threadId: sideChatId,
          capabilityProfiles: [...capabilityProfiles],
        });
      const archive = orchestrator
        .dispatch({ type: "thread.archive", commandId: CommandId.make("archive"), threadId })
        .pipe(under(implementer));

      yield* setProfiles("widen-side-chat", []);
      const refused = yield* archive.pipe(Effect.flip);
      assert.ok(refused._tag === "OrchestratorCapabilityRefusedError");
      assert.equal(refused.threadId, sideChatId);
      assert.isNull((yield* projections.getThreadShell(sideChatId))?.archivedAt);

      yield* setProfiles("narrow-side-chat", [implementer]);
      yield* archive;
      assert.isNotNull((yield* projections.getThreadShell(sideChatId))?.archivedAt);
    }),
  );
});
