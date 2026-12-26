import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  CheckpointScopeId,
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  ProjectId,
  type RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2Run,
} from "@t3tools/contracts/orchestrationV2";
import type { WorkflowCause } from "@t3tools/contracts/workflow";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  checkpointCapturedEvent,
  checkpointScopeCreatedEvent,
  checkpointStoreTestLayer,
  makeCheckpoint,
  makeCheckpointScope,
} from "../../testkit/CheckpointFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as CheckpointDiffQuery from "../checkpointing/CheckpointDiffQuery.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ThreadMessageIntake from "../orchestration-v2/ThreadMessageIntake.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as DocumentText from "../provider/DocumentText.ts";
import * as ServerSettings from "../serverSettings.ts";
import { cancel, signal, start, withdraw } from "./stepServices.ts";
import { threads } from "./threadsApi.ts";
import { layerWorkflowHooks } from "../../testkit/WorkflowHooksHarness.ts";
import { step, wait, workflow, type WorkflowDefinition } from "./workflow.ts";
import { agent, ask } from "./workflowAgent.ts";
import { type AgentResult, agentMessageId, WorkflowAgents } from "./WorkflowAgents.ts";
import { causeOfAgent, causeOfMessage, messageCaused, writtenByCaller } from "./workflowCause.ts";
import * as WorkflowEngine from "./WorkflowEngine.ts";
import { Event, on } from "./workflowEvent.ts";
import * as Workflows from "./Workflows.ts";
import * as WorkflowThreads from "./WorkflowThreads.ts";
import type { WorkflowRun } from "./WorkflowStore.ts";

const instanceId = ProviderInstanceId.make("codex");
const adapter = {
  instanceId,
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process is needed for events"),
} as ProviderAdapter.ProviderAdapter["Service"];
const layerDatabase = SqlitePersistence.layerMemory;
const PATCH = "+a line of a patch\n".repeat(6_000);
const layerCheckpointDiffs = CheckpointDiffQuery.layer.pipe(
  Layer.provide(checkpointStoreTestLayer({ diffCheckpoints: () => Effect.succeed(PATCH) })),
  Layer.provide(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
);
const layerServer = WorkflowThreads.layer.pipe(
  Layer.provide(layerCheckpointDiffs),
  Layer.provideMerge(ThreadManagementService.layer),
  Layer.provideMerge(
    Layer.merge(
      ServerSettings.layerTest(),
      ProviderReplayHarness.layerWithRegistry(
        { name: "workflow-events" },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        { databaseLayer: layerDatabase, runEffectWorker: false },
      ),
    ),
  ),
  Layer.provideMerge(CommandReceiptStore.layer),
  Layer.provideMerge(layerDatabase),
);

const layerIntake = layerServer.pipe(
  Layer.provideMerge(DocumentText.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-workflow-events-" })),
  Layer.provideMerge(NodeServices.layer),
);

const server = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const events = yield* EventSink.EventSinkV2;
  const sql = yield* SqlClient.SqlClient;
  const workflowThreads = yield* WorkflowThreads.WorkflowThreads;
  const ends = new Map<string, Deferred.Deferred<AgentResult>>();
  const ticking = yield* Latch.make(true);
  let made = 0;

  const thread = Effect.fnUntraced(function* (
    name: string,
    origin?: { readonly runId: string; readonly workflow: string; readonly step: string },
  ) {
    const threadId = ThreadId.make(name);
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`create:${name}`),
      threadId,
      projectId: ProjectId.make("project:events"),
      title: name,
      modelSelection: { instanceId, model: "gpt-5.1-codex" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: origin === undefined ? "user" : "system",
      creationSource: origin === undefined ? "web" : "server",
      ...(origin === undefined
        ? {}
        : { workflowRun: { environmentId: EnvironmentId.make("local"), ...origin } }),
    });
    return threadId;
  });
  const lastRun = Effect.fnUntraced(function* (threadId: ThreadId) {
    return (yield* projections.getThreadRecords(threadId, ["runs"])).runs.at(-1)!;
  });
  const send = Effect.fnUntraced(function* (
    threadId: ThreadId,
    from: "user" | "system" | { readonly agentOf: ThreadId } | { readonly launched: ThreadId },
    id = `message:${++made}`,
  ) {
    yield* orchestrator.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`send:${id}`),
      threadId,
      messageId: MessageId.make(id),
      text: "Go on.",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      ...(typeof from === "string"
        ? { createdBy: from, creationSource: from === "user" ? "web" : "server" }
        : "agentOf" in from
          ? { createdBy: "agent", creationSource: "mcp", senderThreadId: from.agentOf }
          : {
              createdBy: "agent",
              creationSource: "server",
              dispatchMode: { type: "queue_after_active" },
              notification: {
                source: { kind: "system", launchedThreadId: from.launched },
                outcome: "completed",
                summary: "Launched thread completed",
              },
            }),
    });
    return yield* lastRun(threadId);
  });
  const become = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    status: "running" | "completed" | "rolled_back",
    checkpointId: CheckpointId | null = null,
  ) {
    const now = yield* DateTime.now;
    yield* events.write({
      events: [
        {
          id: EventId.make(`${status}:${run.id}`),
          type: "run.updated",
          threadId: run.threadId,
          runId: run.id,
          occurredAt: now,
          payload: {
            ...run,
            status,
            startedAt: run.startedAt ?? now,
            completedAt: status === "running" ? null : now,
            checkpointId,
          },
        },
      ],
    });
  });
  const begin = (run: OrchestrationV2Run) => become(run, "running");
  const end = Effect.fnUntraced(function* (
    run: OrchestrationV2Run,
    checkpointId: CheckpointId | null = null,
  ) {
    yield* become(run, "completed", checkpointId);
    const waiting = ends.get(run.id);
    if (waiting !== undefined) {
      yield* Deferred.succeed(waiting, { ending: "completed", detail: "", reply: "" });
    }
  });
  const turn = (threadId: ThreadId) =>
    Effect.flatMap(send(threadId, "user"), (run) =>
      end(run, CheckpointId.make(`checkpoint:${run.id}`)),
    );

  const agents = WorkflowAgents.of({
    start: Effect.fnUntraced(function* (input) {
      const threadId =
        input.thread === undefined
          ? yield* thread(`thread:${input.key}`, input.origin)
          : ThreadId.make(input.thread);
      const run = yield* send(threadId, "system", agentMessageId(input.key));
      ends.set(run.id, yield* Deferred.make<AgentResult>());
      return { threadId, turnId: run.id };
    }, Effect.orDie),
    result: (started) => Deferred.await(ends.get(started.turnId)!),
    interrupt: () => Effect.succeed("ended"),
  });
  const boot = <A, E, R>(
    registered: ReadonlyArray<WorkflowDefinition>,
    use: (workflows: Workflows.Workflows["Service"]) => Effect.Effect<A, E, R>,
  ) =>
    TestClock.adjust("1 second").pipe(
      Effect.andThen(
        Effect.raceFirst(
          Effect.scoped(
            Effect.provide(
              Effect.flatMap(Workflows.Workflows, use),
              WorkflowEngine.layer(registered).pipe(
                Layer.provide(Layer.succeed(WorkflowAgents, agents)),
                Layer.provide(Layer.succeed(WorkflowThreads.WorkflowThreads, workflowThreads)),
                Layer.provide(layerWorkflowHooks),
                Layer.provide(Layer.succeed(SqlClient.SqlClient, sql)),
                Layer.provide(NodeCrypto.layer),
              ),
            ),
          ),
          Effect.forever(ticking.whenOpen(TestClock.adjust("1 second"))),
        ),
      ),
    );
  const outcomes = Effect.map(
    sql<{ about: string; outcome: string; workflow: string | null; run: number | null }>`
      SELECT COALESCE(e.event_json ->> '$.threadId', e.type) AS about, o.outcome, r.workflow,
        (SELECT COUNT(*) FROM workflow_runs other
          WHERE other.workflow = r.workflow AND other.rowid <= r.rowid) AS run
      FROM workflow_event_outcomes o
      JOIN workflow_events e ON e.event_id = o.event_id
      LEFT JOIN workflow_runs r ON r.run_id = o.run_id
      ORDER BY e.seq, o.rowid
    `,
    (rows) =>
      rows.map(({ about, outcome, workflow, run }) =>
        workflow === null ? `${about}: ${outcome}` : `${about}: ${outcome} ${workflow} ${run}`,
      ),
  );
  return {
    thread,
    send,
    become,
    begin,
    end,
    turn,
    lastRun,
    boot,
    sql,
    outcomes,
    ticking,
    events,
    orchestrator,
    projections,
  };
});

