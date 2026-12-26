import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeTurnItem,
  runEvent,
  turnItemUpdatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { gitManagerTestLayer } from "../../testkit/PullRequestFixtures.ts";
import { makePullRequestServiceHarness } from "../../testkit/PullRequestServiceHarness.ts";
import {
  makeRecordedGitHubProvider,
  RECORDED_REPOSITORY,
  RECORDED_VIEWER,
  type RecordedPullRequest,
} from "../../testkit/RecordedGitHubPullRequests.ts";
import { turnMilestone } from "../milestones/turnMilestone.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PullRequestService from "../pullRequest/PullRequestService.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as AgentPullRequestEnds from "./AgentPullRequestEnds.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestSyncReactor from "./PullRequestSyncReactor.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import { resolveAutoSettlementAt } from "./ThreadSettlementService.ts";
import { projectDomainEventForWire, projectThreadProjectionForWire } from "./WireProjection.ts";

const START = Date.parse("2026-12-26T06:00:00.000Z");
const at = (minute: number) => DateTime.formatIso(DateTime.makeUnsafe(START + minute * 60_000));
const SWEEP_MINUTES = 2;
const PROJECT_ID = ProjectId.make("snooze-project");
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const adapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("A snooze must not open a session."),
} as unknown as ProviderAdapter.ProviderAdapter["Service"];

const layerDatabase = SqlitePersistence.layerMemory;
const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "pull-request-snooze" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: { [modelSelection.instanceId]: { driver, enabled: true } },
        threadGroupsEnabled: true,
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
  AgentPullRequestEnds.layer,
  gitManagerTestLayer(),
).pipe(Layer.provideMerge(NodeCrypto.layer));

type Command = OrchestrationV2ServerCommand extends infer C
  ? C extends { readonly commandId: CommandId }
    ? Omit<C, "commandId">
    : never
  : never;

