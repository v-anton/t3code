import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthSessionId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  RpcClientId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2DomainEvent,
  OrchestrationV2ThreadShell,
  OrchestrationV2ThreadVisit,
} from "@t3tools/contracts/orchestrationV2";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { RelayAgentActivityState } from "@t3tools/contracts/relay";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as EnvironmentKeys from "../cloud/environmentKeys.ts";
import {
  AGENT_ACTIVITY_ALERTS_SECRET,
  AGENT_ACTIVITY_PENDING_REMOVALS_SECRET,
  PUBLISH_AGENT_ACTIVITY_SECRET,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_ISSUER_SECRET,
  RELAY_URL_SECRET,
} from "../cloud/config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AgentAwarenessRelay from "./AgentAwarenessRelay.ts";

const THREAD_ID = ThreadId.make("relay-thread");
const SECOND_THREAD_ID = ThreadId.make("relay-thread-2");
const PROJECT_ID = ProjectId.make("relay-project");
const NOW = "2026-09-04T12:00:00.000Z";

function shell(overrides: Partial<OrchestrationV2ThreadShell> = {}): OrchestrationV2ThreadShell {
  return {
    id: THREAD_ID,
    projectId: PROJECT_ID,
    title: "Thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
    modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "test-model" },
    runtimeMode: "full-access",
    interactionMode: "default",
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: THREAD_ID, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    activeRunId: null,
    latestVisibleMessage: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    lastVisitedAt: null,
    deletedAt: null,
    branch: null,
    linkedPullRequest: null,
    status: "running",
    activityRunStatus: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
    latestRunId: null,
    latestRunRequestedAt: null,
    latestRunStartedAt: null,
    latestRunCompletedAt: null,
    latestUserMessageAt: null,
    createdAt: DateTime.makeUnsafe(NOW),
    updatedAt: DateTime.makeUnsafe(NOW),
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    pinnedAt: null,
    ...overrides,
  };
}

const CHILD_THREAD_ID = ThreadId.make("relay-child-thread");

function waitingChild(
  overrides: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell {
  return shell({
    id: CHILD_THREAD_ID,
    title: "Child",
    lineage: {
      rootThreadId: THREAD_ID,
      parentThreadId: THREAD_ID,
      relationshipToParent: "subagent",
    },
    createdBy: "agent",
    creationSource: "mcp",
    activityRunStatus: "running",
    pendingRuntimeRequest: {
      id: RuntimeRequestId.make("child-request"),
      kind: "command",
      createdAt: DateTime.makeUnsafe(NOW),
    },
    ...overrides,
  });
}

const PublishPayload = Schema.Struct({
  state: Schema.NullOr(RelayAgentActivityState),
  proof: Schema.String,
});
const decodePublishPayload = Schema.decodeUnknownSync(Schema.fromJsonString(PublishPayload));
const decodeProofClaims = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ jti: Schema.String })),
);

interface Publication {
  readonly url: string;
  readonly authorization: string | null;
  readonly state: RelayAgentActivityState | null;
  readonly proofId: string;
}

describe("startup agent activity", () => {
  it("publishes active work and only terminal runs completed after startup", () => {
    const startedAt = DateTime.toEpochMillis(DateTime.makeUnsafe(NOW));
    const oldCompleted = ThreadId.make("old-completed");
    const newCompleted = ThreadId.make("new-completed");
    const oldFailed = ThreadId.make("old-failed");
    const newFailed = ThreadId.make("new-failed");
    const ids = AgentAwarenessRelay.resolveAgentAwarenessRelayActiveThreadIds({
      environmentId: EnvironmentId.make("relay-env"),
      startedAt,
      projects: [{ id: PROJECT_ID, title: "Project" }],
      threads: [
        shell(),
        shell({
          id: oldCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newCompleted,
          status: "completed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({
          id: oldFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T11:59:00.000Z"),
        }),
        shell({
          id: newFailed,
          status: "failed",
          latestRunCompletedAt: DateTime.makeUnsafe("2026-09-04T12:00:01.000Z"),
        }),
        shell({ id: ThreadId.make("idle"), status: "idle" }),
        shell({ id: ThreadId.make("missing-project"), projectId: ProjectId.make("missing") }),
      ],
    });
    assert.deepStrictEqual(ids, [THREAD_ID, newCompleted, newFailed]);
  });
});

const layerPresence = (settings: Parameters<typeof ServerSettings.layerTest>[0]) =>
  BackgroundPolicy.layer.pipe(
    Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
    Layer.provideMerge(ServerSettings.layerTest(settings)),
  );

