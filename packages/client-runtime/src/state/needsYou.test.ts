import { EnvironmentId, RuntimeRequestId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2PendingRuntimeRequestSummary,
  type OrchestrationV2ThreadProjection,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import type {
  WorkflowCounts,
  WorkflowQuestion,
  WorkflowRun,
  WorkflowRunsSnapshot,
} from "@t3tools/contracts/workflow";
import { describe, expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as TestClock from "effect/testing/TestClock";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import { EnvironmentRegistry } from "../connection/registry.ts";
import { EnvironmentSupervisor } from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { createNeedsYouAtoms, type NeedsYouBody, type NeedsYouEntry } from "./needsYou.ts";
import {
  createNeedsYouSessionAtom,
  needsYouFocusStatus,
  needsYouKeyAction,
  needsYouRows,
  needsYouSession,
  needsYouTakesAnswer,
  openNeedsYouSession,
  type NeedsYouEvent,
  type NeedsYouSession,
} from "./needsYouSession.ts";
import { v2Projection, v2ShellSnapshot, v2ThreadShell } from "./orchestrationV2TestFixtures.ts";
import { environmentConnectionAtom } from "./runtime.ts";
import { createEnvironmentThreadShellAtoms } from "./threadShell.ts";

const home = EnvironmentId.make("home");
const box = EnvironmentId.make("box");
const away = EnvironmentId.make("away");

const at = (minute: number) => DateTime.makeUnsafe(Date.UTC(2026, 5, 20, 0, minute));
const iso = (minute: number) => DateTime.formatIso(at(minute));

const ask = (
  id: string,
  kind: OrchestrationV2PendingRuntimeRequestSummary["kind"],
  minute: number,
  userOnly = false,
): OrchestrationV2PendingRuntimeRequestSummary => ({
  id: RuntimeRequestId.make(id),
  kind,
  createdAt: at(minute),
  ...(userOnly ? { userOnly: true } : {}),
});

const thread = (
  id: string,
  changes: Partial<OrchestrationV2ThreadShell> = {},
): OrchestrationV2ThreadShell => ({
  ...v2ThreadShell,
  id: ThreadId.make(id),
  title: id,
  ...changes,
});

const working = { status: "running" as const, activityRunStatus: "running" as const };
const childOf = (parent: string, sideChat = false) => ({
  lineage: {
    rootThreadId: ThreadId.make(parent),
    parentThreadId: ThreadId.make(parent),
    relationshipToParent: sideChat ? ("fork" as const) : ("subagent" as const),
    ...(sideChat ? { sideChat: true } : {}),
  },
});

const run = (runId: string, status: WorkflowRun["status"], minute: number): WorkflowRun => ({
  runId,
  workflow: "release",
  version: 1,
  title: `Run ${runId}`,
  status,
  detail: null,
  result: null,
  pauses: 0,
  retired: false,
  resumesAt: null,
  parentRunId: null,
  parentStep: null,
  startedAt: iso(0),
  updatedAt: iso(minute),
  endedAt: status === "completed" ? iso(minute) : null,
});
const question = (runId: string, minute: number): WorkflowQuestion => ({
  runId,
  name: "ship",
  request: { title: "Ship it?", choices: ["Yes", "No"] },
  askedAt: iso(minute),
  thread: null,
});

const setup = Effect.fnUntraced(function* () {
  const requests = yield* Queue.unbounded<unknown>();
  const projection = yield* SubscriptionRef.make<OrchestrationV2ThreadProjection>(v2Projection);
  const session = {
    client: {
      [ORCHESTRATION_V2_WS_METHODS.getThreadProjection]: (input: unknown) =>
        Effect.andThen(Queue.offer(requests, input), SubscriptionRef.get(projection)),
    },
  } as unknown as RpcSession;
  const supervisor = {
    target: { environmentId: home, label: "Home" },
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
  } as unknown as EnvironmentSupervisor["Service"];
  const environment = {
    run: <A, E>(_id: EnvironmentId, effect: Effect.Effect<A, E, EnvironmentSupervisor>) =>
      Effect.provideService(effect, EnvironmentSupervisor, supervisor),
    followStream: <A, E>(_id: EnvironmentId, stream: Stream.Stream<A, E, EnvironmentSupervisor>) =>
      Stream.provideService(stream, EnvironmentSupervisor, supervisor),
  } as unknown as EnvironmentRegistry["Service"];
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry, environment),
      Layer.succeed(Clock.Clock, yield* Clock.Clock),
    ),
  );

  const phaseAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<EnvironmentConnectionPhase>("connected"),
  );
  const threadsAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<ReadonlyArray<OrchestrationV2ThreadShell>>([]),
  );
  const snapshotAtom = Atom.family((id: EnvironmentId) =>
    Atom.make((get) => ({ ...v2ShellSnapshot, threads: get(threadsAtom(id)) })),
  );
  const shells = createEnvironmentThreadShellAtoms({
    catalogValueAtom: Atom.make({
      isReady: true,
      entries: new Map(
        [home, box, away].map((id) => [
          id,
          {
            target: new PrimaryConnectionTarget({
              environmentId: id,
              label: id,
              httpBaseUrl: "https://example.test",
              wsBaseUrl: "wss://example.test",
            }),
            profile: Option.none(),
            enabled: true,
          },
        ]),
      ),
    }),
    snapshotAtom,
    connectionPhaseAtom: phaseAtom,
    shellStateAtom: () => Atom.make({ status: "live" as const, removedAt: new Map() }),
    threadFamilyAtom: () => Atom.make(AsyncResult.initial()),
    // Every thread with a tag is hidden in the sidebar.
    hiddenThreadTagsAtom: () => Atom.make(["later"]),
    threadGroupsEnabledAtom: () => Atom.make(true),
  });
  const workflowsOn = Atom.make<ReadonlyArray<EnvironmentId>>([home]);
  const countsAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<WorkflowCounts>>(AsyncResult.initial()),
  );
  const listAtom = Atom.family((_id: EnvironmentId) =>
    Atom.make<AsyncResult.AsyncResult<WorkflowRunsSnapshot, string>>(AsyncResult.initial()),
  );
  const listInputs: unknown[] = [];
  const threadsLoading = Atom.make(false);
  const atoms = createNeedsYouAtoms(runtime, {
    askingThreadsAtom: shells.askingThreadsAtom,
    threadsLoadingAtom: threadsLoading,
    connectionPhaseAtom: phaseAtom,
    serverConfigsAtom: Atom.make((get) => {
      const on = get(workflowsOn);
      return new Map(
        [home, box, away].map((id) => [id, { settings: { workflowsEnabled: on.includes(id) } }]),
      );
    }),
    workflowCounts: ({ environmentId }) => countsAtom(environmentId),
    workflowsLive: ({ environmentId, input }) => {
      listInputs.push(input);
      return listAtom(environmentId);
    },
  });
  const registry = yield* Effect.acquireRelease(
    Effect.sync(() => AtomRegistry.make()),
    (registry) => Effect.sync(() => registry.dispose()),
  );
  return {
    atoms,
    registry,
    connectionAtom: environmentConnectionAtom(runtime, home),
    requests,
    projection,
    listInputs,
    entries: () => registry.get(atoms.entriesAtom),
    setThreadsLoading: (loading: boolean) => registry.set(threadsLoading, loading),
    setPhase: (id: EnvironmentId, phase: EnvironmentConnectionPhase) =>
      registry.set(phaseAtom(id), phase),
    setThreads: (id: EnvironmentId, threads: ReadonlyArray<OrchestrationV2ThreadShell>) =>
      registry.set(threadsAtom(id), threads),
    failWorkflowList: (id: EnvironmentId, waiting = false) =>
      registry.set(listAtom(id), AsyncResult.fail("not allowed", { waiting })),
    setWorkflows: (id: EnvironmentId, needsYou: number, list?: Partial<WorkflowRunsSnapshot>) => {
      registry.set(countsAtom(id), AsyncResult.success({ needsYou, active: 0, total: needsYou }));
      if (list !== undefined) {
        registry.set(
          listAtom(id),
          AsyncResult.success({ workflows: [], runs: [], questions: [], ...list }),
        );
      }
    },
  };
});