const setup = Effect.fn(function* (pullRequests: Readonly<Record<string, RecordedPullRequest>>) {
  yield* TestClock.setTime(START);
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const names = Object.keys(pullRequests);
  const numberOf = (name: string) => names.indexOf(name) + 1;
  const threadOf = (name: string) => ThreadId.make(`thread-${name}`);
  const host = new Map(names.map((name) => [numberOf(name), pullRequests[name]!]));
  const provider = yield* makeRecordedGitHubProvider(host);
  const project = {
    projectId: PROJECT_ID,
    title: "t3code",
    workspaceRoot: "/workspace/t3code",
    defaultModelSelection: null,
    scripts: [],
    createdAt: at(0),
    updatedAt: at(0),
  };
  yield* projects.apply({
    sequence: 0,
    eventId: EventId.make("seed-project"),
    aggregateKind: "project",
    aggregateId: PROJECT_ID,
    occurredAt: at(0),
    commandId: null,
    causationEventId: null,
    correlationId: null,
    metadata: {},
    type: "project.created",
    payload: project,
  });
  const { service } = yield* makePullRequestServiceHarness({
    projects: [
      {
        ...project,
        id: PROJECT_ID,
        repositoryIdentity: {
          canonicalKey: `github.com/${RECORDED_REPOSITORY}`,
          displayName: RECORDED_REPOSITORY,
          provider: provider.kind,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://github.com/${RECORDED_REPOSITORY}.git`,
          },
        },
      },
    ],
    providers: [provider],
  });
  let commands = 0;
  const dispatch = (command: Command) =>
    orchestrator.dispatch({
      ...command,
      commandId: CommandId.make(`${names[0]}-${++commands}`),
    } as OrchestrationV2ServerCommand);
  const link = (thread: string, pullRequest = thread) =>
    dispatch({
      type: "thread.pull-request.link",
      threadId: threadOf(thread),
      host: "github.com",
      repository: RECORDED_REPOSITORY,
      number: numberOf(pullRequest),
      url: `https://github.com/${RECORDED_REPOSITORY}/pull/${numberOf(pullRequest)}`,
      source: "manual",
    });
  const createThread = (threadId: ThreadId) =>
    dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      threadId,
      projectId: PROJECT_ID,
      title: threadId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
  for (const name of names) {
    yield* createThread(threadOf(name));
    yield* link(name);
  }
  const boot = Effect.fnUntraced(function* (
    dispatchCommand: Orchestrator.OrchestratorV2["Service"]["dispatch"] = orchestrator.dispatch,
  ) {
    const scope = yield* Scope.make();
    const [sync, watch] = yield* Effect.all([
      PullRequestSyncReactor.make,
      PullRequestWatchReactor.make,
    ]).pipe(
      Effect.provideService(PullRequestService.PullRequestService, service),
      Effect.provideService(Orchestrator.OrchestratorV2, {
        ...orchestrator,
        dispatch: dispatchCommand,
      }),
    );
    yield* Effect.andThen(sync.start(), watch.start()).pipe(Scope.provide(scope));
    return { scope, sync, watch };
  });
  let server = yield* boot();
  yield* Effect.addFinalizer(() => Scope.close(server.scope, Exit.void));
  const restart = Effect.fnUntraced(function* (...args: Parameters<typeof boot>) {
    yield* Scope.close(server.scope, Exit.void);
    server = yield* boot(...args);
  });
  const pass = Effect.fnUntraced(function* (minutes = SWEEP_MINUTES) {
    for (let passed = 0; passed < minutes; passed += SWEEP_MINUTES) {
      yield* TestClock.adjust(`${Math.min(SWEEP_MINUTES, minutes - passed)} minutes`);
      yield* server.sync.drain;
      yield* server.watch.sweep;
    }
  });
  const snooze = Effect.fnUntraced(function* (name: string, until = at(24 * 60)) {
    yield* dispatch({
      type: "thread.snooze",
      threadId: threadOf(name),
      snoozedUntil: until,
      untilPullRequestChanges: true,
    });
  });
  const change = (name: string, patch: RecordedPullRequest) => {
    host.set(numberOf(name), { ...host.get(numberOf(name)), ...patch });
  };
  const outcome = Effect.fnUntraced(function* (name: string) {
    const { turnItems, messages, runs } = yield* orchestrator.getThreadProjection(threadOf(name));
    const shell = (yield* projections.getThreadShell(threadOf(name)))!;
    return {
      asleep: ProjectionStore.isSnoozed(shell, DateTime.toEpochMillis(yield* DateTime.now)),
      waits: shell.snoozedUntilPullRequest === true,
      notes: turnItems.flatMap((item) =>
        item.type === "notification"
          ? [[item.outcome, item.summary, item.detail].filter(Boolean).join(" | ")]
          : [],
      ),
      agentWork: messages.length + runs.length,
    };
  });
  const outcomes = Effect.gen(function* () {
    const all = yield* Effect.forEach(names, outcome);
    return Object.fromEntries(names.map((name, index) => [name, all[index]!]));
  });
  yield* pass();
  return {
    dispatch,
    createThread,
    orchestrator,
    projections,
    link,
    pass,
    restart,
    snooze,
    change,
    outcome,
    outcomes,
    threadOf,
    numberOf,
    names,
    host,
  };
});

const unlink = (threadId: ThreadId, number: number): Command => ({
  type: "thread.pull-request.unlink",
  threadId,
  host: "github.com",
  repository: RECORDED_REPOSITORY,
  number,
});

const ann = (minute: number, body?: string) => ({
  id: `remark-${minute}`,
  by: "ann",
  at: at(minute),
  ...(body !== undefined && { body }),
});
const mine = (minute: number) => ({ ...ann(minute), by: RECORDED_VIEWER });
const LIMIT_NOTICE =
  "<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n\n> [!WARNING]\n> ## Review limit reached\n";
const ASLEEP = { asleep: true, waits: true, notes: [] as Array<string>, agentWork: 0 };
const AWAKE = { asleep: false, waits: false, notes: [] as Array<string>, agentWork: 0 };

interface Case {
  readonly before?: RecordedPullRequest;
  readonly later: ReadonlyArray<RecordedPullRequest>;
}