const makeTestRelay = Effect.fnUntraced(function* (
  options: {
    readonly respond?: (attempt: number, publication: Publication) => Response | Promise<Response>;
    readonly linked?: boolean;
    readonly readShell?: (threadId: ThreadId) => Effect.Effect<OrchestrationV2ThreadShell | null>;
    readonly domainEvents?: Stream.Stream<OrchestrationV2DomainEvent>;
    readonly catchUpThreads?: ReadonlyArray<OrchestrationV2ThreadShell>;
    readonly sharedSecrets?: ServerSecretStore.ServerSecretStore["Service"];
    /** By default the setting is off, so presence changes nothing. */
    readonly presence?: Layer.Layer<
      BackgroundPolicy.BackgroundPolicy | ServerSettings.ServerSettingsService
    >;
  } = {},
) {
  const layerPlatform = Layer.mergeAll(NodeServices.layer, NodeCrypto.layer);
  const configContext = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3code-agent-awareness-relay-test-",
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  const layerConfig = Layer.succeedContext(configContext);
  const layerSecretStore = ServerSecretStore.layer.pipe(
    Layer.provide(layerConfig),
    Layer.provide(layerPlatform),
  );
  const baseSecrets =
    options.sharedSecrets ??
    (yield* ServerSecretStore.ServerSecretStore.pipe(Effect.provide(layerSecretStore)));
  if (options.sharedSecrets === undefined && options.linked !== false) {
    yield* baseSecrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* baseSecrets.set(
      RELAY_URL_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ISSUER_SECRET,
      new TextEncoder().encode("https://relay.example.test"),
    );
    yield* baseSecrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-1"),
    );
  }
  const secretReads: string[] = [];
  const secrets = ServerSecretStore.ServerSecretStore.of({
    ...baseSecrets,
    get: (name) =>
      Effect.sync(() => {
        secretReads.push(name);
      }).pipe(Effect.andThen(baseSecrets.get(name))),
  });
  const currentShell = yield* Ref.make<OrchestrationV2ThreadShell | null>(shell());
  const shellReads: ThreadId[] = [];
  const catchUp = { activitySnapshotReads: 0 };
  const threads: AgentAwarenessRelay.AgentAwarenessSource["threads"] = {
    getAgentAwarenessSnapshot: (threadId) =>
      threadId === undefined
        ? Effect.sync(() => {
            catchUp.activitySnapshotReads += 1;
            return { threads: options.catchUpThreads ?? [] };
          })
        : Effect.sync(() => shellReads.push(threadId)).pipe(
            Effect.andThen(options.readShell?.(threadId) ?? Ref.get(currentShell)),
            Effect.map((thread) => ({ threads: thread === null ? [] : [thread] })),
          ),
    streamReactorEvents: () => options.domainEvents ?? Stream.empty,
  };
  const publications: Publication[] = [];
  const fetch: typeof globalThis.fetch = Object.assign(
    (
      input: Parameters<typeof globalThis.fetch>[0],
      init?: Parameters<typeof globalThis.fetch>[1],
    ) => {
      const body = init?.body;
      if (typeof body !== "string" && !(body instanceof Uint8Array)) {
        return Promise.reject(new Error("Expected a serialized activity publish payload"));
      }
      const payload = decodePublishPayload(
        typeof body === "string" ? body : new TextDecoder().decode(body),
      );
      const claims = Buffer.from(payload.proof.split(".")[1] ?? "", "base64url").toString();
      const publication: Publication = {
        url: String(input),
        authorization: new Headers(init?.headers).get("authorization"),
        state: payload.state,
        proofId: decodeProofClaims(claims).jti,
      };
      publications.push(publication);
      try {
        return Promise.resolve(
          options.respond?.(publications.length, publication) ??
            Response.json({ ok: true, deliveries: [] }),
        );
      } catch (error) {
        return Promise.reject(error);
      }
    },
    { preconnect: () => {} },
  );
  const currentProject = yield* Ref.make<Project>({
    id: PROJECT_ID,
    title: "Project",
    workspaceRoot: "/workspace",
    defaultModelSelection: null,
    scripts: [],
    createdAt: NOW,
    updatedAt: NOW,
    deletedAt: null,
  });
  const projects: AgentAwarenessRelay.AgentAwarenessSource["projects"] = {
    snapshot: Ref.get(currentProject).pipe(
      Effect.map((project) => ({ projects: [project], updatedAt: NOW })),
    ),
    getById: () => Ref.get(currentProject).pipe(Effect.asSome),
  };
  const layerSecrets = Layer.succeed(ServerSecretStore.ServerSecretStore, secrets);
  const relay = yield* AgentAwarenessRelay.makeWithSource({ threads, projects }).pipe(
    Effect.provide(
      Layer.mergeAll(
        EnvironmentKeys.layer,
        ServerEnvironment.layerIdentity,
        FetchHttpClient.layer,
      ).pipe(
        Layer.provideMerge(layerSecrets),
        Layer.provide(layerConfig),
        Layer.provide(layerPlatform),
        Layer.merge(options.presence ?? layerPresence({ holdPhoneAlertsWhileActive: false })),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(layerPlatform),
  );
  return {
    relay,
    secrets,
    secretReads,
    currentShell,
    currentProject,
    shellReads,
    publications,
    catchUp,
  };
});

describe("AgentAwarenessRelay", () => {
  it.effect.each(["command", "user_input"] as const)(
    "publishes a second top-level %s wait that replaces the first",
    (kind) =>
      Effect.gen(function* () {
        const { relay, currentShell, publications } = yield* makeTestRelay();
        const waitOn = (id: string, at: string) => {
          const time = DateTime.makeUnsafe(at);
          return Ref.set(
            currentShell,
            shell({
              updatedAt: time,
              pendingRuntimeRequest: { id: RuntimeRequestId.make(id), kind, createdAt: time },
            }),
          );
        };
        yield* waitOn("request-a", NOW);
        yield* relay.publishThread(THREAD_ID);
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* waitOn("request-b", "2026-09-04T12:01:00.000Z");
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.updatedAt, "2026-09-04T12:01:00.000Z");
      }),
  );

  it.effect("publishes the parent as needing approval while its subagent waits", () =>
    Effect.gen(function* () {
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [THREAD_ID, shell({ status: "running" })],
          [CHILD_THREAD_ID, waitingChild({ pendingRuntimeRequest: null })],
        ]),
      );
      const setShell = (next: OrchestrationV2ThreadShell) =>
        Ref.update(shells, (current) => new Map(current).set(next.id, next));
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setShell(shell({ status: "completed" }));
      yield* setShell(waitingChild());
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);
      assert.isTrue(publications[1]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[1]?.state?.phase, "waiting_for_approval");

      // A rename keeps the same request's alert time, so the phone doesn't re-alert.
      yield* setShell(
        shell({
          status: "completed",
          title: "Renamed thread",
          updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
        }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.threadTitle, "Renamed thread");
      assert.equal(publications[2]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      // A second child's approval temporarily takes over the parent's alert.
      const later = DateTime.makeUnsafe("2026-09-04T12:02:00.000Z");
      const sibling = waitingChild({
        id: SECOND_THREAD_ID,
        updatedAt: later,
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("sibling-request"),
          kind: "command",
          createdAt: later,
        },
      });
      yield* setShell(sibling);
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[3]?.state?.updatedAt, DateTime.formatIso(later));
      yield* setShell({ ...sibling, activityRunStatus: null, pendingRuntimeRequest: null });
      yield* relay.publishThread(SECOND_THREAD_ID);
      assert.equal(publications[4]?.state?.phase, "waiting_for_approval");
      assert.equal(publications[4]?.state?.updatedAt, publications[1]?.state?.updatedAt);

      yield* setShell(waitingChild({ pendingRuntimeRequest: null }));
      yield* relay.publishThread(CHILD_THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 6);
      assert.equal(publications[5]?.state?.phase, "completed");
    }),
  );

  it.effect("alerts once while a finished subagent waits on the user to act", () =>
    Effect.gen(function* () {
      const login = { taskId: "login", kind: "command" as const, awaited: true as const };
      const shells = yield* Ref.make(
        new Map<ThreadId, OrchestrationV2ThreadShell>([
          [
            THREAD_ID,
            shell({
              status: "completed",
              pendingBackgroundTasks: [
                { taskId: "child", kind: "subagent", childThreadId: CHILD_THREAD_ID },
              ],
            }),
          ],
          [CHILD_THREAD_ID, waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null })],
        ]),
      );
      const setChild = (overrides: Partial<OrchestrationV2ThreadShell>) =>
        Ref.update(shells, (current) =>
          new Map(current).set(
            CHILD_THREAD_ID,
            waitingChild({ activityRunStatus: null, pendingRuntimeRequest: null, ...overrides }),
          ),
        );
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) =>
          Ref.get(shells).pipe(Effect.map((current) => current.get(threadId) ?? null)),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* setChild({ pendingBackgroundTasks: [{ ...login, needsUserAction: true }] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "waiting_for_input"],
      );

      // Roster churn on the same wait does not alert again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true },
          { taskId: "dev", kind: "command" },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:01:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 2);

      // A newer mark behind the first one in the roster is a new wait and alerts again.
      yield* setChild({
        pendingBackgroundTasks: [
          { ...login, needsUserAction: true, needsUserActionAt: "2026-09-04T12:00:10.000Z" },
          {
            taskId: "dev",
            kind: "command",
            awaited: true,
            needsUserAction: true,
            needsUserActionAt: "2026-09-04T12:00:20.000Z",
          },
        ],
        updatedAt: DateTime.makeUnsafe("2026-09-04T12:02:00.000Z"),
      });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state?.phase, "waiting_for_input");
      assert.equal(publications[2]?.state?.updatedAt, "2026-09-04T12:02:00.000Z");

      yield* setChild({ pendingBackgroundTasks: [] });
      yield* relay.publishThread(CHILD_THREAD_ID);
      assert.equal(publications.length, 4);
      assert.equal(publications[3]?.state?.phase, "running");
    }),
  );

  it.effect("publishes the parent as needing input when its subagent raises a secret card", () =>
    Effect.gen(function* () {
      const now = DateTime.makeUnsafe(NOW);
      const child = waitingChild({
        pendingRuntimeRequest: {
          id: RuntimeRequestId.make("child-secret-card"),
          kind: "user_input",
          createdAt: now,
          blocking: true,
          userOnly: true,
        },
      });
      const parent = shell({ status: "completed" });
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, publications } = yield* makeTestRelay({
        readShell: (threadId) => Effect.succeed(threadId === child.id ? child : parent),
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const runId = RunId.make("run:child-secret-card");
      // Recording a secret card emits only this event for the child.
      yield* Queue.offer(events, {
        id: EventId.make("event:child-secret-card"),
        type: "turn-item.updated",
        threadId: CHILD_THREAD_ID,
        runId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("child-secret-card"),
          threadId: CHILD_THREAD_ID,
          runId,
          nodeId: NodeId.make("node:child-secret-card"),
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "waiting",
          title: "SMS code",
          startedAt: now,
          completedAt: null,
          updatedAt: now,
          type: "secret_request",
          label: "SMS code",
          reason: "The agent needs the code.",
          secretStatus: "pending",
        },
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 1);
      assert.isTrue(publications[0]?.url.includes(`/threads/${THREAD_ID}/`) ?? false);
      assert.equal(publications[0]?.state?.phase, "waiting_for_input");
    }),
  );

  it.effect("reads a tool completion only when it can end background work", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, shellReads, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      const send = (event: OrchestrationV2DomainEvent) =>
        Queue.offer(events, event).pipe(
          Effect.andThen(Queue.take(pulls)),
          Effect.andThen(relay.drain),
        );
      const now = yield* DateTime.now;
      const runId = RunId.make("run:foreground");
      const base = { threadId: THREAD_ID, occurredAt: now };
      const tool = {
        ...base,
        id: EventId.make("event:command"),
        type: "turn-item.updated",
        payload: {
          id: TurnItemId.make("command"),
          type: "command_execution",
          threadId: THREAD_ID,
          runId,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          title: null,
          input: "pwd",
          status: "completed",
          startedAt: now,
          completedAt: now,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const run = {
        ...base,
        id: EventId.make("event:running"),
        type: "run.updated",
        payload: {
          id: runId,
          threadId: THREAD_ID,
          ordinal: 1,
          providerInstanceId: ProviderInstanceId.make("codex"),
          modelSelection: shell().modelSelection,
          providerThreadId: null,
          userMessageId: MessageId.make("message:run"),
          rootNodeId: null,
          activeAttemptId: null,
          status: "running",
          requestedAt: now,
          startedAt: now,
          completedAt: null,
          checkpointId: null,
          contextHandoffId: null,
        },
      } satisfies OrchestrationV2DomainEvent;
      yield* send(tool);
      assert.lengthOf(shellReads, 1);
      yield* send(run);
      yield* send(tool);
      assert.lengthOf(shellReads, 2);
      yield* send({ ...run, payload: { ...run.payload, status: "completed", completedAt: now } });
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* send(tool);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state?.phase, "completed");
    }),
  );

  it.effect("coalesces queued updates and reruns a thread dirtied during publishing", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const rerunStarted = yield* Deferred.make<void>();
      const releaseRerun = yield* Deferred.make<void>();
      const processed: Array<{ threadId: ThreadId; revision: number }> = [];
      let revision = 1;
      const worker = yield* AgentAwarenessRelay.makeAgentAwarenessPublishWorker((threadId) =>
        Effect.gen(function* () {
          const currentRevision = revision;
          const index = processed.length;
          processed.push({ threadId, revision: currentRevision });
          if (index === 0) {
            yield* Deferred.succeed(started, undefined);
            yield* Deferred.await(release);
          } else if (threadId === THREAD_ID) {
            yield* Deferred.succeed(rerunStarted, undefined);
            yield* Deferred.await(releaseRerun);
          }
        }),
      );
      yield* worker.enqueue(THREAD_ID);
      yield* Deferred.await(started);
      revision = 2;
      for (let i = 0; i < 100; i++) {
        yield* worker.enqueue(SECOND_THREAD_ID);
        yield* worker.enqueue(THREAD_ID);
      }
      const drained = yield* Deferred.make<void>();
      const draining = yield* worker.drain.pipe(
        Effect.andThen(Deferred.succeed(drained, undefined)),
        Effect.forkChild,
      );
      yield* Deferred.succeed(release, undefined);
      yield* Deferred.await(rerunStarted);
      assert.isFalse(yield* Deferred.isDone(drained));
      yield* Deferred.succeed(releaseRerun, undefined);
      yield* Fiber.join(draining);
      assert.deepEqual(processed, [
        { threadId: THREAD_ID, revision: 1 },
        { threadId: SECOND_THREAD_ID, revision: 2 },
        { threadId: THREAD_ID, revision: 2 },
      ]);
    }),
  );

  it.effect("deduplicates state and republishes title changes", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(
        currentShell,
        shell({ updatedAt: DateTime.makeUnsafe("2026-09-04T13:00:00Z") }),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* Ref.set(currentShell, shell({ title: "Renamed thread" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
      assert.equal(publications[1]?.state?.threadTitle, "Renamed thread");
    }),
  );

  it.effect(
    "re-publishes a long running thread every few minutes so its card never goes stale",
    () =>
      Effect.gen(function* () {
        const { relay, publications } = yield* makeTestRelay({
          respond: (attempt) =>
            attempt === 3
              ? new Response("unavailable", { status: 503 })
              : Response.json({ ok: true, deliveries: [] }),
        });
        yield* relay.start();
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("3 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 1);

        yield* TestClock.adjust("1 minute");
        yield* relay.drain;
        assert.equal(publications.length, 2);
        assert.equal(publications[1]?.state?.phase, "running");
        assert.notEqual(publications[1]?.state?.updatedAt, publications[0]?.state?.updatedAt);

        // A heartbeat the relay rejects is retried, not left for the next sweep.
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, 3);
        yield* TestClock.adjust("1 second");
        yield* relay.drain;
        assert.equal(publications.length, 4);
        assert.equal(publications[3]?.state?.phase, "running");
      }),
  );

  it.effect(
    "re-reads a waiting thread without repeating its alert, so renames still reach it",
    () =>
      Effect.gen(function* () {
        const { relay, currentShell, currentProject, publications } = yield* makeTestRelay();
        yield* relay.start();
        yield* Ref.set(
          currentShell,
          shell({
            pendingRuntimeRequest: {
              id: RuntimeRequestId.make("parent-request"),
              kind: "command",
              createdAt: DateTime.makeUnsafe(NOW),
            },
          }),
        );
        yield* relay.publishThread(THREAD_ID);
        assert.equal(publications[0]?.state?.phase, "waiting_for_approval");
        const before = publications.length;
        // A later thread event moves the thread's time without changing the wait.
        yield* Ref.update(currentShell, (thread) =>
          thread === null
            ? null
            : { ...thread, updatedAt: DateTime.makeUnsafe("2026-09-04T12:00:00.013Z") },
        );
        yield* TestClock.adjust("12 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before);

        // A project rename emits no thread event; the sweep picks it up with the wait's own time.
        yield* Ref.update(currentProject, (project) => ({ ...project, title: "Renamed project" }));
        yield* TestClock.adjust("4 minutes");
        yield* relay.drain;
        assert.equal(publications.length, before + 1);
        assert.equal(publications[before]?.state?.projectTitle, "Renamed project");
        assert.equal(publications[before]?.state?.updatedAt, publications[0]?.state?.updatedAt);
      }),
  );

  it.effect("publishes a tombstone when a completed thread is settled through a domain event", () =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
      const pulls = yield* Queue.unbounded<void>();
      const { relay, currentShell, publications } = yield* makeTestRelay({
        domainEvents: Stream.fromEffectRepeat(
          Queue.offer(pulls, undefined).pipe(Effect.andThen(Queue.take(events))),
        ),
      });
      yield* relay.start();
      yield* Queue.take(pulls);
      yield* relay.publishThread(THREAD_ID);
      const terminal = shell({ status: "completed" });
      yield* Ref.set(currentShell, terminal);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[1]?.state?.phase, "completed");

      const now = yield* DateTime.now;
      const settled = {
        ...terminal,
        settledOverride: "settled" as const,
        settledAt: now,
        lastVisitedAt: null,
      };
      yield* Ref.set(currentShell, settled);
      yield* Queue.offer(events, {
        id: EventId.make("event:settled"),
        type: "thread.settled",
        threadId: THREAD_ID,
        occurredAt: now,
        payload: settled,
      });
      yield* Queue.take(pulls);
      yield* relay.drain;
      assert.equal(publications.length, 2);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.equal(publications[2]?.state, null);
    }),
  );

  it.effect("holds a completion through a continuation gap, then publishes it once", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, shell());
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running"],
      );

      yield* Ref.set(currentShell, shell({ status: "completed" }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 1);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase),
        ["running", "completed"],
      );
    }),
  );

  it.effect("publishes a side chat's result but not its running state", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      const sideChat = (overrides: Partial<OrchestrationV2ThreadShell> = {}) =>
        shell({
          lineage: {
            rootThreadId: SECOND_THREAD_ID,
            parentThreadId: SECOND_THREAD_ID,
            relationshipToParent: "fork",
            sideChat: true,
          },
          ...overrides,
        });
      const latestRunCompletedAt = DateTime.makeUnsafe(NOW);
      const publish = Effect.fnUntraced(function* (next: OrchestrationV2ThreadShell) {
        yield* Ref.set(currentShell, next);
        yield* relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* relay.drain;
      });
      const completed = sideChat({ status: "completed", latestRunCompletedAt });
      const resumed = sideChat({ activeRunId: RunId.make("next-run") });
      const resumeDuringHold = Effect.gen(function* () {
        yield* Ref.set(currentShell, completed);
        yield* relay.publishThread(THREAD_ID);
        yield* publish(resumed);
      });
      yield* publish(sideChat());
      // The relay never saw a result that is still held, so its next run has nothing to clear.
      yield* resumeDuringHold;
      assert.equal(publications.length, 0);
      yield* publish(completed);
      // Its next run clears the result at once, so even a quick one alerts again.
      yield* Ref.set(currentShell, resumed);
      yield* relay.publishThread(THREAD_ID);
      yield* resumeDuringHold;
      yield* publish(sideChat({ status: "failed", latestRunCompletedAt }));
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["completed", null, "failed"],
      );
    }),
  );

  it.effect("still publishes a completion when the thread settles during the hold", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay();
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", null],
      );
    }),
  );

  it.effect("retries a failed completion even after the thread settles", () =>
    Effect.gen(function* () {
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) =>
          attempt === 2
            ? new Response("unavailable", { status: 503 })
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      const completed = shell({ status: "completed" });
      yield* Ref.set(currentShell, completed);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      yield* Ref.set(currentShell, {
        ...completed,
        settledOverride: "settled",
        settledAt: yield* DateTime.now,
        lastVisitedAt: null,
      });
      yield* TestClock.adjust("1 second");
      yield* relay.drain;
      assert.deepEqual(
        publications.map((publication) => publication.state?.phase ?? null),
        ["running", "completed", "completed"],
      );

      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.at(-1)?.state ?? null, null);
    }),
  );

  it.effect("stops publishing after the relay rejects the link until it is relinked", () =>
    Effect.gen(function* () {
      let rejectLink = true;
      const { relay, secrets, publications } = yield* makeTestRelay({
        respond: () =>
          rejectLink
            ? Response.json(
                {
                  _tag: "RelayAuthInvalidError",
                  code: "auth_invalid",
                  reason: "not_authorized",
                  traceId: "trace",
                },
                { status: 401 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("10 minutes");
      yield* relay.publishThread(THREAD_ID);
      yield* relay.drain;
      assert.equal(publications.length, 1);

      rejectLink = false;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);
    }),
  );

  it.effect("pauses all publishing for the relay's retry-after, then publishes once", () =>
    Effect.gen(function* () {
      let rateLimited = false;
      const { relay, currentShell, publications } = yield* makeTestRelay({
        respond: () =>
          rateLimited
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status: 429 },
              )
            : Response.json({ ok: true, deliveries: [] }),
      });
      const completed = (id: string, at: DateTime.Utc) =>
        shell({
          status: "completed",
          latestRunId: RunId.make(id),
          latestRunCompletedAt: at,
          updatedAt: at,
        });
      const first = DateTime.makeUnsafe(NOW);
      yield* Ref.set(currentShell, completed("first", first));
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications[0]?.state?.phase, "completed");

      rateLimited = true;
      yield* Ref.set(currentShell, shell({ latestRunId: RunId.make("next") }));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      // The relay never saw the next run start. Its completion still needs to reach the relay.
      rateLimited = false;
      yield* TestClock.adjust("30 seconds");
      const next = DateTime.add(first, { seconds: 35 });
      yield* Ref.set(currentShell, completed("next", next));
      yield* relay.publishThread(THREAD_ID);
      assert.equal(publications.length, 2);

      yield* TestClock.adjust("30 seconds");
      yield* relay.drain;
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
      assert.equal(publications.length, 3);
      assert.include(publications[2]?.state, {
        phase: "completed",
        updatedAt: DateTime.formatIso(next),
      });
    }),
  );
});

