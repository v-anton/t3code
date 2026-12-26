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
  head: `head-${commit}`,
  own: null,
});
const oneChange = (
  commit: CheckpointRef,
  base: string,
  file: string,
): VcsDriver.VcsBranchChanges => ({
  _tag: "BranchChanges",
  commit,
  head: base,
  own: {
    base,
    paths: new Map([[file, "M"]]),
    folders: new Set(),
    drained: new Set(),
    filled: new Set(),
  },
});

const makeRadar = Effect.fnUntraced(function* (
  options: Partial<
    Pick<
      VcsDriver.VcsCheckpointOps,
      | "readBranchChanges"
      | "readSharedCommit"
      | "readChangesSince"
      | "readRenames"
      | "readCaptureFolders"
    >
  > = {},
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-worktree-conflicts-" }),
  );
  const now = yield* DateTime.now;
  const live = new Map<string, ProjectionStore.LiveCheckout>();
  const forkOrigins: Array<ProjectionStore.ForkOrigin> = [];
  /** Folders Git cannot read, although their files are there. */
  const unreadable = new Set<string>();
  const failure = { passes: 0 };
  const domainEvents = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
  const passes = yield* Queue.unbounded<void>();
  const checks = yield* Queue.unbounded<{
    readonly commits: ReadonlyArray<string>;
    readonly forkPointRef: CheckpointRef | undefined;
    readonly answer: Deferred.Deferred<VcsDriver.VcsConflictCheck>;
    readonly cancelled: Deferred.Deferred<void>;
  }>();

  const answers: Pick<
    VcsDriver.VcsCheckpointOps,
    "readBranchChanges" | "readSharedCommit" | "checkBranchConflicts"
  > = {
    readBranchChanges: ({ checkpointRef }) => Effect.succeed(anyChange(checkpointRef)),
    readSharedCommit: () => Effect.succeed({ _tag: "Unavailable", reason: "no-common-ancestor" }),
    checkBranchConflicts: Effect.fnUntraced(function* ({ a, b, forkPointRef }) {
      const answer = yield* Deferred.make<VcsDriver.VcsConflictCheck>();
      const cancelled = yield* Deferred.make<void>();
      yield* Queue.offer(checks, {
        commits: [a.commit, b.commit],
        forkPointRef,
        answer,
        cancelled,
      });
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
          Effect.suspend(() => {
            if (failure.passes > 0) {
              failure.passes -= 1;
              return Effect.fail(new ProjectionStore.ProjectionStoreSetupError({ cause: "busy" }));
            }
            return Queue.offer(passes, undefined).pipe(
              Effect.as({ checkouts: [...live.values()], forkOrigins }),
            );
          }),
      })),
    ),
    Layer.effect(
      VcsDriverRegistry.VcsDriverRegistry,
      Effect.map(VcsDriverRegistry.VcsDriverRegistry, (real) => ({
        ...real,
        detect: Effect.fnUntraced(function* ({ cwd }) {
          if (unreadable.has(cwd)) return null;
          const driver = yield* real.get("git");
          return {
            kind: "git",
            repository: {
              kind: "git",
              rootPath: path.join(root, path.relative(root, cwd).split(path.sep)[0]!),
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
      repositoryFolder: null,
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
  const event = Queue.offer(domainEvents, captured);
  const pass = event.pipe(
    Effect.andThen(TestClock.adjust("1 second")),
    Effect.andThen(Queue.take(passes)),
  );
  const start = reactor
    .start()
    .pipe(Effect.andThen(TestClock.adjust("1 second")), Effect.andThen(Queue.take(passes)));
  const removeWorktree = (name: string) => Effect.sync(() => live.delete(name));
  return {
    reactor,
    checks,
    capture,
    removeWorktree,
    pass,
    event,
    start,
    live,
    forkOrigins,
    unreadable,
    failure,
  };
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
        .readWorktree(folder)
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
      const { reactor, checks, capture, start, live, unreadable } = yield* makeRadar({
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
      const unread = yield* capture("unread", "unread");
      for (const cwd of [unread, yield* capture("unread-new", null)]) unreadable.add(cwd);
      for (const name of ["unread", "unread-new"]) {
        live.set(name, { ...live.get(name)!, repositoryFolder: folder });
      }

      yield* start;
      yield* Queue.take(checks);
      const reasons = Map.groupBy(
        (yield* reactor.readRepositories([folder])).unchecked,
        ({ reason }) => reason,
      );
      const peers = (reason: string) =>
        (reasons.get(reason) ?? []).reduce((count, { peerCount }) => count + peerCount, 0);
      assert.strictEqual(peers("pending"), 2 * WorktreeConflictReactor.MAX_MERGED_PAIRS);
      // Each misses its 19 peers, and the 16 worktrees that could be compared each miss it.
      assert.strictEqual(peers("not-captured"), 19 + 16);
      assert.strictEqual(peers("failed"), 3 * (19 + 16));
      // 16 readable worktrees make 120 pairs, each named for both of its worktrees.
      assert.strictEqual(peers("limit"), 2 * 20);
      // Nobody works in these two folders: one is in the same repository, the other in none.
      assert.deepEqual(
        yield* reactor.readRepositories(["/elsewhere"]),
        yield* reactor.readRepositories([folder]),
      );
      const statusOf = (...folders: ReadonlyArray<string>) =>
        reactor.readRepositories(folders).pipe(Effect.map((state) => state.status));
      unreadable.add("/nowhere");
      assert.strictEqual(yield* statusOf(folder, "/nowhere"), "ready");
      assert.strictEqual(yield* statusOf(folder, unread), "pending");
      assert.strictEqual(yield* statusOf("/nowhere"), "pending");
      assert.strictEqual((yield* reactor.readWorktree("/elsewhere")).status, "pending");
    }),
  );

  it.effect("a pass that fails is tried again, then what it found before stops being current", () =>
    Effect.gen(function* () {
      const { reactor, capture, event, pass, start, failure } = yield* makeRadar();
      const folder = yield* capture("a", "a1");
      const status = reactor.readWorktree(folder).pipe(Effect.map((state) => state.status));
      yield* start;
      yield* reactor.drain;
      assert.strictEqual(yield* status, "ready");

      failure.passes = 3;
      yield* event;
      yield* TestClock.adjust("10 seconds");
      yield* reactor.drain;
      assert.strictEqual(yield* status, "ready");
      assert.strictEqual(failure.passes, 0);

      failure.passes = 4;
      yield* event;
      yield* TestClock.adjust("10 seconds");
      yield* reactor.drain;
      assert.strictEqual(yield* status, "pending");
      yield* pass;
      yield* reactor.drain;
      assert.strictEqual(yield* status, "ready");
    }),
  );

  it.effect("follows what the default branch renamed between the bases of two worktrees", () =>
    Effect.gen(function* () {
      const asked: Array<string> = [];
      const askedAgain = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { reactor, checks, capture, pass, start } = yield* makeRadar({
        readBranchChanges: ({ checkpointRef }) =>
          Effect.succeed(
            {
              a1: oneChange(checkpointRef, "base-1", "old.txt"),
              b1: oneChange(checkpointRef, "base-2", "new.txt"),
            }[String(checkpointRef)] ?? oneChange(checkpointRef, "base-3", "other.txt"),
          ),
        readRenames: Effect.fnUntraced(function* ({ from, to }) {
          asked.push(`${from} ${to}`);
          if (to === "base-3") {
            yield* Deferred.succeed(askedAgain, undefined);
            yield* Deferred.await(release);
          }
          return new Map([["old.txt", new Set(["new.txt"])]]);
        }),
      });
      const folder = yield* capture("a", "a1");
      yield* capture("b", "b1");
      yield* start;
      const { answer } = yield* Queue.take(checks);

      // A check that ends while a pass looks up renames keeps its answer.
      yield* capture("c", "c1");
      yield* pass;
      yield* Deferred.await(askedAgain);
      yield* Deferred.succeed(answer, conflicts("new.txt"));
      yield* reactor.events.pipe(
        Stream.filter(
          (event) => (event.type === "snapshot" ? event.state : event).conflicts.length > 0,
        ),
        Stream.runHead,
      );
      yield* Deferred.succeed(release, undefined);
      yield* reactor.drain;
      const { conflicts: shown, unchecked } = yield* reactor.readWorktree(folder);
      assert.deepEqual([shown.length, unchecked], [1, []]);

      yield* capture("c", "c2");
      yield* pass;
      yield* reactor.drain;
      assert.deepEqual(asked.toSorted(), ["base-1 base-2", "base-1 base-3", "base-2 base-3"]);
    }),
  );

  it.effect("without a default branch, merges only worktrees that changed the same files", () =>
    Effect.gen(function* () {
      const files: Record<string, string> = { a1: "same.txt", b1: "same.txt" };
      const asked = new Set<string>();
      const { reactor, checks, capture, pass, start } = yield* makeRadar({
        readSharedCommit: ({ heads }) =>
          Effect.sync(() => {
            asked.add(heads.join(" + "));
            return "shared";
          }),
        readChangesSince: ({ base, commit }) =>
          Effect.sync(() => {
            asked.add(`${base}..${commit}`);
            return oneChange(CheckpointRef.make(commit), base, files[commit] ?? "other.txt");
          }),
      });
      yield* capture("a", "a1");
      yield* capture("b", "b1");
      yield* capture("c", "c1");
      yield* start;
      const { commits, answer } = yield* Queue.take(checks);
      yield* Deferred.succeed(answer, conflicts("same.txt"));
      yield* reactor.drain;
      assert.deepEqual([commits, yield* Queue.size(checks)], [["a1", "b1"], 0]);

      asked.clear();
      yield* capture("c", "c2");
      yield* pass;
      yield* reactor.drain;
      assert.strictEqual(yield* Queue.size(checks), 0);
      assert.deepEqual([...asked].toSorted(), [
        "head-a1 + head-c2",
        "head-b1 + head-c2",
        "shared..c2",
      ]);
    }),
  );

  it.effect("a pair with nothing in common gives its place to one that the limit left out", () =>
    Effect.gen(function* () {
      const bases: Record<string, string> = { p1: "base-1", q1: "base-2", q2: "base-3" };
      const parted = yield* Deferred.make<void>();
      const asking = yield* Deferred.make<void>();
      const renamed = yield* Deferred.make<void>();
      const only = (commit: string, base: string) =>
        oneChange(CheckpointRef.make(commit), base, `only ${commit}`);
      const { reactor, checks, capture, event, start } = yield* makeRadar({
        readBranchChanges: ({ checkpointRef }) => {
          const base = bases[checkpointRef];
          return Effect.succeed(
            base === undefined ? anyChange(checkpointRef) : only(checkpointRef, base),
          );
        },
        readSharedCommit: () => Deferred.await(parted).pipe(Effect.as("shared")),
        // What the last one changed is not known, so it meets every other.
        readChangesSince: ({ base, commit }) =>
          Effect.succeed(commit === "last" ? { own: null } : only(commit, base)),
        readRenames: ({ to }) =>
          (to === "base-3"
            ? Deferred.succeed(asking, undefined).pipe(Effect.andThen(Deferred.await(renamed)))
            : Effect.void
          ).pipe(Effect.as(new Map())),
      });
      for (let index = 0; index < 14; index += 1) yield* capture(`w${index}`, `w${index}`);
      yield* capture("p", "p1");
      const folder = yield* capture("q", "q1");
      const clock = Effect.forever(TestClock.adjust("1 second"));
      /** Waits until what the server shows for the repository matches. */
      const shows = (matches: (reasons: ReadonlyArray<string>) => boolean) =>
        reactor.events.pipe(
          Stream.mapEffect(() => reactor.readRepositories([folder])),
          Stream.filter(({ unchecked }) => matches(unchecked.map(({ reason }) => reason))),
          Stream.runHead,
          Effect.raceFirst(clock),
        );
      yield* start;
      yield* shows((reasons) => reasons.includes("limit"));

      // The first checks end while the next pass still waits for Git.
      yield* capture("q", "q2");
      yield* event;
      yield* Deferred.await(asking).pipe(Effect.raceFirst(clock));
      yield* Deferred.succeed(parted, undefined);
      yield* shows((reasons) => !reasons.includes("pending"));
      yield* Deferred.succeed(renamed, undefined);
      yield* shows((reasons) => reasons.length === 0);
      assert.strictEqual(yield* Queue.size(checks), 0);

      yield* capture("last", "last");
      yield* event;
      yield* shows((reasons) => reasons.includes("pending"));
      yield* Queue.take(checks).pipe(
        Effect.flatMap(({ answer }) => Deferred.succeed(answer, conflicts("same.txt"))),
        Effect.forever,
        Effect.forkScoped,
      );
      yield* shows((reasons) => !reasons.includes("pending"));
      const { conflicts: shown, unchecked } = yield* reactor.readRepositories([folder]);
      assert.deepEqual([shown.length, unchecked], [16, []]);
    }),
  );

  it.effect("compares a fork from its starting files only with the folder those came from", () =>
    Effect.gen(function* () {
      const folders = new Map<CheckpointScopeId, string>();
      const { checks, capture, start, forkOrigins } = yield* makeRadar({
        // The fork undid what it inherited, so its branch changed nothing.
        readBranchChanges: ({ checkpointRef }) =>
          Effect.succeed(oneChange(checkpointRef, "base", `only ${checkpointRef}`)),
        readCaptureFolders: ({ checkpointRefs }) =>
          Effect.succeed(
            new Map(checkpointRefs.map((ref, index) => [ref, [...folders.values()][index]!])),
          ),
      });
      const source = yield* capture("source", "source");
      yield* capture("unrelated", "unrelated");
      for (const [name, folder] of [
        ["fork", source],
        ["left", "/where/the/source/worked/before"],
      ] as const) {
        const scopeId = CheckpointScopeId.make(name);
        folders.set(scopeId, folder);
        forkOrigins.push({
          cwd: yield* capture(name, name),
          scopeId,
          snapshot: name,
          capturedAt: "2026-01-01",
        });
      }
      yield* start;
      const check = yield* Queue.take(checks);
      assert.deepEqual(check.commits, ["fork", "source"]);
      assert.isDefined(check.forkPointRef);
      assert.strictEqual(yield* Queue.size(checks), 0);
    }),
  );

  it.effect(
    "two projects in one checkout are compared one by one, unless one holds the other",
    () =>
      Effect.gen(function* () {
        const { checks, capture, pass, reactor, start, live } = yield* makeRadar();
        const one = yield* capture("shared/one", "one");
        const two = yield* capture("shared/two", "two");
        const peer = yield* capture("peer", null);
        yield* start;
        yield* reactor.drain;
        const { unchecked } = yield* reactor.readRepositories([one]);
        assert.deepEqual(
          unchecked.map(({ worktree, peerCount }) => [worktree.folders[0], peerCount]).toSorted(),
          [
            [peer, 1],
            [one, 1],
            [two, 1],
          ],
        );
        const nextPair = Queue.take(checks).pipe(
          Effect.tap(({ answer }) => Deferred.succeed(answer, { _tag: "Clean" })),
          Effect.map(({ commits }) => commits.toSorted()),
        );
        yield* capture("peer", "peer");
        yield* pass;
        assert.deepEqual([yield* nextPair, yield* nextPair].toSorted(), [
          ["one", "peer"],
          ["peer", "two"],
        ]);
        const whole = yield* capture("shared", "all");
        yield* pass;
        assert.deepEqual(yield* nextPair, ["all", "peer"]);
        yield* reactor.drain;
        assert.strictEqual(yield* Queue.size(checks), 0);

        // A thread worked in one of them later. It is done, and what it left is still there.
        yield* capture("shared/one", "later");
        live.set("shared/one", { ...live.get("shared/one")!, threadIds: [], threadCount: 0 });
        yield* pass;
        const { answer, commits } = yield* Queue.take(checks);
        assert.deepEqual(commits.toSorted(), ["later", "peer"]);
        yield* Deferred.succeed(answer, conflicts("one/shared.txt"));
        yield* reactor.drain;
        const shown = (yield* reactor.readWorktree(whole)).conflicts;
        assert.deepEqual(
          shown.map(({ worktrees }) => worktrees.map(({ threadIds }) => threadIds[0]).toSorted()),
          [[ThreadId.make("thread:peer"), ThreadId.make("thread:shared")]],
        );

        // It is deleted, with its snapshot, and so is one that worked in the other folder.
        for (const name of ["shared/one", "shared/two"]) {
          yield* capture(name, null);
          live.set(name, {
            ...live.get(name)!,
            threadIds: [],
            threadCount: 0,
            capturedAt: "2026-01-01T00:30:00Z",
          });
        }
        yield* pass;
        yield* reactor.drain;
        const left = yield* reactor.readWorktree(whole);
        assert.deepEqual(left.conflicts, []);
        assert.deepEqual(
          left.unchecked.map(({ worktree, ...gap }) => [
            worktree.threadIds[0],
            gap.reason,
            gap.peerCount,
          ]),
          [[ThreadId.make("thread:shared"), "not-captured", 1]],
        );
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
      const { status, requiredGitVersion, unchecked } = yield* reactor.readWorktree(folder);
      assert.deepEqual(
        { status, requiredGitVersion, peers: unchecked.map(({ peerCount }) => peerCount) },
        { status: "unavailable", requiredGitVersion: "2.43", peers: [1] },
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