const wakes: Record<string, Case & { readonly note: string }> = {
  "a check fails": {
    before: { checks: { lint: "RUNNING", test: "RUNNING" } },
    later: [{ checks: { lint: "FAILURE", test: "RUNNING" } }],
    note: "failed | checks failed | Failed: lint.",
  },
  "a second check fails": {
    before: { checks: { lint: "FAILURE", test: "RUNNING" } },
    later: [{ checks: { lint: "FAILURE", test: "FAILURE" } }],
    note: "failed | checks failed | Failed: test.",
  },
  "a check that passed fails": {
    later: [{ checks: { lint: "FAILURE" } }],
    note: "failed | checks failed | Failed: lint.",
  },
  "the required checks pass": {
    before: { required: ["test"], checks: { test: "RUNNING", preview: "RUNNING" } },
    later: [{ checks: { test: "SUCCESS", preview: "RUNNING" } }],
    note: "completed | required checks passed | All required checks passed.",
  },
  "every check passes and none is required": {
    before: { checks: { lint: "RUNNING" } },
    later: [{ checks: { lint: "SUCCESS" } }],
    note: "completed | checks passed | All checks passed.",
  },
  "someone comments": {
    later: [{ comments: [ann(5)] }],
    note: "updated | new comment | Comment from ann.",
  },
  "a bot comments": {
    later: [{ comments: [{ ...ann(5), by: "coderabbitai[bot]" }] }],
    note: "updated | new comment | Comment from coderabbitai.",
  },
  "someone leaves a comment-only review": {
    later: [{ reviews: [{ ...ann(5, "Looks odd"), verdict: "COMMENTED" }] }],
    note: "updated | new review | Review from ann.",
  },
  "someone comments on a line": {
    later: [{ inline: [ann(5)], reviews: [{ ...ann(5), id: "review", verdict: "COMMENTED" }] }],
    note: "updated | new review | Review from ann.",
  },
  "someone approves without a word": {
    later: [{ reviews: [{ ...ann(5), verdict: "APPROVED" }] }],
    note: "updated | new review | Review from ann.",
  },
  "a conflict appears": {
    later: [{ mergeable: "UNKNOWN" }, { mergeable: "CONFLICTING" }],
    note: "failed | merge conflict | It now conflicts with its base branch.",
  },
  "it needs a rebase": {
    later: [{ needsRebase: true }],
    note: "failed | rebase needed | It now needs a rebase before it can merge.",
  },
  "it merges": {
    later: [{ state: "MERGED" }],
    note: "completed | merged | Merged into main.",
  },
  "it closes": {
    later: [{ state: "CLOSED" }],
    note: "updated | closed | Closed without merging.",
  },
  "two things change at once": {
    later: [{ mergeable: "CONFLICTING", comments: [ann(5)] }],
    note: "failed | new comment, merge conflict | Comment from ann.\nIt now conflicts with its base branch.",
  },
};

const sleeps: Record<string, Case> = {
  "nothing changes on one with old failures, conflicts and comments": {
    before: {
      checks: { lint: "FAILURE" },
      mergeable: "CONFLICTING",
      comments: [ann(-60)],
      reviews: [{ ...ann(-60), id: "old-review", verdict: "CHANGES_REQUESTED" }],
    },
    later: [{ updatedAt: at(5) }],
  },
  "the user pushes over a conflict that stays": {
    before: { mergeable: "CONFLICTING" },
    later: [
      { head: "b".repeat(40), mergeable: "UNKNOWN", checks: { lint: "RUNNING" } },
      { mergeable: "CONFLICTING" },
      { head: "c".repeat(40) },
    ],
  },
  "the user pushes and the check list flaps": {
    later: [
      { head: "b".repeat(40), checks: {} },
      { checks: { lint: "SUCCESS" } },
      { checks: { lint: "SUCCESS", test: "RUNNING" } },
    ],
  },
  "CI starts": { before: { checks: {} }, later: [{ checks: { lint: "RUNNING" } }] },
  "the user comments": { later: [{ comments: [mine(5)] }] },
  "the user reviews": {
    later: [{ inline: [mine(5)], reviews: [{ ...mine(5), id: "own", verdict: "COMMENTED" }] }],
  },
  "a review bot only says that it cannot review now": {
    later: [{ comments: [{ ...ann(5, LIMIT_NOTICE), by: "coderabbitai[bot]" }] }],
  },
};