/** A linked server's secrets, which outlive one relay the way they outlive a restart. */
const makeLinkedSecrets = Effect.gen(function* () {
  const config = yield* Layer.build(
    ServerConfig.layerTest(process.cwd(), {
      prefix: "t3code-agent-awareness-restart-test-",
    }).pipe(Layer.provide(NodeServices.layer)),
  );
  const secrets = yield* ServerSecretStore.ServerSecretStore.pipe(
    Effect.provide(
      ServerSecretStore.layer.pipe(
        Layer.provide(Layer.succeedContext(config)),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  );
  yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
  yield* secrets.set(RELAY_URL_SECRET, new TextEncoder().encode("https://relay.example.test"));
  yield* secrets.set(RELAY_ISSUER_SECRET, new TextEncoder().encode("https://relay.example.test"));
  yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("credential-1"));
  return secrets;
});

it.effect("sends a deleted thread's failed removal after a restart", () =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedSecrets = yield* makeLinkedSecrets;
    // The first server's scope closes like a process exit, dropping its timers.
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, null);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.deepEqual(
          before.publications.map((publication) => publication.state?.phase ?? null),
          ["running", null],
        );
      }),
    );

    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, null);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state),
      [null],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, null);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  }),
);

it.effect.each([
  { removal: "rate limited", status: 429 },
  { removal: "failed", status: 503 },
  { removal: "unconfirmed", status: null },
] as const)("does not send an unlinked link's $removal removal to the next link", ({ status }) =>
  Effect.gen(function* () {
    let relayAccepts = true;
    const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
      respond: () =>
        relayAccepts
          ? Response.json({ ok: true, deliveries: [] })
          : status === 429
            ? Response.json(
                {
                  _tag: "RelayAgentActivityPublishRateLimitedError",
                  code: "agent_activity_publish_rate_limited",
                  retryAfterSeconds: 60,
                  traceId: "trace",
                },
                { status },
              )
            : new Response("unavailable", { status: 503 }),
    });
    yield* relay.publishThread(THREAD_ID);
    relayAccepts = false;
    yield* Ref.set(currentShell, null);
    yield* relay.publishThread(THREAD_ID);
    if (status !== null) {
      yield* TestClock.adjust("5 seconds");
      yield* relay.drain;
    }
    assert.deepEqual(
      publications.map((publication) => publication.state?.phase ?? null),
      status === null ? ["running"] : ["running", null],
    );

    yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
    yield* relay.forgetLink;
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    relayAccepts = true;
    yield* relay.start();
    // Past the catch-up, the rate limit, every retry delay and the confirmation that follows.
    for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
      yield* TestClock.adjust(step);
      yield* relay.drain;
    }
    assert.equal(publications.length, status === null ? 1 : 2);
    assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
  }),
);