const named = (entries: ReadonlyArray<NeedsYouEntry>) =>
  entries.map((entry) => {
    switch (entry.kind) {
      case "approval":
      case "question":
      case "card":
        return `${entry.section} ${entry.kind} ${entry.requestId}`;
      case "action":
        return `${entry.section} action ${entry.taskId}`;
      case "guest":
        return `${entry.section} guest ${entry.threadId} ${entry.count}`;
      case "workflow-question":
      case "workflow-paused":
        return `${entry.section} ${entry.kind} ${entry.runId}`;
    }
  });

const signIn = {
  taskId: "sign-in",
  kind: "command" as const,
  awaited: true as const,
  needsUserAction: true as const,
  needsUserActionAt: iso(6),
};

describe("what waits on the user", () => {
  it.effect("lists each thing once, in order, wherever it waits, and counts it", () =>
    Effect.gen(function* () {
      const queue = yield* setup();
      queue.registry.mount(queue.atoms.entriesAtom);
      queue.registry.mount(queue.atoms.countAtom);
      queue.setThreads(home, [
        thread("two-approvals", {
          pendingRuntimeRequest: ask("newer", "command", 9),
          morePendingRequests: [ask("older", "file-change", 1), ask("refresh", "auth_refresh", 1)],
        }),
        thread("question-and-secret", {
          pendingRuntimeRequest: ask("secret", "user_input", 5, true),
          morePendingRequests: [ask("question", "user_input", 4)],
        }),
        thread("signing-in", { pendingBackgroundTasks: [signIn] }),
        thread("live-parent", working),
        thread("left-to-parent", {
          ...working,
          ...childOf("live-parent"),
          pendingRuntimeRequest: ask("withheld", "user_input", 1),
          morePendingRequests: [ask("child-approval", "command", 2)],
        }),
        thread("stopped-parent", { status: "completed", latestRunRequestedAt: at(3) }),
        thread("asks-user", {
          ...working,
          ...childOf("stopped-parent"),
          pendingRuntimeRequest: ask("child-question", "user_input", 3),
        }),
        thread("side-chat", {
          ...working,
          ...childOf("live-parent", true),
          pendingRuntimeRequest: ask("side-question", "user_input", 7),
        }),
        thread("shared", { pendingGuestMessageCount: 3, guestMessagesSince: iso(0) }),
        thread("tagged", {
          tags: ["later"],
          pendingRuntimeRequest: ask("tagged-approval", "command", 3),
        }),
        thread("archived", {
          archivedAt: at(1),
          pendingRuntimeRequest: ask("archived-question", "user_input", 1),
        }),
        thread("snoozed", {
          snoozedAt: at(2),
          snoozedUntil: DateTime.makeUnsafe("2999-01-01T00:00:00.000Z"),
          pendingRuntimeRequest: ask("snoozed-question", "user_input", 1),
        }),
        thread("moved", {
          handoff: {
            state: "departed",
            handoffId: "handoff",
            environmentId: box,
            label: "Box",
            threadId: ThreadId.make("continues"),
          },
          pendingRuntimeRequest: ask("left-behind", "command", 1),
        }),
      ]);
      queue.setThreads(box, [
        thread("continues"),
        thread("linked-child", {
          ...working,
          delegatedFrom: {
            environmentId: home,
            threadId: ThreadId.make("live-parent"),
            title: "live-parent",
          },
          pendingRuntimeRequest: ask("linked-approval", "permission", 4),
        }),
      ]);
      queue.setThreads(away, [
        thread("unreachable", { pendingRuntimeRequest: ask("offline-approval", "command", 0) }),
      ]);
      queue.setPhase(away, "offline");
      queue.setWorkflows(home, 2, {
        runs: [run("paused", "paused", 8), run("asks", "waiting", 1)],
        questions: [question("asks", 2)],
      });

      expect(named(queue.entries())).toEqual([
        "approvals approval older",
        "approvals approval child-approval",
        "approvals approval tagged-approval",
        "approvals approval linked-approval",
        "approvals approval newer",
        "questions question child-question",
        "questions question question",
        "questions card secret",
        "questions action sign-in",
        "questions question side-question",
        "workflows workflow-question asks",
        "workflows workflow-paused paused",
        "guests guest shared 3",
        "unreachable approval offline-approval",
      ]);
      expect(new Set(queue.entries().map((entry) => entry.id)).size).toBe(14);
      // Thirteen can be answered, one of them three messages long.
      expect(queue.registry.get(queue.atoms.countAtom)).toBe(15);
      const parents = queue
        .entries()
        .flatMap((entry) => ("parent" in entry && entry.parent ? [entry.parent] : []));
      expect(parents.map(({ title, sideChat }) => [title, sideChat])).toEqual([
        ["live-parent", false],
        ["live-parent", false],
        ["stopped-parent", false],
        ["live-parent", true],
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("hands out the same entries while threads and runs stream", () =>
    Effect.gen(function* () {
      const queue = yield* setup();
      const asking = thread("asking", {
        ...working,
        pendingRuntimeRequest: ask("question", "user_input", 1),
      });
      const paused = run("paused", "paused", 2);
      queue.registry.mount(queue.atoms.entriesAtom);
      queue.setThreads(home, [asking, thread("other", working)]);
      queue.setWorkflows(home, 1, { runs: [paused, run("runs", "running", 1)] });
      const before = queue.entries();
      expect(before).toHaveLength(2);

      queue.setThreads(home, [asking, thread("other", { ...working, itemCount: 5 })]);
      expect(queue.entries()).toBe(before);
      queue.setThreads(home, [{ ...asking, itemCount: 5, updatedAt: at(5) }, thread("other")]);
      expect(queue.entries()).toBe(before);
      queue.setWorkflows(home, 1, { runs: [{ ...paused }, run("runs", "running", 3)] });
      expect(queue.entries()).toBe(before);

      queue.setThreads(home, [
        asking,
        thread("other", { pendingRuntimeRequest: ask("new", "command", 9) }),
      ]);
      expect(queue.entries()).toHaveLength(3);
      expect(queue.entries().slice(1)).toEqual(before);
      expect(queue.entries()[1]).toBe(before[0]);
    }).pipe(Effect.scoped),
  );

  it.effect("reads workflow lists only while the queue is open and something waits there", () =>
    Effect.gen(function* () {
      const queue = yield* setup();
      queue.registry.mount(queue.atoms.countAtom);
      queue.setWorkflows(home, 2);
      // Its workflows are off, or it is older than them.
      queue.setWorkflows(box, 4);
      expect(queue.registry.get(queue.atoms.countAtom)).toBe(2);
      expect(queue.listInputs).toEqual([]);

      queue.registry.mount(queue.atoms.entriesAtom);
      queue.registry.mount(queue.atoms.loadingAtom);
      expect(queue.listInputs).toEqual([{ waiting: true }]);
      expect(queue.registry.get(queue.atoms.loadingAtom)).toBe(true);

      // Counted and not listed: the queue says so rather than look empty.
      queue.registry.mount(queue.atoms.failedWorkflowsAtom);
      queue.failWorkflowList(home);
      expect(queue.registry.get(queue.atoms.failedWorkflowsAtom)).toEqual([home]);
      expect(queue.registry.get(queue.atoms.loadingAtom)).toBe(false);
      queue.atoms.retryWorkflows(queue.registry);
      expect(queue.registry.get(queue.atoms.loadingAtom)).toBe(true);
      // Asked again, it still holds the failure until the list comes.
      queue.failWorkflowList(home, true);
      expect(queue.registry.get(queue.atoms.failedWorkflowsAtom)).toEqual([]);
      expect(queue.registry.get(queue.atoms.loadingAtom)).toBe(true);

      // A server older than `waiting` sends its whole list, cut short.
      queue.setWorkflows(home, 5, {
        runs: [run("done", "completed", 1), run("asks", "waiting", 1)],
        questions: [question("asks", 2)],
        unlisted: { runs: 4, questions: 4 },
      });
      expect(named(queue.entries())).toEqual(["workflows workflow-question asks"]);
      expect(queue.registry.get(queue.atoms.unlistedAtom)).toBe(4);
      expect(queue.registry.get(queue.atoms.loadingAtom)).toBe(false);
      queue.setPhase(home, "offline");
      expect(queue.registry.get(queue.atoms.unlistedAtom)).toBe(0);
    }).pipe(Effect.scoped),
  );

  it.effect("reads what an entry asks once the focus rests on it, and keeps it", () =>
    Effect.gen(function* () {
      const queue = yield* setup();
      const guests = (count: number) =>
        thread("shared", { pendingGuestMessageCount: count, guestMessagesSince: iso(1) });
      queue.registry.mount(queue.atoms.entriesAtom);
      queue.setThreads(home, [
        thread("one", { pendingRuntimeRequest: ask("one", "command", 1) }),
        thread("two", { pendingRuntimeRequest: ask("two", "command", 2) }),
        guests(2),
      ]);
      const [one, two, shared] = queue.entries();
      const pending = (id: string) =>
        ({
          id: RuntimeRequestId.make(id),
          kind: "command",
          status: "pending",
          createdAt: at(1),
          responseCapability: { type: "live" },
        }) as unknown as OrchestrationV2ThreadProjection["runtimeRequests"][number];
      yield* SubscriptionRef.set(queue.projection, {
        ...v2Projection,
        runtimeRequests: [pending("one"), pending("two")],
      });

      // From here on a read starts its rest as it is mounted.
      queue.registry.mount(queue.connectionAtom);
      yield* AtomRegistry.toStream(queue.registry, queue.connectionAtom).pipe(
        Stream.filter((result) => result._tag === "Success"),
        Stream.runHead,
      );
      const passed = queue.registry.mount(queue.atoms.bodyAtom(one!));
      yield* TestClock.adjust("100 millis");
      passed();
      const bodyOf = (entry: NeedsYouEntry) =>
        AtomRegistry.toStream(queue.registry, queue.atoms.bodyAtom(entry)).pipe(
          Stream.flatMap((result) =>
            Stream.fromIterable(Option.toArray(AsyncResult.value(result))),
          ),
        );
      queue.registry.mount(queue.atoms.bodyAtom(two!));
      yield* TestClock.adjust("150 millis");
      expect(yield* Queue.take(queue.requests)).toEqual({
        threadId: "two",
        fields: ["runtimeRequests", "turnItems"],
        pendingRequestsOnly: true,
      });
      const body = Option.getOrThrow(yield* Stream.runHead(bodyOf(two!)));
      const readAt = yield* Clock.currentTimeMillis;
      expect(body).toMatchObject({ kind: "approval", approval: { requestId: "two" }, readAt });
      // Read again, as after a reconnect, it says the same and has been on screen all along.
      yield* TestClock.adjust("1 second");
      queue.registry.refresh(queue.atoms.bodyAtom(two!));
      yield* Queue.take(queue.requests);
      const readAgain = yield* AtomRegistry.toStream(
        queue.registry,
        queue.atoms.bodyAtom(two!),
      ).pipe(
        Stream.filter((result) => result._tag === "Success" && !result.waiting),
        Stream.runHead,
      );
      expect(Option.getOrNull(AsyncResult.value(Option.getOrThrow(readAgain)))).toBe(body);

      const share = (texts: ReadonlyArray<string>) =>
        SubscriptionRef.set(queue.projection, {
          ...v2Projection,
          thread: {
            ...v2Projection.thread,
            guestShare: {
              messages: texts.map((text) => ({ id: text, text, status: "pending" })),
            } as unknown as NonNullable<OrchestrationV2ThreadProjection["thread"]["guestShare"]>,
          },
        });
      const texts = (next: NeedsYouBody | null) =>
        next?.kind === "guest" ? next.share.messages.map((message) => message.text) : null;
      yield* share(["first", "second"]);
      queue.registry.mount(queue.atoms.bodyAtom(shared!));
      yield* TestClock.adjust("150 millis");
      expect(yield* Queue.take(queue.requests)).toEqual({ threadId: "shared", fields: [] });
      expect(texts(Option.getOrThrow(yield* Stream.runHead(bodyOf(shared!))))).toEqual([
        "first",
        "second",
      ]);
      const reads = Effect.andThen(TestClock.adjust("1 second"), Queue.size(queue.requests));
      queue.setThreads(home, [{ ...guests(2), title: "Renamed" }]);
      expect(yield* reads).toBe(0);
      // One message handled: the rest is read again, without a pause.
      yield* share(["second"]);
      queue.setThreads(home, [guests(1)]);
      yield* Queue.take(queue.requests);
      yield* bodyOf(shared!).pipe(
        Stream.filter((next) => texts(next)?.length === 1),
        Stream.runHead,
      );
      // The last one handled: what it said stays readable.
      yield* share([]);
      queue.setThreads(home, []);
      expect(yield* reads).toBe(0);
      expect(texts(Option.getOrThrow(yield* Stream.runHead(bodyOf(shared!))))).toEqual(["second"]);
    }).pipe(Effect.scoped),
  );
});

describe("a queue that is open", () => {
  it.effect("follows the list, and waits for the entry a link named", () =>
    Effect.gen(function* () {
      const queue = yield* setup();
      const asks = (id: string, minute: number) =>
        thread(id, { pendingRuntimeRequest: ask(id, "command", minute) });
      const linked = `["request","${home}","linked","linked"]`;
      const opening = (id: string) => {
        const session = createNeedsYouSessionAtom(queue.atoms, { picksFirst: true, linked: id });
        queue.registry.mount(session);
        return {
          session,
          focused: () => queue.registry.get(session).focused?.title ?? null,
        };
      };
      queue.setThreadsLoading(true);
      const found = opening(linked);
      const over = opening("over");
      queue.setThreads(home, [asks("first", 1)]);
      expect([found.focused(), over.focused()]).toEqual([null, null]);
      queue.setThreads(home, [asks("first", 1), asks("linked", 2)]);
      expect([found.focused(), over.focused()]).toEqual(["linked", null]);
      // Every list is read, so what that link named no longer waits: the user gets the list.
      queue.setThreadsLoading(false);
      expect([found.focused(), over.focused()]).toEqual(["linked", null]);

      queue.registry.set(over.session, move(0));
      expect(over.focused()).toBe("first");
      queue.setThreads(home, [asks("linked", 2)]);
      expect(needsYouFocusStatus(queue.registry.get(over.session))).toBe("gone");
      queue.registry.set(over.session, { type: "next", now: 0 });
      expect(over.focused()).toBe("linked");
    }).pipe(Effect.scoped),
  );
});

const row = (id: string, minute: number) => ({
  id,
  section: "approvals" as const,
  environmentId: home,
  threadId: ThreadId.make(id),
  projectId: v2ThreadShell.projectId,
  title: id,
  parent: null,
  since: iso(minute),
});
const entry = (id: string, minute: number): NeedsYouEntry => ({
  ...row(id, minute),
  kind: "approval",
  requestId: RuntimeRequestId.make(id),
});
const guest = (count: number, since: string | null = iso(9)): NeedsYouEntry => ({
  ...row("guest", 9),
  kind: "guest",
  section: "guests",
  since,
  count,
});
const paused = (minute: number): NeedsYouEntry => ({
  id: "paused",
  environmentId: home,
  section: "workflows",
  title: "Release",
  since: iso(minute),
  kind: "workflow-paused",
  runId: "paused",
  run: run("paused", "paused", minute),
});
const unreachable = (reached: NeedsYouEntry): NeedsYouEntry => ({
  ...reached,
  section: "unreachable",
});
const approvalBody = (
  id = "a",
  responseCapability: "live" | "not_resumable" = "live",
  readAt = 0,
): NeedsYouBody => ({
  kind: "approval",
  readAt,
  approval: {
    requestId: RuntimeRequestId.make(id),
    requestKind: "command",
    createdAt: iso(1),
    responseCapability,
  },
});

const [a, b, c] = [entry("a", 1), entry("b", 2), entry("c", 3)];
const apply = (session: NeedsYouSession, ...events: ReadonlyArray<NeedsYouEvent>) =>
  events.reduce(needsYouSession, session);
const list = (now: number, ...entries: ReadonlyArray<NeedsYouEntry>): NeedsYouEvent => ({
  type: "listed",
  entries,
  loading: false,
  now,
});
const focus = (id: string | null, now = 0): NeedsYouEvent => ({ type: "focus", id, now });
const move = (now: number): NeedsYouEvent => ({ type: "move", step: 1, now });
const sending = (id: string): NeedsYouEvent => ({ type: "sending", id });
const failed = (id: string, now: number): NeedsYouEvent => ({
  type: "failed",
  id,
  error: "No route",
  now,
});
const answered = (id: string, now: number): NeedsYouEvent => ({ type: "answered", id, now });
const open = (...entries: ReadonlyArray<NeedsYouEntry>) =>
  apply(openNeedsYouSession({ picksFirst: true }), list(0, ...entries));
const ids = (session: NeedsYouSession) => needsYouRows(session).map((row) => row.id);

describe("the queue's focus and answers", () => {
  it("moves on from an answered entry and keeps it out until the server drops it", () => {
    const start = open(a, b, c);
    expect(start.focused).toBe(a);
    // A new entry above the focus does not take it.
    expect(apply(start, list(1, entry("new", 0), a, b, c)).focused).toBe(a);

    const next = apply(start, sending("a"), answered("a", 1_000));
    expect(next.focused).toBe(b);
    expect(ids(next)).toEqual(["b", "c"]);
    const relisted = apply(next, list(1_100, a, b, { ...c, title: "Renamed" }));
    expect(ids(relisted)).toEqual(["b", "c"]);
    expect(apply(relisted, focus("a")).focused?.id).not.toBe("a");
    expect(apply(relisted, list(1_200, b, c)).answered.size).toBe(0);

    // The last one goes back to the one before it, and the only one to nothing.
    const last = apply(start, focus("c"), sending("c"), answered("c", 1));
    expect(last.focused).toBe(b);
    const cleared = apply(open(a, unreachable(entry("off", 1))), sending("a"));
    expect(apply(cleared, answered("a", 1)).focused).toBeNull();

    // The server dropped it before the reply came: it is still the user's own answer.
    const raced = apply(start, sending("a"), list(1, b, c));
    expect(needsYouFocusStatus(raced)).toBe("sending");
    expect(apply(raced, answered("a", 2)).focused).toBe(b);

    // Focus the user moved meanwhile stays where they put it.
    const moved = apply(start, sending("a"), focus("c"), answered("a", 1));
    expect(moved.focused).toBe(c);
  });

  it("opens a new entry by itself only where it may, and not after the user went back", () => {
    const phone = apply(openNeedsYouSession({ picksFirst: false }), list(0, a));
    expect(phone.focused).toBeNull();
    const cleared = apply(phone, focus("a"), sending("a"), answered("a", 1), list(2));
    expect(apply(cleared, list(3, b)).focused).toBeNull();

    const back = apply(open(a), focus(null));
    expect(apply(back, list(1, a, b)).focused).toBeNull();
    const moved = apply(back, move(0), sending("a"), answered("a", 1), list(2));
    expect(apply(moved, list(3, b)).focused).toBe(b);

    // The window grew, so the request now has room beside the list.
    const grown = apply(phone, { type: "picksFirst", picksFirst: true, now: 1_000 });
    expect(grown.focused).toBe(a);
    expect(needsYouTakesAnswer(grown, approvalBody(), 1_499)).toBe(false);
  });

  it("takes no answer in the first moment an entry is on screen, however it came there", () => {
    const start = open(a, b);
    for (const events of [
      [move(5_000)],
      [focus("b", 5_000)],
      // Looked at before, and left for the list or for another entry.
      [focus("b", 1_000), focus(null, 2_000), focus("b", 5_000)],
      [move(1_000), focus("a", 2_000), move(5_000)],
    ]) {
      const shown = apply(start, ...events);
      expect(shown.focused).toBe(b);
      expect(needsYouTakesAnswer(shown, approvalBody("b"), 5_499)).toBe(false);
      expect(needsYouTakesAnswer(shown, approvalBody("b"), 5_500)).toBe(true);
    }
    const nextQuestion = apply(start, { type: "rest", now: 5_000 });
    expect(needsYouTakesAnswer(nextQuestion, approvalBody(), 5_499)).toBe(false);
    expect(needsYouTakesAnswer(nextQuestion, approvalBody(), 5_500)).toBe(true);
    // A tap on the entry already shown puts nothing new on screen.
    expect(needsYouTakesAnswer(apply(start, focus("a", 5_000)), approvalBody(), 5_001)).toBe(true);
  });

  it("keeps a failed answer on its entry until the next try", () => {
    const start = apply(open(a, b), sending("a"));
    const stayed = apply(start, failed("a", 1));
    expect(stayed.focused).toBe(a);
    expect(stayed.errors.get("a")).toBe("No route");
    expect(needsYouTakesAnswer(stayed, approvalBody(), 1_000)).toBe(true);
    expect(apply(stayed, move(2)).errors.get("a")).toBe("No route");
    expect(apply(stayed, sending("a")).errors.size).toBe(0);

    // Both answers were on their way, so the one that landed left nothing to go to.
    const landed = apply(start, focus("b"), sending("b"), answered("b", 1_000));
    expect(landed.focused).toBeNull();
    const returned = apply(landed, failed("a", 2_000));
    expect(returned.focused).toBe(a);
    expect(needsYouTakesAnswer(returned, approvalBody(), 2_499)).toBe(false);
    expect(needsYouTakesAnswer(returned, approvalBody(), 2_500)).toBe(true);

    // It left the list on the way, so "Next" takes the place of the answer that was pressed.
    const left = apply(start, list(1_000, b), failed("a", 5_000));
    expect([needsYouFocusStatus(left), left.errors.get("a")]).toEqual(["gone", "No route"]);
    const enter = { key: "Enter", modifier: "none", repeat: false, target: "queue" } as const;
    expect(needsYouKeyAction(left, enter, approvalBody(), 5_499)).toBeNull();
    expect(needsYouKeyAction(left, enter, approvalBody(), 5_500)).toEqual({ type: "next" });
  });

  it("keeps showing an entry answered elsewhere, with what was typed", () => {
    const typed = apply(open(a, b), { type: "typed", id: "a", text: "Use the other branch" });
    const gone = apply(typed, list(1_000, b));
    expect(needsYouFocusStatus(gone)).toBe("gone");
    expect(ids(gone)).toEqual(["a", "b"]);
    expect(gone.typed.get("a")).toBe("Use the other branch");
    expect(needsYouTakesAnswer(gone, approvalBody(), 2_000)).toBe(false);
    const allow = { key: "a", modifier: "none", repeat: false, target: "queue" } as const;
    expect(needsYouKeyAction(gone, allow, approvalBody(), 2_000)).toEqual({ type: "next" });
    // Sent as it went, or pressed for the entry before it: the text stays until the user leaves.
    const send = { ...allow, key: "Enter", modifier: "mod", target: "text" } as const;
    expect(needsYouKeyAction(gone, send, approvalBody(), 2_000)).toBeNull();
    // Meant as an answer, it lands just after the entry went.
    expect(needsYouKeyAction(gone, allow, approvalBody(), 1_499)).toBeNull();
    expect(needsYouKeyAction(apply(gone, list(1_400, b, c)), allow, null, 1_500)).toEqual({
      type: "next",
    });

    const next = apply(gone, { type: "next", now: 2_000 });
    expect(next.focused).toBe(b);
    expect(ids(next)).toEqual(["b"]);
    expect(needsYouTakesAnswer(next, approvalBody(), 2_499)).toBe(false);

    // A card's text is a secret or a pairing code.
    const card = { ...row("a", 1), kind: "card" as const, requestId: RuntimeRequestId.make("a") };
    expect(apply(open(card), { type: "typed", id: "a", text: "hunter2" }).typed.size).toBe(0);
  });

  it("holds answers when what has the focus asks again", () => {
    // A question comes back when a coordinator that could answer it stops. It is the same one.
    const typed = apply(open(a, b), { type: "typed", id: "a", text: "Use the other branch" });
    const returned = apply(typed, list(1_000, b), list(2_000, a, b));
    expect(needsYouTakesAnswer(returned, approvalBody(), 2_499)).toBe(false);
    expect(needsYouTakesAnswer(returned, approvalBody(), 2_500)).toBe(true);
    expect(returned.typed.get("a")).toBe("Use the other branch");

    // A run that pauses again is another pause to read, whether or not the list lost it between.
    const first = apply(
      open(paused(1), b),
      { type: "typed", id: "paused", text: "Because" },
      sending("paused"),
      failed("paused", 900),
    );
    for (const events of [
      [list(1_000, b), list(2_000, paused(5), b)],
      [list(2_000, paused(5), b)],
    ]) {
      const again = apply(first, ...events);
      expect(needsYouTakesAnswer(again, null, 2_499)).toBe(false);
      expect(needsYouTakesAnswer(again, null, 2_500)).toBe(true);
      expect([again.typed.size, again.errors.size]).toEqual([0, 0]);
    }
    // It paused again before the reply to the first answer: that answer does not hide it.
    const raced = apply(first, sending("paused"), list(2_000, paused(5), b));
    expect(ids(apply(raced, answered("paused", 2_100)))).toEqual(["paused", "b"]);
    // Nor does its failure say anything about the new pause, which nobody could answer until now.
    const late = apply(raced, failed("paused", 9_000));
    expect(late.errors.size).toBe(0);
    expect(needsYouTakesAnswer(late, null, 9_499)).toBe(false);
    expect(needsYouTakesAnswer(late, null, 9_500)).toBe(true);
  });

  it("stays on a guest's messages until the last one is handled", () => {
    const first = apply(open(guest(2), b), focus("guest"), sending("guest"));
    // The list and the reply come in either order.
    for (const events of [
      [answered("guest", 1), list(1, b, guest(1))],
      [list(1, b, guest(1)), answered("guest", 1)],
    ]) {
      const handled = apply(first, ...events);
      expect(handled.focused).toMatchObject({ kind: "guest", count: 1 });
      expect(needsYouFocusStatus(handled)).toBe("open");
      // Another device handled the last one.
      expect(needsYouFocusStatus(apply(handled, list(2, b)))).toBe("gone");
      for (const last of [
        [answered("guest", 2), list(2, b)],
        [list(2, b), answered("guest", 2)],
      ]) {
        expect(apply(handled, sending("guest"), ...last).focused).toBe(b);
      }
    }

    // The thread was renamed while the last answer was on its way.
    const renamed = { ...guest(1), title: "Renamed" };
    const last = apply(open(guest(1), b), sending("guest"), list(1, renamed, b));
    expect(apply(last, answered("guest", 2), list(3, b)).focused).toBe(b);

    // An older server dates nothing, and a new message hides that one was handled.
    const undated = apply(open(guest(2, null), b), sending("guest"), answered("guest", 1_000));
    const holding = (...minutes: ReadonlyArray<number>): NeedsYouBody => ({
      kind: "guest",
      readAt: 0,
      threadId: ThreadId.make("guest"),
      share: {
        messages: minutes.map((minute) => ({ status: "pending", submittedAt: iso(minute) })),
      } as unknown as Extract<NeedsYouBody, { kind: "guest" }>["share"],
    });
    const body = holding(9, 10);
    expect(needsYouTakesAnswer(undated, body, 1_499)).toBe(false);
    expect(needsYouTakesAnswer(undated, body, 1_500)).toBe(true);
    const other = { ...body, threadId: ThreadId.make("other") };
    expect(needsYouTakesAnswer(undated, other, 1_500)).toBe(false);

    // A server that dates them says when one is handled. Until then it is still on screen.
    const slow = apply(open(guest(2), b), focus("guest"), sending("guest"), answered("guest", 1));
    expect(needsYouTakesAnswer(slow, body, 9_000)).toBe(false);
    const caughtUp = apply(slow, list(9_000, b, guest(1, iso(10))));
    expect(needsYouTakesAnswer(caughtUp, holding(10), 9_499)).toBe(false);
    expect(needsYouTakesAnswer(caughtUp, holding(10), 9_500)).toBe(true);

    // One handled elsewhere: until the rest is read again, the screen holds what came before.
    const fewer = apply(open(guest(2), b), focus("guest"), list(1_000, b, guest(1, iso(10))));
    expect(needsYouTakesAnswer(fewer, body, 9_000)).toBe(false);
    expect(needsYouTakesAnswer(fewer, holding(9), 9_000)).toBe(false);
    expect(needsYouTakesAnswer(fewer, holding(10), 9_000)).toBe(true);

    // Nor can it say that another device handled one, or that this is a message sent since.
    const undone = apply(open(guest(2, null), b), sending("guest"), failed("guest", 900));
    for (const events of [
      [list(2_000, b, guest(1, null))],
      [list(1_000, b), list(2_000, b, guest(2, null))],
    ]) {
      const again = apply(undone, ...events);
      expect([again.focused?.id, again.errors.size, again.answersFrom]).toEqual([
        "guest",
        0,
        2_500,
      ]);
    }

    // Focus does not go where an answer landed and the list is about to say so.
    const settling = apply(
      open(guest(1), b),
      sending("guest"),
      focus("b"),
      answered("guest", 1),
      sending("b"),
      answered("b", 2),
    );
    expect(settling.focused).toBeNull();
    expect(apply(settling, list(3, guest(1, iso(10)))).focused?.id).toBe("guest");
  });

  it("takes an answer only for what has been read, and never from a held or repeated key", () => {
    const press = { key: "a", modifier: "none", repeat: false, target: "queue" } as const;
    const start = open(a, b);
    const later = 10_000;
    expect(needsYouKeyAction(start, press, approvalBody(), later)).toEqual({ type: "allow" });
    expect(needsYouKeyAction(start, press, undefined, later)).toBeNull();
    expect(needsYouKeyAction(start, press, approvalBody("a", "not_resumable"), later)).toBeNull();
    // The screen still holds what the entry before it asked.
    expect(needsYouKeyAction(start, press, approvalBody("b"), later)).toBeNull();
    for (const changes of [
      { repeat: true },
      { target: "text" },
      { modifier: "mod" },
      { modifier: "other" },
    ] as const) {
      expect(needsYouKeyAction(start, { ...press, ...changes }, approvalBody(), later)).toBeNull();
    }
    const send = { ...press, key: "Enter", modifier: "mod", target: "text" } as const;
    expect(needsYouKeyAction(start, send, approvalBody(), later)).toEqual({ type: "send" });
    const enter = { ...press, key: "Enter" } as const;
    expect(needsYouKeyAction(start, enter, approvalBody(), later)).toEqual({ type: "open" });
    expect(
      needsYouKeyAction(start, { ...enter, target: "control" }, approvalBody(), later),
    ).toBeNull();

    // A second press right after an answer would land on the next request, unread.
    const next = apply(start, sending("a"), answered("a", later));
    expect(needsYouKeyAction(next, press, approvalBody("b"), later + 499)).toBeNull();
    expect(needsYouKeyAction(next, press, approvalBody("b"), later + 500)).toEqual({
      type: "allow",
    });
    // It took longer to load than the focus had to rest, so nobody has read it yet either.
    const slow = approvalBody("b", "live", later + 800);
    expect(needsYouKeyAction(next, press, slow, later + 1_299)).toBeNull();
    expect(needsYouKeyAction(next, press, slow, later + 1_300)).toEqual({ type: "allow" });

    const offline = apply(start, list(1, unreachable(a), b));
    expect(offline.focused?.id).toBe("a");
    expect(needsYouFocusStatus(offline)).toBe("unreachable");
    expect(needsYouKeyAction(offline, press, approvalBody(), later)).toBeNull();
    // An answer that came too late is not on its way.
    for (const late of [offline, apply(start, list(1, b))]) {
      expect(apply(late, sending("a")).sending.size).toBe(0);
    }
  });
});