it.layer(layerTest)("snooze until the pull request changes", (it) => {
  const play = Effect.fn(function* (cases: Readonly<Record<string, Case>>) {
    const t = yield* setup(
      Object.fromEntries(Object.entries(cases).map(([name, { before }]) => [name, before ?? {}])),
    );
    for (const name of t.names) yield* t.snooze(name);
    yield* t.pass();
    const steps = Math.max(...Object.values(cases).map(({ later }) => later.length));
    for (let step = 0; step < steps; step++) {
      for (const name of t.names) t.change(name, cases[name]!.later[step] ?? {});
      yield* t.pass();
    }
    yield* t.pass(8);
    return t;
  });

  it.effect("wakes the thread with one note and starts no agent", () =>
    Effect.gen(function* () {
      const t = yield* play(wakes);
      assert.deepEqual(
        yield* t.outcomes,
        Object.fromEntries(
          t.names.map((name) => [
            name,
            { ...AWAKE, notes: [wakes[name]!.note.replace("| ", `| #${t.numberOf(name)}: `)] },
          ]),
        ),
      );
    }),
  );

  it.effect("sleeps through what is old, the user's own or not finished", () =>
    Effect.gen(function* () {
      const t = yield* play(sleeps);
      assert.deepEqual(
        yield* t.outcomes,
        Object.fromEntries(t.names.map((name) => [name, ASLEEP])),
      );
      const now = DateTime.formatIso(yield* DateTime.now);
      for (const name of t.names) {
        const { comments = [] } = t.host.get(t.numberOf(name))!;
        t.change(name, { comments: [...comments, { id: "late", by: "ann", at: now }] });
      }
      yield* t.pass();
      assert.deepEqual(
        Object.values(yield* t.outcomes).map(({ asleep, notes }) => [asleep, notes.length]),
        t.names.map(() => [false, 1]),
      );
    }),
  );

  it.effect("puts its note after the turns the thread already had", () =>
    Effect.gen(function* () {
      const t = yield* setup({ history: {} });
      const threadId = t.threadOf("history");
      const now = yield* DateTime.now;
      const run = makeRun(threadId, RunId.make("history-run"), now);
      const events = yield* EventSink.EventSinkV2;
      yield* events.write({
        events: [
          runEvent("history-run", "run.created", run),
          turnItemUpdatedEvent(
            "history-reasoning",
            makeTurnItem(threadId, TurnItemId.make("history-reasoning"), now, {
              type: "reasoning",
              runId: run.id,
              text: "Done",
              streaming: false,
            }),
            now,
          ),
        ],
      });
      yield* t.snooze("history");
      yield* t.pass();
      t.change("history", { checks: { lint: "FAILURE" } });
      yield* t.pass();
      const { visibleTurnItems } = yield* t.orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        visibleTurnItems.map(({ item }) => item.type),
        ["reasoning", "notification"],
      );
    }),
  );

  it.effect("wakes for any of its pull requests with one note that names each", () =>
    Effect.gen(function* () {
      const t = yield* setup({ first: {}, second: {} });
      yield* t.link("first", "second");
      yield* t.link("second", "first");
      yield* t.pass();
      yield* t.snooze("first");
      yield* t.pass();
      t.change("second", { mergeable: "CONFLICTING" });
      yield* t.pass();
      const second = "failed | #2: merge conflict | It now conflicts with its base branch.";
      assert.deepEqual(yield* t.outcome("first"), { ...AWAKE, notes: [second] });
      yield* t.snooze("second");
      yield* t.pass(4);
      t.change("first", { checks: { lint: "FAILURE" } });
      t.change("second", { comments: [ann(11)] });
      yield* t.pass();
      const { notes } = yield* t.outcome("second");
      assert.equal(notes.length, 1);
      assert.include(notes[0], "#1: checks failed");
      assert.include(notes[0], "#2: new comment");
    }),
  );

  it.effect("leaves one note when the server dies around the commit", () =>
    Effect.gen(function* () {
      const changes = {
        failure: { checks: { lint: "FAILURE" } },
        merge: { state: "MERGED" },
      } satisfies Record<string, RecordedPullRequest>;
      for (const died of ["before", "after"] as const) {
        const t = yield* setup({ [`${died}-failure`]: {}, [`${died}-merge`]: {} });
        for (const name of t.names) yield* t.snooze(name);
        yield* t.pass();
        yield* t.restart((command) => {
          const wakes =
            command.type === "thread.pull-request-snooze.sync"
              ? "wake" in command.update
              : command.type === "thread.pull-request-link.sync" &&
                command.snapshot.state === "merged";
          const crash = Effect.die("the server died");
          if (!wakes) return t.orchestrator.dispatch(command);
          return died === "before"
            ? crash
            : Effect.andThen(t.orchestrator.dispatch(command), crash);
        });
        t.change(`${died}-failure`, changes.failure);
        t.change(`${died}-merge`, changes.merge);
        yield* t.pass(6);
        const notes = Effect.map(t.outcomes, (all) =>
          Object.values(all).map((each) => each.notes.length),
        );
        assert.deepEqual(yield* notes, died === "before" ? [0, 0] : [1, 1]);
        yield* t.restart();
        yield* t.pass(6);
        assert.deepEqual(yield* notes, [1, 1]);
      }
    }),
  );

  it.effect("ends the wait with its snooze, and a later timed snooze never inherits it", () =>
    Effect.gen(function* () {
      const ends: Record<string, (threadId: ThreadId) => ReadonlyArray<Command>> = {
        unsnooze: (threadId) => [{ type: "thread.unsnooze", threadId, reason: "user" }],
        pin: (threadId) => [
          { type: "thread.pin", threadId },
          { type: "thread.unpin", threadId },
        ],
        settle: (threadId) => [
          { type: "thread.settle", threadId },
          { type: "thread.unsettle", threadId, reason: "user" },
        ],
        archive: (threadId) => [
          { type: "thread.archive", threadId },
          { type: "thread.unarchive", threadId },
        ],
        unlink: (threadId) => [unlink(threadId, Object.keys(ends).indexOf("unlink") + 1)],
        replaced: () => [],
      };
      const t = yield* setup(Object.fromEntries(Object.keys(ends).map((name) => [name, {}])));
      for (const name of t.names) yield* t.snooze(name);
      yield* t.pass();
      for (const name of t.names) {
        yield* Effect.forEach(ends[name]!(t.threadOf(name)), t.dispatch);
        if (name !== "replaced") assert.deepEqual(yield* t.outcome(name), AWAKE, name);
        yield* t.dispatch({
          type: "thread.snooze",
          threadId: t.threadOf(name),
          snoozedUntil: at(24 * 60),
        });
        t.change(name, { state: "OPEN", checks: { lint: "FAILURE" }, comments: [ann(5)] });
      }
      yield* t.pass(6);
      assert.deepEqual(
        yield* t.outcomes,
        Object.fromEntries(t.names.map((name) => [name, { ...ASLEEP, waits: false }])),
      );
    }),
  );

  it.effect("ends the wait for a message and for a usage-limit recovery", () =>
    Effect.gen(function* () {
      const t = yield* setup({ limited: {} });
      const threadId = t.threadOf("limited");
      yield* t.snooze("limited");
      yield* t.dispatch({
        type: "message.dispatch",
        threadId,
        messageId: MessageId.make("limited"),
        text: "Go on",
        attachments: [],
        dispatchMode: { type: "defer_start" },
        createdBy: "user",
        creationSource: "web",
      });
      assert.deepEqual(yield* t.outcome("limited"), { ...AWAKE, agentWork: 2 });
      const run = (yield* t.orchestrator.getThreadProjection(threadId)).runs[0]!;
      const now = yield* DateTime.now;
      const events = yield* EventSink.EventSinkV2;
      yield* events.write({
        events: [
          {
            id: EventId.make("limited-run"),
            type: "run.updated",
            threadId,
            occurredAt: now,
            payload: { ...run, status: "failed", completedAt: now },
          },
          turnItemUpdatedEvent(
            "limited-error",
            makeTurnItem(threadId, TurnItemId.make("limited-error"), now, {
              type: "error",
              runId: run.id,
              nodeId: run.rootNodeId,
              status: "failed",
              failure: {
                class: "usage_limit",
                message: "Plan limit reached.",
                code: "usageLimitExceeded",
                retryable: null,
                resetAt: at(60),
              },
            }),
            now,
          ),
        ],
      });
      yield* TestClock.adjust("1 minute");
      yield* t.snooze("limited");
      assert.isTrue((yield* t.outcome("limited")).waits);
      yield* TestClock.adjust("1 minute");
      yield* t.dispatch({
        type: "thread.metadata.update",
        threadId,
        limitRecovery: { runId: run.id, resetAt: at(60), snooze: true },
      });
      t.change("limited", { checks: { lint: "FAILURE" } });
      yield* t.pass(6);
      assert.deepEqual(yield* t.outcome("limited"), {
        ...ASLEEP,
        waits: false,
        agentWork: 2,
      });
    }),
  );

  it.effect("gives a thread that joins a sleeping group only a timed member's wake time", () =>
    Effect.gen(function* () {
      const t = yield* setup({ waiting: {}, timed: {}, joins: {}, alone: {}, stays: {} });
      const group = (name: string, id: string) =>
        t.dispatch({
          type: "thread.group.set",
          threadId: t.threadOf(name),
          group: { id, name: id },
        });
      yield* group("waiting", "mixed");
      yield* group("timed", "mixed");
      yield* group("alone", "waiting");
      yield* t.snooze("waiting");
      yield* t.snooze("alone");
      yield* t.dispatch({
        type: "thread.snooze",
        threadId: t.threadOf("timed"),
        snoozedUntil: at(60),
      });
      yield* group("joins", "mixed");
      yield* group("stays", "waiting");
      const joined = (yield* t.projections.getThreadShell(t.threadOf("joins")))!;
      assert.equal(joined.snoozedUntil && DateTime.formatIso(joined.snoozedUntil), at(60));
      assert.deepEqual(yield* t.outcome("joins"), { ...ASLEEP, waits: false });
      assert.deepEqual(yield* t.outcome("stays"), AWAKE);
    }),
  );

  it.effect("waits again after an undone unsnooze without calling old news new", () =>
    Effect.gen(function* () {
      const t = yield* setup({ undone: {} });
      yield* t.snooze("undone");
      yield* t.pass();
      yield* t.dispatch({
        type: "thread.unsnooze",
        threadId: t.threadOf("undone"),
        reason: "user",
      });
      t.change("undone", {
        checks: { lint: "FAILURE" },
        mergeable: "CONFLICTING",
        comments: [ann(4)],
      });
      yield* TestClock.adjust("1 minute");
      yield* t.snooze("undone");
      yield* t.pass(6);
      assert.deepEqual(yield* t.outcome("undone"), ASLEEP);
      t.change("undone", { checks: { lint: "FAILURE", test: "FAILURE" } });
      yield* t.pass();
      assert.deepEqual(yield* t.outcome("undone"), {
        ...AWAKE,
        notes: ["failed | #1: checks failed | Failed: test."],
      });
    }),
  );

  it.effect("wakes with a note at its time limit, which is never past 30 days", () =>
    Effect.gen(function* () {
      const t = yield* setup({ quiet: {}, capped: {}, gone: {} });
      yield* t.link("quiet", "capped");
      yield* t.snooze("quiet", at(11));
      yield* t.dispatch(unlink(t.threadOf("quiet"), t.numberOf("capped")));
      yield* t.snooze("capped", at(60 * 24 * 60));
      yield* t.snooze("gone");
      t.host.delete(t.numberOf("gone"));
      const capped = (yield* t.projections.getThreadShell(t.threadOf("capped")))!;
      assert.equal(
        capped.snoozedUntil && DateTime.formatIso(capped.snoozedUntil),
        at(30 * 24 * 60 + 2),
      );
      yield* t.pass(8);
      yield* TestClock.adjust("1 minute");
      // Another pull request of the thread may still turn out to be merged in this same pass.
      const { thread } = yield* t.orchestrator.getThreadProjection(t.threadOf("quiet"));
      const { host, repository, number, snapshot } = thread.pullRequests![0]!;
      yield* t.dispatch({
        type: "thread.pull-request-link.sync",
        threadId: thread.id,
        host,
        repository,
        number,
        snapshot: { ...snapshot!, title: "Still open" },
        stack: null,
      });
      assert.deepEqual(yield* t.outcome("quiet"), { ...ASLEEP, asleep: false });
      yield* t.pass(16);
      assert.deepEqual(yield* t.outcomes, {
        quiet: {
          ...AWAKE,
          notes: [
            "updated | #1: snooze time limit reached | T3 Code saw no change to #1 before the snooze ran out.",
          ],
        },
        capped: ASLEEP,
        gone: {
          ...AWAKE,
          notes: [
            "failed | #3: could not read it | T3 Code failed to read it from the host 8 times in a row.",
          ],
        },
      });
    }),
  );

  it.effect("leaves no note on a thread that another machine has or is taking", () =>
    Effect.gen(function* () {
      const t = yield* setup({ expired: {}, merged: {}, commented: {}, closed: {}, later: {} });
      yield* t.snooze("expired", at(10));
      yield* t.link("merged", "commented");
      yield* t.link("closed", "later");
      yield* t.snooze("closed");
      yield* t.snooze("merged", at(10));
      yield* t.snooze("commented");
      yield* t.pass();
      for (const name of t.names) {
        yield* t.dispatch({
          type: "thread.handoff.update",
          threadId: t.threadOf(name),
          expected: null,
          handoff: {
            state: "departing",
            handoffId: `handoff-${name}`,
            environmentId: EnvironmentId.make("other"),
            label: "Other",
          },
        });
      }
      t.change("merged", { state: "MERGED" });
      t.change("closed", { state: "CLOSED" });
      t.change("commented", { comments: [ann(5)] });
      yield* t.pass(12);
      for (const name of t.names) assert.deepEqual((yield* t.outcome(name)).notes, [], name);
      const settle = Effect.gen(function* () {
        const refused = yield* Effect.flip(
          t.dispatch({
            type: "thread.auto-settle",
            threadId: t.threadOf("merged"),
            snapshotAt: yield* DateTime.now,
          }),
        );
        assert.include(String(refused.cause), "has yet to be told how its snooze ended");
      });
      yield* settle;

      for (const name of t.names) {
        yield* t.dispatch({
          type: "thread.handoff.update",
          threadId: t.threadOf(name),
          expected: "departing",
          handoff: null,
        });
      }
      yield* settle;
      const { thread } = yield* t.orchestrator.getThreadProjection(t.threadOf("closed"));
      const later = thread.pullRequests!.find(({ number }) => number === t.numberOf("later"))!;
      yield* t.dispatch({
        type: "thread.pull-request-link.sync",
        threadId: thread.id,
        host: later.host,
        repository: later.repository,
        number: later.number,
        snapshot: { ...later.snapshot!, state: "closed" },
        stack: null,
      });
      yield* t.pass();
      assert.deepEqual(yield* t.outcomes, {
        expired: {
          ...AWAKE,
          notes: [
            "updated | #1: snooze time limit reached | T3 Code saw no change to #1 before the snooze ran out.",
          ],
        },
        merged: { ...AWAKE, notes: ["completed | #2: merged | Merged into main."] },
        commented: { ...AWAKE, notes: ["updated | #3: new comment | Comment from ann."] },
        closed: {
          ...AWAKE,
          notes: [
            "updated | #4: closed; #5: closed | Closed without merging.\nClosed without merging.",
          ],
        },
        later: AWAKE,
      });
    }),
  );

  it.effect("keeps an agent's watch apart, and only that watch tells workflows of a wake", () =>
    Effect.gen(function* () {
      const t = yield* setup({ watched: {}, only: {} });
      const watch = (watching: boolean) =>
        t.dispatch({
          type: "thread.pull-request.watch",
          threadId: t.threadOf("watched"),
          host: "github.com",
          repository: RECORDED_REPOSITORY,
          number: 1,
          watching,
        });
      yield* watch(true);
      yield* t.snooze("watched");
      yield* t.snooze("only");
      yield* t.pass();
      for (const name of t.names) t.change(name, { checks: { lint: "FAILURE" } });
      yield* t.pass();
      const note = (number: number) => [`failed | #${number}: checks failed | Failed: lint.`];
      assert.deepEqual(yield* t.outcomes, {
        watched: { ...AWAKE, notes: [...note(1), "failed | #1: checks failed"], agentWork: 2 },
        only: { ...AWAKE, notes: note(2) },
      });
      const { snapshotSequence } = yield* t.orchestrator.getShellSnapshot();
      const events = yield* EventSink.EventSinkV2;
      const milestones = Effect.fnUntraced(function* (name: string) {
        const stored = yield* Stream.runCollect(
          events.stream({
            threadId: t.threadOf(name),
            afterSequence: 0,
            throughSequence: snapshotSequence,
          }),
        );
        const { thread } = yield* t.orchestrator.getThreadProjection(t.threadOf(name));
        return stored.flatMap(({ event }) => turnMilestone(event)?.of(thread).type ?? []);
      });
      assert.deepEqual(yield* milestones("watched"), ["pr.watch_wake"]);
      assert.deepEqual(yield* milestones("only"), []);
    }),
  );

  it.effect("settles a woken thread after the merge as it would without a snooze", () =>
    Effect.gen(function* () {
      const t = yield* setup({ merges: {} });
      yield* t.snooze("merges");
      yield* t.pass();
      t.change("merges", { state: "MERGED", updatedAt: at(5) });
      yield* t.pass(6);
      assert.equal((yield* t.outcome("merges")).notes.length, 1);
      const [thread] = yield* t.projections.getSettlementCandidates(t.threadOf("merges"));
      assert.isNotNull(
        resolveAutoSettlementAt({
          thread: thread!,
          pullRequest: null,
          nowMs: DateTime.toEpochMillis(yield* DateTime.now),
          autoSettleAfterDays: null,
          autoSettleOnMerge: true,
        }),
      );
    }),
  );

  it.effect("waits for a pull request known only by its branch, and refuses without one", () =>
    Effect.gen(function* () {
      const t = yield* setup({ branch: {}, none: { state: "MERGED" } });
      const refused = yield* Effect.flip(t.snooze("none"));
      assert.include(String(refused.cause), "has no open pull request to wait for.");
      const threadId = ThreadId.make("thread-branch-only");
      yield* t.createThread(threadId);
      const { snapshotSequence } = yield* t.orchestrator.getShellSnapshot();
      yield* t.dispatch({
        type: "thread.pull-request.sync",
        threadId,
        projectId: PROJECT_ID,
        snapshotSequence,
        expected: {
          workspaceRoot: "/workspace/t3code",
          branch: null,
          worktreePath: null,
          linkedPullRequest: null,
          branchPullRequest: null,
        },
        branchPullRequest: {
          projectId: PROJECT_ID,
          repository: RECORDED_REPOSITORY,
          number: 1,
          url: `https://github.com/${RECORDED_REPOSITORY}/pull/1`,
        },
      });
      yield* t.dispatch({
        type: "thread.snooze",
        threadId,
        snoozedUntil: at(24 * 60),
        untilPullRequestChanges: true,
      });
      yield* t.pass();
      t.change("branch", { comments: [ann(5)] });
      yield* t.pass();
      const { turnItems } = yield* t.orchestrator.getThreadProjection(threadId);
      assert.deepEqual(
        turnItems.map((item) => item.type === "notification" && item.summary),
        ["#1: new comment"],
      );
    }),
  );

  it.effect("keeps the baseline on the server", () =>
    Effect.gen(function* () {
      const t = yield* setup({ private: {} });
      yield* t.snooze("private");
      yield* t.pass();
      const threadId = t.threadOf("private");
      const projection = yield* t.orchestrator.getThreadProjection(threadId);
      assert.isDefined(projection.thread.snoozeCondition);
      assert.notProperty(projectThreadProjectionForWire(projection).thread, "snoozeCondition");
      const shell = (yield* t.projections.getThreadShell(threadId))!;
      assert.notProperty(shell, "snoozeCondition");
      const { snapshotSequence } = yield* t.orchestrator.getShellSnapshot();
      const events = yield* EventSink.EventSinkV2;
      const stored = yield* Stream.runCollect(
        events.stream({ threadId, afterSequence: 0, throughSequence: snapshotSequence }),
      );
      assert.isTrue(stored.some(({ event }) => event.type === "thread.snoozed"));
      for (const { event } of stored) {
        assert.notProperty(projectDomainEventForWire(event).payload, "snoozeCondition");
      }
    }),
  );
});