it.effect.each([429, 503] as const)(
  "forgets the link without waiting for a publish the relay answers later with %i",
  (status) =>
    Effect.gen(function* () {
      let answer = (_response: Response) => {};
      let reached = () => {};
      const held = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const { relay, secrets, currentShell, publications } = yield* makeTestRelay({
        respond: (attempt) => {
          if (attempt !== 2) return Response.json({ ok: true, deliveries: [] });
          reached();
          return new Promise<Response>((resolve) => {
            answer = resolve;
          });
        },
      });
      yield* relay.publishThread(THREAD_ID);
      yield* Ref.set(currentShell, null);
      yield* relay.publishThread(THREAD_ID);
      yield* TestClock.adjust("5 seconds");
      yield* Effect.promise(() => held);

      yield* secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET);
      yield* relay.forgetLink;
      yield* secrets.set(
        RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
        new TextEncoder().encode("credential-2"),
      );
      answer(
        status === 429
          ? Response.json(
              {
                _tag: "RelayAgentActivityPublishRateLimitedError",
                code: "agent_activity_publish_rate_limited",
                retryAfterSeconds: 60,
                traceId: "trace",
              },
              { status },
            )
          : new Response("unavailable", { status }),
      );
      yield* relay.drain;
      yield* relay.start();
      for (const step of ["1 second", "60 seconds", "5 seconds"] as const) {
        yield* TestClock.adjust(step);
        yield* relay.drain;
      }
      assert.equal(publications.length, 2);
      assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_PENDING_REMOVALS_SECRET)));
    }),
);

