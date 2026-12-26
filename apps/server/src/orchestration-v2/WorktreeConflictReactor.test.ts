import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CheckpointRef, CheckpointScopeId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type { WorktreeConflictsEvent } from "@t3tools/contracts/worktreeConflicts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { checkpointCapturedEvent, makeCheckpoint } from "../../testkit/CheckpointFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as WorktreeConflictReactor from "./WorktreeConflictReactor.ts";

const conflicts = (...paths: ReadonlyArray<string>) => ({ _tag: "Conflicts", paths }) as const;
/** Changes that Git could not limit to the branch's own meet every other worktree's. */
const anyChange = (commit: CheckpointRef): VcsDriver.VcsBranchChanges => ({
  _tag: "BranchChanges",
  commit,
  own: null,
});

const makeRadar = Effect.fnUntraced(function* (
  options: Partial<Pick<VcsDriver.VcsCheckpointOps, "readBranchChanges">> = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-conflicts-" }),
  );
  const now = yield* DateTime.now;
  const live = new Map<string, ProjectionStore.LiveCheckout>();
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const passes = yield* Queue.unbounded<void>();
  const checks = yield* Queue.unbounded<{
    readonly commits: ReadonlyArray<string>;
    readonly answer: Deferred.Deferred<VcsDriver.VcsConflictCheck>;
    readonly cancelled: Deferred.Deferred<void>;
  }>();

  const answers: Pick<VcsDriver.VcsCheckpointOps, "readBranchChanges" | "checkBranchConflicts"> = {
    readBranchChanges: ({ checkpointRef }) => Effect.succeed(anyChange(checkpointRef)),
    checkBranchConflicts: Effect.fnUntraced(function* ({ a, b }) {
      const answer = yield* Deferred.make<VcsDriver.VcsConflictCheck>();
      const cancelled = yield* Deferred.make<void>();
      yield* Queue.offer(checks, { commits: [a.commit, b.commit], answer, cancelled });
      return yield* Deferred.await(answer).pipe(
        Effect.onInterrupt(() => Deferred.succeed(cancelled, undefined)),
      );
    }),
    ...options,
  };
  const layerReal = Layer.mergeAll(
    ProviderReplayHarness.layerWithRegistry(
      { name: "worktree-conflict-reactor" },
      ProviderAdapterRegistry.layerFromAdapters([]),
    ).pipe(Layer.provide(SqlitePersistence.layerMemory)),
    VcsDriverRegistry.layer.pipe(Layer.provide(VcsProcess.layer)),
  );
  const layerControlled = Layer.mergeAll(
    Layer.effect(
      Orchestrator.OrchestratorV2,
      Effect.map(Orchestrator.OrchestratorV2, (real) => ({
        ...real,
        streamReactorEvents: () => Stream.fromQueue(domainEvents),
      })),
    ),
    Layer.effect(
      ProjectionStore.ProjectionStoreV2,
      Effect.map(ProjectionStore.ProjectionStoreV2, (real) => ({
        ...real,
        getLiveCheckouts: () =>
          Queue.offer(passes, undefined).pipe(
            Effect.as({ checkouts: [...live.values()], forkOrigins: [] }),
          ),
      })),
    ),
    Layer.effect(
      VcsDriverRegistry.VcsDriverRegistry,
      Effect.map(VcsDriverRegistry.VcsDriverRegistry, (real) => ({
        ...real,
        detect: Effect.fnUntraced(function* ({ cwd }) {
          const driver = yield* real.get("git");
          return {
            kind: "git",
            repository: {
              kind: "git",
              rootPath: cwd,
              metadataPath: root,
              freshness: { source: "live-local", observedAt: now, expiresAt: Option.none() },
            },
            driver: { ...driver, checkpoints: { ...driver.checkpoints, ...answers } },
          } as const;
        }),
      })),
    ),
  ).pipe(Layer.provide(layerReal));
  const layer = WorktreeConflictReactor.layer.pipe(Layer.provide(layerControlled));
  const reactor = yield* Layer.build(layer).pipe(
    Effect.flatMap((context) =>
      WorktreeConflictReactor.WorktreeConflictReactor.pipe(Effect.provide(context)),
    ),
  );

  let captures = 0;
  /** What a finished turn leaves behind; null when it could not take a snapshot. */
  const capture = Effect.fnUntraced(function* (name: string, ref: string | null) {
    const cwd = path.join(root, name);
    yield* fileSystem.makeDirectory(path.join(cwd, ".git"), { recursive: true });
    captures += 1;
    live.set(name, {
      cwd,
      folders: [cwd],
      threadIds: [ThreadId.make(`thread:${name}`)],
      threadCount: 1,
      capturedAt: ref === null ? null : `2026-01-01T00:${String(captures).padStart(2, "0")}:00Z`,
      ref: ref === null ? null : CheckpointRef.make(ref),
    });
    return cwd;
  });
  const captured = checkpointCapturedEvent(
    "event:captured",
    makeCheckpoint(ThreadId.make("thread"), CheckpointScopeId.make("scope"), 1, now),
  );
  /** Runs the pass that follows an event. */
  const pass = Queue.offer(domainEvents, captured).pipe(
    Effect.andThen(TestClock.adjust("1 second")),
    Effect.andThen(Queue.take(passes)),
  );
  const start = reactor
    .start()
    .pipe(Effect.andThen(TestClock.adjust("1 second")), Effect.andThen(Queue.take(passes)));
  const removeWorktree = (name: string) => Effect.sync(() => live.delete(name));
  return { reactor, checks, capture, removeWorktree, pass, start };
});

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("WorktreeConflictReactor", (it) => {
  it.effect("keeps a conflict until newer files are checked, and clears it with its worktree", () =>
    Effect.gen(function* () {
      const { reactor, checks, capture, removeWorktree, pass, start } = yield* makeRadar();
      const events = yield* Queue.unbounded<WorktreeConflictsEvent>();
      yield* reactor.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const folder = yield* capture("a", "a1");
      yield* capture("b", "b1");
      const shown = reactor
        .read(folder, "worktree")
        .pipe(Effect.map((state) => state.conflicts.map(({ paths }) => paths)));

      yield* start;
      const first = yield* Queue.take(checks);
      yield* Deferred.succeed(first.answer, conflicts("shared.txt"));
      yield* reactor.drain;
      assert.deepEqual(yield* shown, [["shared.txt"]]);

      yield* capture("b", "b2");
      yield* pass;
      const second = yield* Queue.take(checks);
      yield* capture("b", "b3");
      yield* pass;
      yield* Deferred.await(second.cancelled);
      const third = yield* Queue.take(checks);
      assert.deepEqual(third.commits, ["a1", "b3"]);
      assert.deepEqual(yield* shown, [["shared.txt"]]);
      yield* Deferred.succeed(third.answer, conflicts("other.txt"));
      yield* reactor.drain;
      assert.deepEqual(yield* shown, [["other.txt"]]);

      yield* removeWorktree("b");
      yield* pass;
      yield* reactor.drain;
      assert.deepEqual(yield* shown, []);
      const removed = yield* Stream.fromQueue(events).pipe(
        Stream.filter((event) => event.type === "changed" && event.removedConflictIds.length > 0),
        Stream.runHead,
      );
      assert.isTrue(removed._tag === "Some");
      assert.strictEqual(yield* Queue.size(checks), 0);
    }),
  );

  it.effect("says which worktrees it did not compare, and why", () =>
    Effect.gen(function* () {
      const { reactor, checks, capture, start } = yield* makeRadar({
        readBranchChanges: ({ checkpointRef }) =>
          Effect.succeed(
            checkpointRef === "broken"
              ? { _tag: "Unavailable", reason: "objects-missing" }
              : anyChange(checkpointRef),
          ),
      });
      const folder = yield* capture("oldest", "oldest");
      yield* capture("broken", "broken");
      for (let index = 0; index < 15; index += 1) yield* capture(`w${index}`, `w${index}`);
      yield* capture("new", null);
      const read = reactor.read(folder, "repository");

      yield* start;
      yield* Queue.take(checks);
      const reasons = Map.groupBy((yield* read).unchecked, ({ reason }) => reason);
      const peers = (reason: string) =>
        (reasons.get(reason) ?? []).reduce((count, { peerCount }) => count + peerCount, 0);
      assert.strictEqual(peers("pending"), 2 * WorktreeConflictReactor.MAX_MERGED_PAIRS);
      assert.strictEqual(peers("not-captured"), 17);
      assert.strictEqual(peers("failed"), 17);
      // 16 readable worktrees make 120 pairs, each named for both of its worktrees.
      assert.strictEqual(peers("limit"), 2 * 20);
      assert.strictEqual((yield* reactor.read("/elsewhere", "worktree")).status, "pending");
    }),
  );

  it.effect("a Git that is too old is said, not shown as no conflicts", () =>
    Effect.gen(function* () {
      const { reactor, capture, start } = yield* makeRadar({
        readBranchChanges: () => Effect.succeed({ _tag: "Unavailable", reason: "git-too-old" }),
      });
      const folder = yield* capture("a", "a1");
      yield* capture("b", "b1");
      yield* start;
      yield* reactor.drain;
      const { status, unavailableReason } = yield* reactor.read(folder, "worktree");
      assert.deepEqual(
        { status, unavailableReason },
        {
          status: "unavailable",
          unavailableReason: "git-too-old",
        },
      );
    }),
  );
});

describe("sharedForkOrigin", () => {
  const fork = (cwd: string, sourceCwd: string, capturedAt: string | null) =>
    [
      cwd,
      {
        cwd,
        sourceCwd,
        scopeId: CheckpointScopeId.make(cwd),
        snapshot: capturedAt ?? "",
        capturedAt,
      },
    ] as const;
  const origins = new Map([
    fork("first", "parent", "2026-01-01"),
    fork("second", "parent", "2026-01-02"),
    fork("nested", "second", "2026-01-03"),
    fork("rewound", "parent", null),
  ]);

  it.each([
    ["parent", "first", "first"],
    // Both hold what the parent held at the earlier fork, not at the later one.
    ["second", "first", "first"],
    ["nested", "first", "first"],
    ["nested", "parent", "second"],
    ["rewound", "parent", undefined],
    ["unrelated", "first", undefined],
  ])("%s and %s started from the snapshot of %s", (a, b, expected) => {
    const origin = WorktreeConflictReactor.sharedForkOrigin(origins, a, b);
    assert.strictEqual(origin?.cwd, expected);
  });
});