const ended = (run: WorkflowRun) => run.endedAt !== null;
const completed = (run: WorkflowRun) =>
  assert.strictEqual(run.status, "completed", run.detail ?? "");
const runsOf = (workflows: Workflows.Workflows["Service"], name: string) =>
  Effect.map(workflows.list(), (runs) =>
    runs.filter((run) => run.workflow === name && run.status !== "skipped").toReversed(),
  );

const settled = on({ types: ["thread.run_settled"] });
const held = workflow(
  "held",
  { version: 1, payload: Event, triggers: [settled], returns: Schema.Array(Schema.String) },
  (event) =>
    Effect.gen(function* () {
      yield* wait("go", { returns: Schema.Null });
      return [...event.earlier, event].map((each) => each.id);
    }),
);

it.effect("a burst about one thread is one run after the first, and holds back no other", () =>
  Effect.gen(function* () {
    const { thread, turn, boot, outcomes } = yield* server;
    const busy = yield* thread("busy");
    const quiet = yield* thread("quiet");
    yield* turn(busy);
    yield* boot(
      [held],
      Effect.fnUntraced(function* (workflows) {
        yield* turn(busy);
        yield* workflows.sweep;
        yield* turn(busy);
        yield* turn(busy);
        yield* turn(quiet);
        yield* workflows.sweep;
        const [first, other] = yield* runsOf(workflows, "held");
        assert.lengthOf(yield* runsOf(workflows, "held"), 2);
        yield* turn(busy);
        yield* workflows.signal({ runId: first!.runId, wait: "go" }, null, { id: "go:first" });
        yield* workflows.waitFor(first!.runId, ended);
        yield* workflows.sweep;
        const [, , rest] = yield* runsOf(workflows, "held");
        for (const run of [other!, rest!]) {
          yield* workflows.signal({ runId: run.runId, wait: "go" }, null, { id: run.runId });
        }
        assert.lengthOf(
          (yield* workflows.waitFor(rest!.runId, ended)).result as ReadonlyArray<string>,
          3,
        );
      }),
    );
    assert.deepStrictEqual(yield* outcomes, [
      "busy: started held 1",
      "busy: coalesced held 3",
      "busy: coalesced held 3",
      "quiet: started held 2",
      "busy: started held 3",
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("an event starts its run at once, without the sweep", () =>
  Effect.gen(function* () {
    const { thread, turn, boot, ticking } = yield* server;
    const [first, second] = [yield* thread("first"), yield* thread("second")];
    const seen = yield* Deferred.make<void>();
    const notice = workflow(
      "notice",
      { version: 1, payload: Event, triggers: [settled] },
      (event) =>
        event.threadId === "second"
          ? step("see", { returns: Schema.Boolean }, Deferred.succeed(seen, undefined))
          : Effect.void,
    );
    yield* boot(
      [notice],
      Effect.fnUntraced(function* (workflows) {
        yield* turn(first);
        yield* workflows.sweep;
        const [run] = yield* runsOf(workflows, "notice");
        yield* workflows.waitFor(run!.runId, ended);
        yield* ticking.close;
        yield* turn(second);
        yield* Deferred.await(seen);
      }),
    );
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a server killed right after a start goes on with that run and starts no second", () =>
  Effect.gen(function* () {
    const { thread, turn, boot, sql, outcomes } = yield* server;
    const busy = yield* thread("busy");
    yield* boot([held], () => Effect.void);
    yield* turn(busy);
    yield* boot([held], (workflows) => workflows.sweep);
    // The run is there, and what was to be written next is not.
    yield* sql`UPDATE workflow_event_outcomes SET outcome = 'pending', run_id = NULL`;
    yield* turn(busy);
    yield* boot([held], (workflows) => workflows.sweep);
    assert.deepStrictEqual(yield* outcomes, ["busy: started held 1", "busy: pending"]);
    yield* boot([], () => Effect.void);
    assert.deepStrictEqual(yield* outcomes, ["busy: started held 1", "busy: refused"]);
  }).pipe(Effect.provide(layerServer)),
);

const relay = (name: string, from: string | undefined, to: string | undefined) =>
  workflow(
    name,
    {
      version: 1,
      payload: Event,
      triggers: [
        on({
          types: ["thread.run_settled"],
          ...(from === undefined ? {} : { threadIds: [from] }),
        }),
      ],
    },
    () =>
      agent("say", {
        brief: "Go on.",
        ...(to === undefined ? { project: "project:events" } : { thread: { threadId: to } }),
      }).pipe(Effect.asVoid),
  );

it.effect("workflows that set each other off stop, and a person starts them again", () =>
  Effect.gen(function* () {
    const { thread, send, turn, end, lastRun, boot, outcomes, sql } = yield* server;
    const [one, two, other] = [yield* thread("one"), yield* thread("two"), yield* thread("other")];
    yield* boot(
      [relay("ping", "one", "two"), relay("pong", "two", "one"), relay("own", "other", "other")],
      Effect.fnUntraced(function* (workflows) {
        const goOn = Effect.fnUntraced(function* (name: string, threadId: ThreadId) {
          const before = yield* lastRun(threadId);
          yield* workflows.sweep;
          const run = (yield* runsOf(workflows, name)).at(-1)!;
          const now = yield* workflows.waitFor(run.runId, (at) => at.status !== "running");
          assert.strictEqual(now.status, "waiting", now.detail ?? "");
          assert.notStrictEqual((yield* lastRun(threadId)).id, before?.id);
          yield* end(yield* lastRun(threadId));
          yield* workflows.waitFor(run.runId, ended);
        });
        yield* turn(other);
        yield* goOn("own", other);
        yield* workflows.sweep;

        yield* turn(one);
        yield* goOn("ping", two);
        yield* goOn("pong", one);
        yield* workflows.sweep;

        yield* turn(one);
        yield* workflows.sweep;
        const asked = yield* lastRun(two);
        yield* end(yield* send(one, { agentOf: two }));
        yield* end(asked);
        yield* workflows.sweep;
        assert.include(
          (yield* workflows.list({ status: "skipped" })).map((run) => run.detail).join("\n"),
          "ping",
        );
      }),
    );
    assert.deepStrictEqual(yield* outcomes, [
      "other: started own 1",
      "other: refused",
      "one: started ping 1",
      "two: started pong 1",
      "one: refused",
      "one: started ping 3",
      "one: refused",
      "two: started pong 2",
    ]);
    assert.isEmpty(
      yield* sql`SELECT 1 FROM workflow_event_outcomes WHERE detail IS NULL
      AND outcome = 'refused'`,
    );
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a chain of different workflows ends after three hops", () =>
  Effect.gen(function* () {
    const { thread, turn, end, lastRun, boot, outcomes } = yield* server;
    const threads = yield* Effect.forEach([0, 1, 2, 3, 4], (at) => thread(`t${at}`));
    yield* boot(
      threads.map((_, at) => relay(`w${at}`, `t${at}`, `t${at + 1}`)).slice(0, 5),
      Effect.fnUntraced(function* (workflows) {
        yield* thread("t5");
        yield* turn(threads[0]!);
        for (const at of [0, 1, 2, 3]) {
          yield* workflows.sweep;
          const [run] = yield* runsOf(workflows, `w${at}`);
          yield* workflows.waitFor(run!.runId, (now) => now.status !== "running");
          yield* end(yield* lastRun(threads[at + 1]!));
        }
        yield* workflows.sweep;
      }),
    );
    assert.deepStrictEqual(yield* outcomes, [
      "t0: started w0 1",
      "t1: started w1 1",
      "t2: started w2 1",
      "t3: started w3 1",
      "t4: refused",
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a person who writes in a thread a workflow started makes the turn theirs", () =>
  Effect.gen(function* () {
    const { thread, turn, end, lastRun, boot, sql, outcomes } = yield* server;
    const asked = yield* thread("asked");
    yield* boot(
      [relay("open", undefined, undefined)],
      Effect.fnUntraced(function* (workflows) {
        yield* turn(asked);
        yield* workflows.sweep;
        const [run] = yield* runsOf(workflows, "open");
        yield* workflows.waitFor(run!.runId, (now) => now.status !== "running");
        const [step] = (yield* workflows.get(run!.runId)).steps;
        const opened = ThreadId.make(step!.threadId!);
        yield* end(yield* lastRun(opened));
        yield* workflows.sweep;
        yield* turn(opened);
        yield* workflows.sweep;
      }),
    );
    const [opened] = yield* sql<{ thread_id: string }>`
      SELECT thread_id FROM orchestration_v2_projection_threads
      WHERE payload_json -> '$.workflowRun' IS NOT NULL ORDER BY rowid LIMIT 1
    `;
    assert.deepStrictEqual(yield* outcomes, [
      "asked: started open 1",
      `${opened!.thread_id}: refused`,
      `${opened!.thread_id}: started open 3`,
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect(
  "a wait has the event that came before it opened, once, and none from before its run",
  () =>
    Effect.gen(function* () {
      const { thread, turn, boot } = yield* server;
      const watched = yield* thread("watched");
      const watcher = workflow(
        "watcher",
        { version: 1, payload: Schema.Struct({}), returns: Schema.Array(Schema.Boolean) },
        () =>
          Effect.gen(function* () {
            yield* wait("go", { returns: Schema.Null });
            const next = { on: on({ types: ["thread.run_settled"], threadIds: ["watched"] }) };
            const first = yield* wait("first", { ...next, timeout: "1 minute" });
            const second = yield* wait("second", { ...next, timeout: "1 minute" });
            return [Option.isSome(first), Option.isSome(second)];
          }),
      );
      yield* boot(
        [watcher],
        Effect.fnUntraced(function* (workflows) {
          yield* turn(watched);
          const { runId } = yield* workflows.start("watcher", {}, { idempotencyKey: "one" });
          yield* turn(watched);
          yield* workflows.signal({ runId, wait: "go" }, null, { id: "go" });
          const run = yield* workflows.waitFor(runId, ended);
          assert.deepStrictEqual(run.result, [true, false]);
        }),
      );
    }).pipe(Effect.provide(layerServer)),
);

it.effect("events deleted before they were read are told as a gap, and the ones after count", () =>
  Effect.gen(function* () {
    const { thread, turn, boot, sql, outcomes } = yield* server;
    const busy = yield* thread("busy");
    const ends = workflow(
      "ends",
      {
        version: 1,
        payload: Event,
        triggers: [on({ types: ["workflow.run_ended"], workflows: ["held"] })],
      },
      () => Effect.void,
    );
    const waiter = workflow("waiter", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("next", { on: settled, timeout: "10 minutes" })),
    );
    const registered = [held, ends, waiter];
    const missed = yield* boot(
      registered,
      Effect.fnUntraced(function* (workflows) {
        const { runId } = yield* workflows.start("waiter", {}, { idempotencyKey: "one" });
        yield* workflows.waitFor(runId, (run) => run.detail === "next");
        return runId;
      }),
    );
    yield* turn(busy);
    yield* sql`
      INSERT INTO orchestration_v2_projection_metadata (
        projection_name, schema_version, last_sequence, updated_at
      ) SELECT ${EVENT_LOG_PRUNED_THROUGH}, 2, MAX(sequence), '' FROM orchestration_events
    `;
    yield* sql`DELETE FROM orchestration_events`;
    const late = workflow(
      "late",
      { version: 1, payload: Event, triggers: [settled] },
      () => Effect.void,
    );
    yield* boot(
      [...registered, late],
      Effect.fnUntraced(function* (workflows) {
        yield* workflows.sweep;
        yield* TestClock.adjust("10 minutes");
        yield* workflows.waitFor(missed, ended);
        const { steps } = yield* workflows.get(missed);
        assert.include(steps[0]?.detail, "Events were deleted");
        yield* turn(busy);
        yield* workflows.sweep;
        const [gap] = yield* runsOf(workflows, "held");
        assert.strictEqual(gap?.status, "stopped");
        assert.include(gap?.detail, "Events were deleted");
        assert.deepStrictEqual(yield* runsOf(workflows, "ends"), []);
      }),
    );
    assert.deepStrictEqual(yield* outcomes, [
      "gap: gap",
      "gap: gap waiter 1",
      "busy: started held 2",
      "busy: started late 1",
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("what wakes a run stays behind it, and only a step of its own starts that again", () =>
  Effect.gen(function* () {
    const { thread, turn, end, lastRun, boot, outcomes } = yield* server;
    const [one, two] = [yield* thread("one"), yield* thread("two")];
    const helper = workflow("helper", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(
        step("wake", { returns: Schema.String }, signal({ workflow: "back", channel: "go" }, null)),
      ),
    );
    const other = workflow("other", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.andThen(
        ask("sure", { title: "Sure?", choices: ["Yes"] }),
        wait("never", { returns: Schema.Null }),
      ),
    );
    const Target = Schema.Struct({ run: Schema.String });
    const asker = workflow("asker", { version: 1, payload: Target }, ({ run }) =>
      Effect.asVoid(step("withdraw", { returns: Schema.String }, withdraw({ run, name: "sure" }))),
    );
    const ender = workflow("ender", { version: 1, payload: Target }, ({ run }) =>
      step("cancel", { returns: Schema.Undefined }, Effect.asVoid(cancel(run, "Done."))),
    );
    const forth = relay("forth", "one", "two");
    const back = workflow(
      "back",
      {
        version: 1,
        payload: Event,
        returns: Schema.String,
        triggers: [on({ types: ["thread.run_settled"], threadIds: ["two"] })],
      },
      (event) =>
        Effect.gen(function* () {
          yield* wait("go", { returns: Schema.Null, channel: "go" });
          yield* wait("ended", { on: on({ types: ["workflow.run_ended"], workflows: ["other"] }) });
          yield* step(
            "send",
            { returns: Schema.Undefined },
            Effect.asVoid(threads.send("one", "Go on.")),
          );
          return yield* step(
            "start",
            { returns: Schema.String },
            Effect.map(start(forth, event, { key: "again" }), ({ runId }) => runId),
          );
        }),
    );
    yield* boot(
      [helper, other, asker, ender, forth, back],
      Effect.fnUntraced(function* (workflows) {
        yield* turn(one);
        yield* workflows.sweep;
        const [first] = yield* runsOf(workflows, "forth");
        yield* workflows.waitFor(first!.runId, (run) => run.status !== "running");
        yield* end(yield* lastRun(two));
        yield* workflows.sweep;
        const [woken] = yield* runsOf(workflows, "back");
        yield* workflows.waitFor(woken!.runId, (run) => run.detail === "go");
        yield* workflows.start("helper", {}, { idempotencyKey: "by a person" });
        yield* workflows.waitFor(woken!.runId, (run) => run.detail === "ended");
        const cancelled = yield* workflows.start("other", {}, { idempotencyKey: "by a person" });
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "sure");
        const target = { run: cancelled.runId };
        yield* workflows.start("asker", target, { idempotencyKey: "by a person" });
        yield* workflows.waitFor(cancelled.runId, (run) => run.detail === "never");
        yield* workflows.start("ender", target, { idempotencyKey: "by a person" });
        const run = yield* workflows.waitFor(woken!.runId, ended);
        yield* workflows.waitFor(String(run.result), (again) => again.status !== "running");
        for (const threadId of [one, two]) {
          yield* end(yield* lastRun(threadId));
          yield* workflows.sweep;
        }
        assert.lengthOf(yield* runsOf(workflows, "forth"), 2);
        assert.lengthOf(yield* runsOf(workflows, "back"), 1);
        for (const { detail } of yield* workflows.list({ status: "skipped" })) {
          assert.include(detail, "(forth → helper → asker → ender → other → back)");
        }
      }),
    );
    assert.deepStrictEqual((yield* outcomes).slice(-2), ["one: refused", "two: refused"]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a turn goes back to all that wrote in it, and a queued message to who edited it", () =>
  Effect.gen(function* () {
    const {
      thread,
      send,
      become,
      begin,
      end,
      lastRun,
      boot,
      sql,
      events,
      projections,
      orchestrator,
    } = yield* server;
    const [asked, made] = [yield* thread("asked"), yield* thread("made")];
    const say = (name: string) =>
      workflow(name, { version: 1, payload: Schema.Struct({}) }, () =>
        step("say", { returns: Schema.Undefined }, Effect.asVoid(threads.send("asked", name))),
      );
    const namesOf = (cause: WorkflowCause | null) => cause?.workflows.map(({ name }) => name);
    const behind = (threadId: ThreadId) => Effect.map(causeOfAgent(sql, threadId), namesOf);
    yield* boot(
      [say("first"), say("later")],
      Effect.fnUntraced(function* (workflows) {
        const run = Effect.fnUntraced(function* (name: string) {
          const { runId } = yield* workflows.start(name, {}, { idempotencyKey: name });
          completed(yield* workflows.waitFor(runId, (at) => at.status !== "running"));
          return yield* lastRun(asked);
        });
        const turn = yield* run("first");
        yield* begin(turn);
        const given = Effect.fnUntraced(function* (
          { id: runId, threadId }: OrchestrationV2Run,
          id: MessageId,
          more: Partial<OrchestrationV2ConversationMessage> = {},
        ) {
          const now = yield* DateTime.now;
          const { messages } = yield* projections.getThreadRecords(threadId, ["messages"]);
          yield* events.write({
            events: [
              {
                id: EventId.make(id),
                type: "message.updated",
                threadId,
                runId,
                occurredAt: now,
                payload: {
                  ...messages.at(-1)!,
                  id,
                  runId,
                  senderThreadId: undefined,
                  createdAt: now,
                  updatedAt: now,
                  ...more,
                },
              },
            ],
          });
        });
        const steer = Effect.fnUntraced(function* (to: OrchestrationV2Run, name: string) {
          const id = MessageId.make(`steer:${name}`);
          yield* messageCaused(id, {
            root: { environmentId: EnvironmentId.make("local"), runId: "run" },
            hops: 0,
            workflows: [{ environmentId: EnvironmentId.make("local"), name }],
          });
          yield* given(to, id);
        });
        yield* steer(turn, "second");
        assert.deepStrictEqual(yield* behind(asked), ["second", "first"]);
        yield* begin(yield* send(made, { agentOf: asked }));
        yield* end(yield* lastRun(asked));

        yield* TestClock.adjust("1 second");
        const undone = yield* send(asked, "user");
        yield* begin(undone);
        assert.isUndefined(yield* behind(asked));
        yield* become(undone, "rolled_back");
        assert.deepStrictEqual(yield* behind(asked), ["second", "first"]);
        const resumed = yield* send(asked, "system");
        yield* begin(resumed);
        yield* steer(resumed, "third");
        assert.deepStrictEqual(yield* behind(asked), ["third", "second", "first"]);
        yield* end(yield* lastRun(asked));
        yield* steer(yield* lastRun(made), "fourth");
        yield* begin(yield* send(asked, { launched: made }));
        assert.sameMembers((yield* behind(asked))!, ["fourth", "third", "second", "first"]);
        yield* end(yield* lastRun(asked));

        yield* begin(yield* send(asked, "user"));
        const busy = yield* lastRun(asked);
        yield* orchestrator.dispatch({
          type: "delegated_task.request",
          commandId: CommandId.make("delegate"),
          parentThreadId: asked,
          parentRunId: busy.id,
          parentNodeId: busy.rootNodeId!,
          task: "Help.",
          modelSelection: { instanceId, model: "gpt-5.1-codex" },
          runtimeMode: "full-access",
          interactionMode: "default",
          createdBy: "agent",
          creationSource: "mcp",
        });
        const [task] = (yield* projections.getThreadRecords(asked, ["subagents"])).subagents;
        const helping = yield* lastRun(task!.childThreadId!);
        yield* begin(helping);
        yield* steer(helping, "fifth");
        assert.isUndefined(yield* behind(asked));
        yield* given(busy, MessageId.make("helped"), {
          createdBy: "agent",
          creationSource: "server",
          delegatedCompletion: { parentRunId: busy.id, generation: 1, taskIds: [task!.id] },
        });
        assert.deepStrictEqual(yield* behind(asked), ["fifth"]);
        yield* given(busy, MessageId.make("both ended"), {
          createdBy: "agent",
          creationSource: "server",
          notification: {
            source: { kind: "subagent" },
            outcome: "completed",
            summary: "2 subagents finished",
            threads: [{ threadId: made }, { threadId: ThreadId.make("elsewhere") }],
          },
        });
        assert.sameMembers((yield* behind(asked))!, ["fifth", "fourth", "second", "first"]);
        const queued = yield* run("later");
        assert.strictEqual(queued.status, "queued");
        const edit = (by: string) => ({
          type: "queued-run.edit" as const,
          commandId: CommandId.make(`edit:${by}`),
          threadId: asked,
          runId: queued.id,
          text: "Something else.",
        });
        const editFrom = Effect.fnUntraced(function* (from: ThreadId, askedBy?: RunId) {
          const command = edit(from);
          yield* orchestrator
            .dispatch(command)
            .pipe(
              yield* writtenByCaller(command.commandId, { thread: { threadId: from } }, askedBy),
            );
          return namesOf(yield* causeOfMessage(sql, queued.userMessageId));
        });
        assert.deepStrictEqual(yield* editFrom(ThreadId.make("unused")), ["later"]);
        assert.deepStrictEqual(yield* editFrom(made), ["later", "fourth", "second", "first"]);
        yield* ThreadMessageIntake.dispatchCommand(edit("a person"), { managesProviders: true });
        const goesOn = yield* editFrom(ThreadId.make("answers"), turn.id);
        assert.deepStrictEqual(goesOn, ["second", "first"]);
        yield* ThreadMessageIntake.dispatchCommand(edit("them"), { managesProviders: true });
        yield* end(busy);
        yield* begin(yield* lastRun(asked));
        assert.strictEqual((yield* lastRun(asked)).status, "running");
        assert.isUndefined(yield* behind(asked));
      }),
    );
  }).pipe(Effect.provide(layerIntake)),
);

it.effect("a turn from before is told to nobody when its record is written again", () =>
  Effect.gen(function* () {
    const { thread, send, end, lastRun, events, boot, outcomes } = yield* server;
    const before = yield* send(yield* thread("before"), "user");
    yield* end(before);
    const waiter = workflow("waiter", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("next", { on: settled, timeout: "10 minutes" })),
    );
    yield* boot(
      [held, waiter],
      Effect.fnUntraced(function* (workflows) {
        const { runId } = yield* workflows.start("waiter", {}, { idempotencyKey: "one" });
        yield* workflows.waitFor(runId, (run) => run.detail === "next");
        const at = yield* DateTime.now;
        const { id: turn, threadId } = before;
        yield* events.write({
          events: [
            {
              id: EventId.make("captured"),
              type: "run.updated",
              threadId,
              runId: turn,
              occurredAt: at,
              payload: {
                ...(yield* lastRun(threadId)),
                checkpointId: CheckpointId.make("checkpoint:late"),
              },
            },
          ],
        });
        yield* workflows.sweep;
      }),
    );
    assert.deepStrictEqual(yield* outcomes, []);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("an agent starts no workflow that is behind its turn, until a person writes there", () =>
  Effect.gen(function* () {
    const { thread, send, turn, begin, end, lastRun, boot, sql } = yield* server;
    const job = workflow("job", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(agent("work", { brief: "Work.", project: "project:events" })),
    );
    const next = workflow("next", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.asVoid(wait("go", { returns: Schema.Null })),
    );
    const asks = workflow("asks", { version: 1, payload: Schema.Struct({}) }, () =>
      Effect.andThen(
        ask("sure", { title: "Sure?", choices: ["Yes"] }),
        step("fail", { returns: Schema.Undefined }, Effect.fail("No.")),
      ),
    );
    yield* boot(
      [job, next, asks],
      Effect.fnUntraced(function* (workflows) {
        const { runId } = yield* workflows.start("job", {}, { idempotencyKey: "first" });
        yield* workflows.waitFor(runId, (now) => now.status !== "running");
        const working = ThreadId.make((yield* workflows.get(runId)).steps[0]!.threadId!);
        const startFrom = (fromThread: ThreadId, name: string) =>
          workflows.start(name, {}, { idempotencyKey: `${fromThread}/${name}`, fromThread });
        const refusal = (fromThread: ThreadId) =>
          startFrom(fromThread, "job").pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );

        yield* begin(yield* lastRun(working));
        assert.include(yield* refusal(working), "it would be a loop");
        const asked = yield* thread("asked");
        yield* begin(yield* send(asked, { agentOf: working }));
        assert.include(yield* refusal(asked), "it would be a loop");
        yield* end(yield* lastRun(working));
        assert.include(yield* refusal(working), "it would be a loop");

        const history = yield* workflows.list({ status: "skipped" });
        assert.sameMembers(
          history.map((run) => run.workflow),
          ["job", "job"],
        );
        for (const run of history) assert.include(run.detail, "it would be a loop");

        const other = yield* workflows.start("next", {}, { idempotencyKey: "by a person" });
        yield* workflows.waitFor(other.runId, (now) => now.detail === "go");
        const go = { runId: other.runId, wait: "go" };
        yield* workflows.signal(go, null, { id: "go", fromThread: working });
        yield* workflows.resume(other.runId);
        const cancelled = yield* workflows.start("next", {}, { idempotencyKey: "to cancel" });
        yield* workflows.cancel(cancelled.runId, "Done.", { fromThread: working });
        const started = yield* startFrom(working, "next");
        const bystander = yield* thread("bystander");
        yield* begin(yield* send(bystander, "user"));
        yield* workflows.cancel(started.runId, "Done.", { fromThread: bystander });
        for (const { cause } of yield* sql<{ cause: string }>`
          SELECT cause_json AS cause FROM workflow_runs WHERE workflow = 'next'
        `) {
          assert.include(cause, '"job"');
        }

        const { runId: asking } = yield* startFrom(working, "asks");
        const byJob = Effect.map(
          sql<{ cause: string | null }>`
            SELECT cause_json AS cause FROM workflow_runs WHERE run_id = ${asking}
          `,
          ([run]) => run!.cause?.includes('"job"') ?? false,
        );
        const paused = workflows.waitFor(asking, (now) => now.status === "paused");
        yield* workflows.waitFor(asking, (now) => now.detail === "sure");
        assert.isTrue(yield* byJob);
        yield* workflows.answer(asking, "sure", { choice: "Yes" });
        yield* paused;
        assert.isFalse(yield* byJob);
        yield* workflows.resume(asking, { fromThread: working });
        yield* paused;
        assert.isTrue(yield* byJob);
        yield* workflows.resume(asking);
        assert.isFalse(yield* byJob);

        yield* turn(working);
        yield* startFrom(working, "job");
        assert.lengthOf(yield* runsOf(workflows, "job"), 2);
      }),
    );
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a step run again forks once, sends once, and asks again for what was refused", () =>
  Effect.gen(function* () {
    const { thread, turn, boot, sql, orchestrator } = yield* server;
    const [source, unused] = [yield* thread("source"), yield* thread("unused")];
    yield* turn(source);
    yield* orchestrator.dispatch({
      type: "thread.snooze",
      commandId: CommandId.make("snooze"),
      threadId: source,
      snoozedUntil: "2099-01-01T00:00:00.000Z",
    });
    const tries: Array<ReadonlyArray<string>> = [];
    const act = workflow("act", { version: 1, payload: Schema.Struct({}) }, () =>
      step(
        "act",
        { returns: Schema.Undefined, retry: { times: 1 } },
        Effect.gen(function* () {
          yield* threads.unsnooze("source");
          const forks = [yield* threads.fork("source"), yield* threads.fork("source")];
          const sent = yield* threads.send("source", `Try ${tries.length + 1}`);
          const late = yield* Effect.result(threads.fork("unused"));
          tries.push([...forks, sent.runId, late._tag]);
          if (tries.length > 1) return;
          yield* turn(unused);
          return yield* Effect.fail("the server went down");
        }),
      ),
    );
    yield* boot(
      [act],
      Effect.fnUntraced(function* (workflows) {
        const { runId } = yield* workflows.start("act", {}, { idempotencyKey: "one" });
        completed(yield* workflows.waitFor(runId, (at) => at.status !== "running"));
        assert.includeMembers(
          (yield* workflows.get(runId)).references.map((reference) => reference.key),
          ["source", ...tries[0]!.slice(0, 2)],
        );
      }),
    );
    const [first, second] = tries;
    assert.deepStrictEqual(second!.slice(0, 3), first!.slice(0, 3));
    assert.deepStrictEqual([first![3], second![3]], ["Failure", "Success"]);
    assert.deepStrictEqual(
      yield* sql`
        SELECT payload_json ->> '$.lineage.parentThreadId' AS source, COUNT(*) AS forks
        FROM orchestration_v2_projection_threads
        WHERE payload_json ->> '$.lineage.relationshipToParent' = 'fork'
        GROUP BY source ORDER BY source
      `,
      [
        { source: "source", forks: 2 },
        { source: "unused", forks: 1 },
      ],
    );
    assert.deepStrictEqual(
      yield* sql`
        SELECT payload_json ->> '$.text' AS text FROM orchestration_v2_projection_messages
        WHERE thread_id = 'source' ORDER BY rowid
      `,
      [{ text: "Go on." }, { text: "Try 1" }],
    );
    assert.isNull((yield* orchestrator.getThreadShell(source))!.snoozedUntil);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("what a step sent or forked goes back to its run until a person writes there", () =>
  Effect.gen(function* () {
    const { thread, send, turn, end, lastRun, boot, sql, outcomes } = yield* server;
    const [same, asked, quiet] = [
      yield* thread("same"),
      yield* thread("asked"),
      yield* thread("quiet"),
    ];
    const branch = workflow(
      "branch",
      { version: 1, payload: Event, triggers: [settled] },
      (event) =>
        step(
          "branch",
          { returns: Schema.Undefined },
          Effect.gen(function* () {
            if (event.threadId === null) return;
            const to = event.threadId === "same" ? "same" : yield* threads.fork(event.threadId);
            if (event.threadId !== "quiet") yield* threads.send(to, "Try it another way.");
          }),
        ),
    );
    const forkOf = (source: ThreadId) =>
      sql<{ thread_id: ThreadId }>`
        SELECT thread_id FROM orchestration_v2_projection_threads
        WHERE payload_json ->> '$.lineage.parentThreadId' = ${source}
      `.pipe(Effect.map(([row]) => row!.thread_id));
    yield* boot(
      [branch],
      Effect.fnUntraced(function* (workflows) {
        const goOn = Effect.gen(function* () {
          yield* workflows.sweep;
          const run = (yield* runsOf(workflows, "branch")).at(-1)!;
          completed(yield* workflows.waitFor(run.runId, (at) => at.status !== "running"));
        });
        yield* turn(same);
        yield* goOn;
        yield* end(yield* lastRun(same));
        yield* goOn;

        yield* turn(asked);
        yield* goOn;
        yield* end(yield* lastRun(yield* forkOf(asked)));
        yield* goOn;
        yield* turn(yield* forkOf(asked));
        yield* goOn;

        yield* turn(quiet);
        yield* goOn;
        yield* end(yield* send(yield* forkOf(quiet), "system"));
        yield* goOn;
        yield* turn(yield* forkOf(quiet));
        yield* goOn;
      }),
    );
    const [first, second] = [yield* forkOf(asked), yield* forkOf(quiet)];
    assert.deepStrictEqual(yield* outcomes, [
      "same: started branch 1",
      "same: refused",
      "asked: started branch 3",
      `${first}: refused`,
      `${first}: started branch 5`,
      "quiet: started branch 6",
      `${second}: refused`,
      `${second}: started branch 8`,
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a diff is of the turn that ended last, and one that is not there says why", () =>
  Effect.gen(function* () {
    const { thread, send, end, events, sql } = yield* server;
    const all = yield* WorkflowThreads.WorkflowThreads;
    const id = yield* thread("worked");
    const scopeId = CheckpointScopeId.make("scope:worked");
    const now = yield* DateTime.now;
    assert.deepStrictEqual(yield* all.diff(id), { status: "none", runId: null, reason: "no_turn" });
    const first = yield* send(id, "user");
    assert.deepStrictEqual(yield* all.diff(id), { status: "pending", runId: first.id });

    const done = { ...first, status: "completed", startedAt: now, completedAt: now } as const;
    const updated = (name: string, run: OrchestrationV2Run) => ({
      id: EventId.make(name),
      type: "run.updated" as const,
      threadId: id,
      runId: run.id,
      occurredAt: now,
      payload: run,
    });
    yield* events.writeWithEffects({
      commandId: CommandId.make("ended"),
      events: [updated("ended", done)],
      effects: [
        {
          id: `effect:checkpoint.capture:${first.id}`,
          commandId: CommandId.make("ended"),
          threadId: id,
          request: { type: "checkpoint.capture", runId: first.id, scopeId },
        },
      ],
    });
    assert.deepStrictEqual(yield* all.diff(id), { status: "pending", runId: first.id });

    const files = Array.from({ length: 501 }, (_, at) => ({
      path: `file-${at}`,
      kind: "modified",
      additions: 1,
      deletions: 0,
    }));
    const checkpoint = makeCheckpoint(id, scopeId, 1, now, {
      runId: first.id,
      appRunOrdinal: first.ordinal,
      files,
    });
    yield* events.write({
      events: [
        checkpointScopeCreatedEvent("scope", makeCheckpointScope(id, scopeId, now)),
        checkpointCapturedEvent("before", makeCheckpoint(id, scopeId, 0, now)),
        checkpointCapturedEvent("after", checkpoint),
        updated("kept", { ...done, checkpointId: checkpoint.id }),
      ],
    });
    yield* sql`UPDATE orchestration_v2_effect_outbox SET status = 'succeeded'`;
    const second = yield* send(id, "user");
    const ready = yield* all.diff(id);
    assert(ready.status === "ready");
    assert.strictEqual(ready.runId, first.id);
    assert.isTrue(ready.truncated);
    assert.lengthOf(ready.files, 500);
    assert.isTrue(ready.diff.length <= 100_000 && PATCH.startsWith(ready.diff));
    assert.isTrue(ready.diff.endsWith("patch\n"));

    yield* end(second);
    assert.deepStrictEqual(yield* all.diff(id), {
      status: "none",
      runId: second.id,
      reason: "capture_failed",
    });
    assert.strictEqual((yield* all.diff(id, first.id)).status, "ready");
    assert.include((yield* Effect.flip(all.diff("nowhere"))).message, "Thread nowhere");
    assert.include((yield* Effect.flip(all.diff(id, "nothing"))).message, "no turn nothing");
  }).pipe(Effect.provide(layerServer)),
);