const runTerminalRestartCase = (phase: "completed" | "failed") =>
  Effect.gen(function* () {
    let relayReachable = true;
    const respond = () =>
      relayReachable
        ? Response.json({ ok: true, deliveries: [] })
        : new Response("unavailable", { status: 503 });
    const sharedSecrets = yield* makeLinkedSecrets;
    const completedAt = yield* DateTime.now;
    const terminalShell = shell({
      status: phase,
      latestRunId: RunId.make("run-1"),
      latestRunCompletedAt: completedAt,
      updatedAt: completedAt,
    });
    yield* Effect.scoped(
      Effect.gen(function* () {
        const before = yield* makeTestRelay({ respond, sharedSecrets });
        yield* before.relay.publishThread(THREAD_ID);
        relayReachable = false;
        yield* Ref.set(before.currentShell, terminalShell);
        yield* before.relay.publishThread(THREAD_ID);
        yield* TestClock.adjust("5 seconds");
        yield* before.relay.drain;
        assert.equal(before.publications[0]?.state?.phase, "running");
        assert.equal(before.publications.at(-1)?.state?.phase, phase);
      }),
    );

    // Ensure the restarted relay initializes with startedAt > completedAt so startup
    // cannot rely on terminalWorkSinceStart and must reconcile from persisted state.
    yield* TestClock.adjust("1 second");
    relayReachable = true;
    const after = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(after.currentShell, terminalShell);
    yield* after.relay.start();
    yield* TestClock.adjust("1 second");
    yield* after.relay.drain;
    yield* TestClock.adjust("5 seconds");
    yield* after.relay.drain;
    assert.deepEqual(
      after.publications.map((publication) => publication.state?.phase ?? null),
      [phase],
    );

    const again = yield* makeTestRelay({ respond, sharedSecrets });
    yield* Ref.set(again.currentShell, terminalShell);
    yield* again.relay.start();
    yield* TestClock.adjust("6 seconds");
    yield* again.relay.drain;
    assert.equal(again.publications.length, 0);
  });

it.effect("sends an unconfirmed completed update after a restart", () =>
  runTerminalRestartCase("completed"),
);

it.effect("sends an unconfirmed failed update after a restart", () =>
  runTerminalRestartCase("failed"),
);

it.effect("catches up after startup without polling after success", () =>
  Effect.gen(function* () {
    const { relay, secrets, secretReads, catchUp, publications } = yield* makeTestRelay({
      catchUpThreads: [shell()],
    });
    yield* relay.start();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);
    assert.equal(publications.length, 1);
    assert.include(publications[0]?.state, {
      threadId: THREAD_ID,
      projectTitle: "Project",
      threadTitle: "Thread",
      phase: "running",
    });

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("false"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 1);

    yield* secrets.set(PUBLISH_AGENT_ACTIVITY_SECRET, new TextEncoder().encode("true"));
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 2);

    const readsBeforeIdle = secretReads.length;
    // Stay under the heartbeat interval: a running thread is re-published every few minutes.
    yield* TestClock.adjust("3 minutes");
    assert.equal(catchUp.activitySnapshotReads, 2);
    assert.equal(secretReads.length, readsBeforeIdle);

    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("credential-2"),
    );
    yield* relay.requestCatchUp();
    yield* TestClock.adjust("1 second");
    yield* relay.drain;
    assert.equal(catchUp.activitySnapshotReads, 3);
    assert.equal(publications.length, 2);
    assert.equal(publications[1]?.state?.threadId, THREAD_ID);
  }),
);

const LAPTOP = { sessionId: AuthSessionId.make("laptop"), owner: true };
const OFFICE_COMPUTER = { sessionId: AuthSessionId.make("office-computer"), owner: true };
const SOMEONE_ELSE = { sessionId: AuthSessionId.make("someone-else"), owner: false };

// A server that can restart, its owner's laptop, and a relay that applies each proof id once.
const makeHost = Effect.fnUntraced(function* ({
  hold = true,
  sideChat = false,
  reportsInput = true,
}: {
  readonly hold?: boolean | undefined;
  readonly sideChat?: boolean | undefined;
  readonly reportsInput?: boolean | undefined;
} = {}) {
  const clock = yield* Clock.Clock;
  const secrets = yield* makeLinkedSecrets;
  const appliedProofIds = new Set<string>();
  const publications: Publication[] = [];
  const alerts: string[] = [];
  // What goes wrong with the next alerts the server sends.
  const faults: Array<"answer lost" | "crash" | "503"> = [];
  let crashed = Deferred.makeUnsafe<void>();
  // The window can keep its focus long after the last input.
  let focused = false;
  let givingInput = false;
  let lastInputAt = clock.currentTimeMillisUnsafe();
  const recentlyInteracted = () => clock.currentTimeMillisUnsafe() - lastInputAt < 120_000;

  const respond = (_attempt: number, publication: Publication) => {
    publications.push(publication);
    const { state, proofId } = publication;
    if (appliedProofIds.has(proofId)) {
      return Response.json(
        {
          _tag: "RelayAgentActivityPublishProofInvalidError",
          code: "agent_activity_publish_proof_invalid",
          reason: "replayed_nonce",
          traceId: "trace",
        },
        { status: 401 },
      );
    }
    appliedProofIds.add(proofId);
    if (state === null || state.phase === "running") {
      return Response.json({ ok: true, deliveries: [] });
    }
    const fault = faults.shift();
    // The relay stores a state before it queues the alert, so it can fail in between.
    if (fault === "503") return new Response("unavailable", { status: 503 });
    const isResult = state.phase === "completed" || state.phase === "failed";
    const ageMs = clock.currentTimeMillisUnsafe() - Date.parse(state.updatedAt);
    if (!isResult || ageMs <= 120_000) {
      alerts.push(focused && recentlyInteracted() ? `${state.phase} while present` : state.phase);
    }
    if (fault === "answer lost") throw new Error("socket closed");
    if (fault === "crash") {
      Deferred.doneUnsafe(crashed, Exit.void);
      return new Promise<Response>(() => {});
    }
    return Response.json({ ok: true, deliveries: [] });
  };

  let current = shell({
    latestRunId: RunId.make("run"),
    activeRunId: RunId.make("run"),
    updatedAt: yield* DateTime.now,
    lineage: { ...shell().lineage, sideChat },
  });
  let child: OrchestrationV2ThreadShell | null = null;
  const boot = Effect.fnUntraced(function* (scope: Scope.Closeable) {
    const services = yield* Layer.build(layerPresence({ holdPhoneAlertsWhileActive: hold }));
    const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
    const { relay } = yield* makeTestRelay({
      respond,
      sharedSecrets: secrets,
      presence: Layer.succeedContext(services),
      readShell: (threadId) => Effect.sync(() => (threadId === CHILD_THREAD_ID ? child : current)),
      domainEvents: Stream.fromQueue(events),
      catchUpThreads: child === null ? [current] : [current, child],
    });
    yield* relay.start();
    return {
      scope,
      events,
      relay,
      policy: Context.get(services, BackgroundPolicy.BackgroundPolicy),
      settings: Context.get(services, ServerSettings.ServerSettingsService),
    };
  });
  const hostScope = yield* Effect.scope;
  const start = Scope.fork(hostScope).pipe(
    Effect.flatMap((scope) => boot(scope).pipe(Scope.provide(scope))),
    Effect.orDie,
  );
  let server = yield* start;

  const report = Effect.gen(function* () {
    const observedAt = yield* DateTime.now;
    if (givingInput) lastInputAt = DateTime.toEpochMillis(observedAt);
    yield* server.policy.reportClientActivity(LAPTOP, RpcClientId.make(1), {
      clientId: "client",
      clientKind: "web",
      visible: true,
      focused,
      recentlyInteracted: recentlyInteracted(),
      ...(reportsInput ? { lastInputAgeMs: DateTime.toEpochMillis(observedAt) - lastInputAt } : {}),
      scopes: [],
      observedAt,
    });
  });
  const use = (next: { readonly focused: boolean; readonly givingInput: boolean }) =>
    Effect.suspend(() => {
      ({ focused, givingInput } = next);
      return report;
    });
  const wait = Effect.fnUntraced(function* (seconds: number) {
    const step = seconds > 120 ? 10 : 1;
    for (let elapsed = 0; elapsed < seconds; elapsed += step) {
      if (focused) yield* report;
      yield* TestClock.adjust(step * 1_000);
      yield* Effect.race(server.relay.drain, Deferred.await(crashed));
    }
  });
  const change = Effect.fnUntraced(function* (overrides: Partial<OrchestrationV2ThreadShell>) {
    current = { ...current, updatedAt: yield* DateTime.now, ...overrides };
    yield* server.relay.publishThread(THREAD_ID);
  });
  const changeChild = Effect.fnUntraced(function* (
    overrides: Partial<OrchestrationV2ThreadShell> = {},
  ) {
    child = waitingChild({ updatedAt: yield* DateTime.now, ...overrides });
    yield* server.relay.publishThread(CHILD_THREAD_ID);
  });
  const finish = (status: "completed" | "failed") =>
    Effect.flatMap(DateTime.now, (now) =>
      change({ status, activeRunId: null, latestRunCompletedAt: now }),
    );
  const emit = Effect.fnUntraced(function* (event: {
    readonly type: string;
    readonly payload?: OrchestrationV2ThreadVisit;
  }) {
    yield* Queue.offer(server.events, {
      id: EventId.make("event"),
      threadId: THREAD_ID,
      occurredAt: yield* DateTime.now,
      payload: current,
      ...event,
    } as OrchestrationV2DomainEvent);
  });
  // The socket records the view before it dispatches the command that raises the event.
  const visit = Effect.fnUntraced(function* (session: typeof LAPTOP, opened: boolean) {
    yield* server.policy.recordThreadView(session, THREAD_ID, opened ? "deliberate" : "automatic");
    const now = yield* DateTime.now;
    const opens = { openedAt: DateTime.toEpochMillis(now), score: 1, picks: [] };
    yield* emit({
      type: "thread.visit-recorded",
      payload: { lastVisitedAt: now, ...(opened ? { opens } : {}) },
    });
  });

  yield* wait(2);
  return {
    publications,
    alerts,
    faults,
    secrets,
    wait,
    /** Gives input every second until told otherwise. */
    attend: use({ focused: true, givingInput: true }),
    /** Walks away from a window that keeps its focus. */
    walkAway: use({ focused: true, givingInput: false }),
    leave: use({ focused: false, givingInput: false }),
    giveInput: Effect.suspend(() => {
      lastInputAt = clock.currentTimeMillisUnsafe();
      return report;
    }),
    disconnect: Effect.suspend(() => {
      focused = false;
      givingInput = false;
      return server.policy.removeRpcClient(LAPTOP.sessionId, RpcClientId.make(1));
    }),
    ask: Effect.flatMap(DateTime.now, (createdAt) =>
      change({
        pendingRuntimeRequest: { id: RuntimeRequestId.make("request"), kind: "command", createdAt },
      }),
    ),
    answer: change({ pendingRuntimeRequest: null }),
    startBackgroundWork: change({
      pendingBackgroundTasks: [{ kind: "subagent", taskId: "task", description: "Subagent" }],
    }),
    /** Leaves the thread's own time alone, as when a watched pull request's checks finish. */
    endBackgroundWork: Effect.suspend(() => {
      current = { ...current, pendingBackgroundTasks: [] };
      return server.relay.publishThread(THREAD_ID);
    }),
    /** A subagent asks, which leaves the thread's own times alone. */
    askFromSubagent: changeChild(),
    answerSubagent: changeChild({ pendingRuntimeRequest: null }),
    finish: finish("completed"),
    fail: finish("failed"),
    /** The visit an open thread records by itself while its window is focused. */
    show: visit(LAPTOP, false),
    showOnOfficeComputer: visit(OFFICE_COMPUTER, false),
    /** The visit of someone who opens the thread. */
    open: visit(LAPTOP, true),
    openBySomeoneElse: visit(SOMEONE_ELSE, true),
    settle: Effect.fnUntraced(function* (by: "owner" | "agent") {
      if (by === "owner") {
        yield* server.policy.recordThreadView(LAPTOP, THREAD_ID, "deliberate");
      }
      const now = yield* DateTime.now;
      current = { ...current, settledOverride: "settled", settledAt: now, updatedAt: now };
      yield* emit({ type: "thread.settled" });
    }),
    turnSettingOff: Effect.suspend(() =>
      server.settings.updateSettings({ holdPhoneAlertsWhileActive: false }),
    ).pipe(Effect.orDie),
    unlink: Effect.suspend(() =>
      secrets
        .remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET)
        .pipe(Effect.andThen(server.relay.forgetLink), Effect.orDie),
    ),
    restart: Effect.gen(function* () {
      yield* Scope.close(server.scope, Exit.void);
      focused = false;
      givingInput = false;
      crashed = Deferred.makeUnsafe();
      yield* TestClock.adjust("2 seconds");
      server = yield* start;
    }),
  };
});

type Host = Effect.Success<ReturnType<typeof makeHost>>;

describe("phone alerts while the owner is present", () => {
  it.effect.each<{
    readonly name: string;
    /** Starts with the owner at the computer and a run in progress. */
    readonly run: (host: Host) => Effect.Effect<unknown, never, Scope.Scope>;
    readonly alerts: ReadonlyArray<string>;
    /** Every phase sent to the relay after the first `running`, which a side chat does not send. */
    readonly sent: ReadonlyArray<string | null>;
    readonly hold?: false;
    readonly sideChat?: true;
    /** Older clients don't say when the last input was. */
    readonly reportsInput?: false;
  }>([
    {
      name: "a request answered at the computer stays silent, and the card is renewed",
      run: ({ ask, wait, answer, leave }) =>
        Effect.all([ask, wait(40), answer, wait(5), leave, wait(30)]),
      alerts: [],
      sent: ["running"],
    },
    {
      name: "a request left open alerts once, even when it was read",
      run: ({ ask, wait, open, leave, attend }) =>
        Effect.all([
          ask,
          wait(5),
          open,
          wait(40),
          leave,
          wait(30),
          attend,
          wait(20),
          leave,
          wait(30),
        ]),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval"],
    },
    {
      name: "a result left unread for longer than the relay's freshness limit alerts once",
      run: ({ open, wait, finish, leave }) =>
        Effect.all([open, wait(1), finish, wait(600), leave, wait(30)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a failure left unread alerts once",
      run: ({ fail, wait, leave }) => Effect.all([fail, wait(40), leave, wait(30)]),
      alerts: ["failed"],
      sent: ["failed"],
    },
    {
      name: "a result opened from the list stays silent and clears the card",
      run: ({ finish, wait, open, walkAway }) =>
        Effect.all([finish, wait(40), open, walkAway, wait(180)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "a result opened during its confirmation stays silent",
      run: ({ finish, wait, open, leave }) =>
        Effect.all([finish, wait(2), open, wait(10), leave, wait(30)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "opening a thread while a subagent works on does not count as reading its result",
      run: ({ finish, wait, startBackgroundWork, open, endBackgroundWork, leave }) =>
        Effect.all([
          finish,
          wait(2),
          startBackgroundWork,
          open,
          wait(60),
          endBackgroundWork,
          wait(10),
          leave,
          wait(30),
        ]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "opening a side chat while a subagent works on does not count as reading its result",
      sideChat: true,
      run: ({ finish, wait, startBackgroundWork, open, endBackgroundWork, leave }) =>
        Effect.all([
          finish,
          wait(2),
          startBackgroundWork,
          open,
          wait(60),
          endBackgroundWork,
          wait(10),
          leave,
          wait(30),
        ]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a held result alerts once after a pull request's checks ran again",
      run: ({ finish, wait, startBackgroundWork, endBackgroundWork, leave }) =>
        Effect.all([
          finish,
          wait(10),
          startBackgroundWork,
          wait(180),
          endBackgroundWork,
          wait(10),
          leave,
          wait(30),
        ]),
      alerts: ["completed"],
      sent: ["running", "completed"],
    },
    {
      name: "a result already read stays silent after a pull request's checks ran again",
      run: ({ finish, wait, open, startBackgroundWork, endBackgroundWork, leave }) =>
        Effect.all([
          finish,
          wait(10),
          open,
          startBackgroundWork,
          leave,
          wait(60),
          endBackgroundWork,
          wait(30),
        ]),
      alerts: [],
      sent: ["running", null],
    },
    {
      name: "a result shown to an owner who keeps working stays silent and clears the card",
      run: ({ finish, show, wait }) => Effect.all([finish, show, wait(250)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "a result shown to an owner who then disconnects stays silent",
      run: ({ finish, show, wait, disconnect }) =>
        Effect.all([finish, show, wait(10), disconnect, wait(60)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "a result shown in a thread left open minutes ago alerts right after its confirmation",
      run: ({ walkAway, wait, finish, show }) =>
        Effect.all([walkAway, wait(200), finish, show, wait(6)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a result shown 60 seconds after the last input alerts once",
      run: ({ walkAway, wait, finish, show }) =>
        Effect.all([walkAway, wait(60), finish, show, wait(170)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "one input after a shown result keeps the phone silent",
      run: ({ walkAway, wait, finish, show, giveInput }) =>
        Effect.all([walkAway, wait(60), finish, show, wait(5), giveInput, wait(170)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "input from before a completion still alerts when it arrives after it",
      run: ({ walkAway, wait, finish, show, giveInput }) =>
        Effect.all([
          walkAway,
          wait(60),
          finish,
          show,
          TestClock.adjust("400 millis"),
          giveInput,
          wait(170),
        ]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a result only an unattended computer showed alerts once",
      run: ({ finish, showOnOfficeComputer, wait, leave }) =>
        Effect.all([finish, showOnOfficeComputer, wait(40), leave, wait(30)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a result someone else opens still alerts",
      run: ({ leave, wait, finish, openBySomeoneElse }) =>
        Effect.all([leave, wait(20), finish, wait(2), openBySomeoneElse, wait(10)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a shown result still alerts when the client can't tell its last input",
      reportsInput: false,
      run: ({ finish, show, wait, leave }) => Effect.all([finish, show, wait(10), leave, wait(30)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a result the owner settles during its confirmation stays silent",
      run: ({ finish, wait, settle, leave }) =>
        Effect.all([finish, wait(2), settle("owner"), wait(10), leave, wait(30)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "a held result an agent settles still alerts, then clears the card",
      run: ({ finish, wait, settle, leave }) =>
        Effect.all([finish, wait(40), settle("agent"), wait(10), leave, wait(30)]),
      alerts: ["completed"],
      sent: ["completed", null],
    },
    {
      name: "a side chat's unread result alerts once",
      sideChat: true,
      run: ({ finish, wait, leave }) => Effect.all([finish, wait(40), leave, wait(30)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a held result still alerts once after a subagent's request came and went",
      run: ({ finish, wait, askFromSubagent, answerSubagent, leave }) =>
        Effect.all([
          finish,
          wait(10),
          askFromSubagent,
          wait(200),
          answerSubagent,
          wait(10),
          leave,
          wait(30),
        ]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a held result outlives a restart during a subagent's request",
      run: ({ finish, wait, askFromSubagent, restart, attend, answerSubagent, leave }) =>
        Effect.all([
          finish,
          wait(10),
          askFromSubagent,
          wait(10),
          restart,
          wait(25),
          attend,
          wait(200),
          answerSubagent,
          wait(10),
          leave,
          wait(30),
        ]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a result that alerted does not alert again after a subagent's request",
      run: ({ leave, wait, finish, askFromSubagent, answerSubagent }) =>
        Effect.all([
          leave,
          wait(20),
          finish,
          wait(10),
          askFromSubagent,
          wait(10),
          answerSubagent,
          wait(60),
        ]),
      alerts: ["completed", "waiting_for_approval"],
      sent: ["completed", "waiting_for_approval", "completed"],
    },
    {
      name: "a 3 second disconnect stays silent",
      run: ({ ask, wait, disconnect, attend, answer }) =>
        Effect.all([ask, wait(10), disconnect, wait(3), attend, wait(30), answer, wait(5)]),
      alerts: [],
      sent: ["running"],
    },
    {
      name: "a computer that disconnects for good alerts once",
      run: ({ ask, wait, disconnect }) => Effect.all([ask, wait(10), disconnect, wait(60)]),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval"],
    },
    {
      name: "an owner back before a retry is not alerted until they leave again",
      run: ({ ask, wait, leave, faults, attend }) =>
        Effect.gen(function* () {
          faults.push("503");
          yield* Effect.all([ask, wait(5), leave, wait(10), attend, wait(60), leave, wait(30)]);
        }),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval", "waiting_for_approval"],
    },
    {
      name: "a restart keeps a held request, and alerts if no client returns",
      run: ({ ask, wait, restart }) => Effect.all([ask, wait(10), restart, wait(60)]),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval"],
    },
    {
      name: "a restart keeps a held result, and alerts if no client returns",
      run: ({ finish, wait, restart }) => Effect.all([finish, wait(10), restart, wait(60)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "input from before a restart does not read the result it held",
      run: ({ walkAway, wait, finish, show, restart }) =>
        Effect.all([walkAway, wait(60), finish, show, wait(5), restart, walkAway, show, wait(170)]),
      alerts: ["completed"],
      sent: ["completed"],
    },
    {
      name: "a client that returns 25 seconds after a restart keeps the phone silent",
      run: ({ finish, wait, restart, attend, open }) =>
        Effect.all([finish, wait(10), restart, wait(25), attend, wait(60), open, wait(10)]),
      alerts: [],
      sent: [null],
    },
    {
      name: "a crash right after a request was sent does not alert again",
      run: ({ ask, wait, leave, faults, restart }) =>
        Effect.gen(function* () {
          faults.push("crash");
          yield* Effect.all([ask, wait(5), leave, wait(10), restart, wait(60)]);
        }),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval", "waiting_for_approval"],
    },
    {
      name: "a crash right after a result was sent does not alert again",
      run: ({ finish, wait, leave, faults, restart }) =>
        Effect.gen(function* () {
          faults.push("crash");
          yield* Effect.all([finish, wait(10), leave, wait(10), restart, wait(60)]);
        }),
      alerts: ["completed"],
      sent: ["completed", "completed"],
    },
    {
      name: "a restart does not repeat a subagent's request",
      run: ({ leave, wait, askFromSubagent, restart }) =>
        Effect.all([leave, wait(20), askFromSubagent, wait(10), restart, wait(60)]),
      alerts: ["waiting_for_approval"],
      sent: ["waiting_for_approval", "waiting_for_approval"],
    },
    {
      name: "turning the setting off releases what is held",
      run: ({ ask, wait, turnSettingOff }) => Effect.all([ask, wait(10), turnSettingOff, wait(2)]),
      alerts: ["waiting_for_approval while present"],
      sent: ["waiting_for_approval"],
    },
    {
      name: "with the setting off nothing is held",
      hold: false,
      run: ({ ask, wait }) => Effect.all([ask, wait(2)]),
      alerts: ["waiting_for_approval while present"],
      sent: ["waiting_for_approval"],
    },
    {
      name: "unlinking drops what is held",
      run: ({ ask, wait, unlink, leave, secrets }) =>
        Effect.gen(function* () {
          yield* Effect.all([ask, wait(10), unlink, leave, wait(30)]);
          assert.isTrue(Option.isNone(yield* secrets.get(AGENT_ACTIVITY_ALERTS_SECRET)));
        }).pipe(Effect.orDie),
      alerts: [],
      sent: [],
    },
  ])("$name", ({ run, alerts, sent, ...options }) =>
    Effect.gen(function* () {
      const host = yield* makeHost(options);
      yield* host.attend;
      yield* run(host);
      assert.deepStrictEqual(host.alerts, alerts);
      assert.deepStrictEqual(
        host.publications.map(({ state }) => state?.phase ?? null),
        options.sideChat ? sent : ["running", ...sent],
      );
    }),
  );

  it.effect.each([
    { fault: "answer lost", sameProof: true },
    { fault: "503", sameProof: false },
  ] as const)("alerts once when the first send ends in $fault", ({ fault, sameProof }) =>
    Effect.gen(function* () {
      for (const waitsFor of ["ask", "finish"] as const) {
        const host = yield* makeHost();
        host.faults.push(fault);
        yield* host.attend;
        yield* host[waitsFor];
        yield* host.wait(10);
        yield* host.leave;
        yield* host.wait(60);
        assert.equal(host.alerts.length, 1);
        const [, first, second] = host.publications;
        assert.equal(host.publications.length, 3);
        assert.equal(first?.proofId === second?.proofId, sameProof);
      }
    }),
  );
});
