import type { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import {
  type ConflictWorktree,
  type UncheckedWorktree,
  WORKTREE_CONFLICT_MAX_PATHS,
  WORKTREE_CONFLICT_MAX_THREADS,
  type WorktreeConflict,
  type WorktreeConflictsEvent,
  type WorktreeConflictsState,
} from "@t3tools/contracts/worktreeConflicts";
import { makeDrainableWorker } from "@t3tools/shared/DrainableWorker";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FiberMap from "effect/FiberMap";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import { forkParked, withoutParentSpan } from "../serverActivation.ts";
import { branchChangesMeet, MINIMUM_GIT_VERSION } from "../vcs/checkpointConflicts.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointService from "./CheckpointService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

/** Turns that end together share one pass. */
const DEBOUNCE = "1 second";
/** A repository's newest worktrees and pairs are compared; the rest are reported as unchecked. */
export const MAX_COMPARED_WORKTREES = 60;
export const MAX_MERGED_PAIRS = 100;
/** Checks at once. They share the two background Git slots, so more would only wait there. */
const CONCURRENT_CHECKS = 2;

const RELEVANT_EVENTS: ReadonlySet<OrchestrationV2DomainEvent["type"]> = new Set([
  "checkpoint-scope.created",
  "checkpoint.captured",
  "thread.archived",
  "thread.unarchived",
  "thread.deleted",
  "thread.settled",
  "thread.unsettled",
  // A new project or worktree arrives as metadata.
  "thread.metadata-updated",
]);

interface Checkout {
  readonly root: string;
  /** Its repository's shared Git folder, the same for all its worktrees. */
  readonly repository: string;
  readonly git: VcsDriver.VcsCheckpointOps;
}

interface Worktree extends Checkout {
  readonly described: ConflictWorktree;
  readonly capturedAt: string;
  readonly ref: CheckpointRef | null;
}

interface CapturedWorktree extends Worktree {
  readonly ref: CheckpointRef;
}

interface Branch {
  /** Refs are reused after a rewind, so the time belongs to the name. */
  readonly snapshot: string;
  readonly changes: VcsDriver.VcsBranchChanges | VcsDriver.VcsConflictsUnavailable;
}

type Answer =
  | { readonly _tag: "Pending" | "Clean" | "Failed" | "OverLimit" }
  | {
      readonly _tag: "Conflicts";
      readonly paths: ReadonlyArray<string>;
      readonly pathCount: number;
      readonly checkedAt: string;
    };

interface Pair {
  readonly worktrees: readonly [Worktree, Worktree];
  /** Everything the answer depends on. */
  readonly input: string;
  /** False when the branches changed nothing in common, so no merge ran. */
  readonly merges: boolean;
  /** A conflict stays until the check of newer files answers. */
  readonly answer: Answer;
}

/** A reported entry with the worktrees it is about. */
interface Located<A> {
  readonly entry: A;
  readonly roots: ReadonlyArray<string>;
  readonly repository: string;
}

interface RadarState extends Pick<
  WorktreeConflictsState,
  "status" | "unavailableReason" | "requiredGitVersion"
> {
  readonly conflicts: ReadonlyArray<Located<WorktreeConflict>>;
  readonly unchecked: ReadonlyArray<Located<UncheckedWorktree>>;
}

/**
 * Which worktrees of a repository would conflict when their branches meet. Compares worktrees, not
 * threads. Everything here is derived: it lives in memory and one pass after a start rebuilds it.
 */
export class WorktreeConflictReactor extends Context.Service<
  WorktreeConflictReactor,
  {
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
    /** Waits until everything that happened so far is checked. */
    readonly drain: Effect.Effect<void>;
    /** The current state, then what changes. */
    readonly events: Stream.Stream<WorktreeConflictsEvent>;
    /** What is known about the worktree at `cwd`, or about every worktree of its repository. */
    readonly read: (
      cwd: string,
      about: "worktree" | "repository",
    ) => Effect.Effect<WorktreeConflictsState>;
  }
>()("t3/orchestration-v2/WorktreeConflictReactor") {}

/**
 * The fork whose starting snapshot both worktrees grew from, when one was forked from the other or
 * both from the same folder. `origins` is by folder. Undefined also when a rewind took the snapshot
 * out of either one's history.
 */
export function sharedForkOrigin(
  origins: ReadonlyMap<string, ProjectionStore.ForkOrigin>,
  a: string,
  b: string,
): ProjectionStore.ForkOrigin | undefined {
  const ancestors = (folder: string) => {
    const via = new Map<string, ProjectionStore.ForkOrigin | undefined>([[folder, undefined]]);
    let origin = origins.get(folder);
    while (origin !== undefined && !via.has(origin.sourceCwd)) {
      via.set(origin.sourceCwd, origin);
      origin = origins.get(origin.sourceCwd);
    }
    return via;
  };
  const ancestorsOfB = ancestors(b);
  for (const [folder, viaA] of ancestors(a)) {
    if (!ancestorsOfB.has(folder)) continue;
    const viaB = ancestorsOfB.get(folder);
    if (viaA === undefined || viaB === undefined) {
      const via = viaA ?? viaB;
      return via?.capturedAt == null ? undefined : via;
    }
    if (viaA.snapshot === viaB.snapshot) return viaA;
    if (viaA.capturedAt === null || viaB.capturedAt === null) return undefined;
    return viaA.capturedAt < viaB.capturedAt ? viaA : viaB;
  }
  return undefined;
}

/** Keeps an entry that says the same, so subscribers see by identity what changed. */
const keepEqual = <A extends { readonly id: string }>(
  previous: ReadonlyArray<Located<A>>,
  next: ReadonlyArray<Located<A>>,
): ReadonlyArray<Located<A>> => {
  const known = new Map(previous.map((located) => [located.entry.id, located]));
  return next.map((located) => {
    const before = known.get(located.entry.id);
    return before !== undefined && JSON.stringify(before.entry) === JSON.stringify(located.entry)
      ? before
      : located;
  });
};

const toState = (state: RadarState): WorktreeConflictsState => ({
  ...statusOf(state),
  conflicts: state.conflicts.map(({ entry }) => entry),
  unchecked: state.unchecked.map(({ entry }) => entry),
});

const statusOf = ({ status, unavailableReason, requiredGitVersion }: RadarState) => ({
  status,
  ...(unavailableReason === undefined ? {} : { unavailableReason }),
  ...(requiredGitVersion === undefined ? {} : { requiredGitVersion }),
});

/** What a subscriber that has `sent` still needs to know. */
export function worktreeConflictEvents(
  sent: RadarState | null,
  next: RadarState,
): ReadonlyArray<WorktreeConflictsEvent> {
  if (sent === null) return [{ type: "snapshot", state: toState(next) }];
  const changes = <A extends { readonly id: string }>(
    before: ReadonlyArray<Located<A>>,
    after: ReadonlyArray<Located<A>>,
  ) => {
    const known = new Set(before.map(({ entry }) => entry));
    const ids = new Set(after.map(({ entry }) => entry.id));
    return {
      changed: after.flatMap(({ entry }) => (known.has(entry) ? [] : [entry])),
      removed: before.flatMap(({ entry }) => (ids.has(entry.id) ? [] : [entry.id])),
    };
  };
  const conflicts = changes(sent.conflicts, next.conflicts);
  const unchecked = changes(sent.unchecked, next.unchecked);
  const nothing = [conflicts, unchecked].every(
    ({ changed, removed }) => changed.length === 0 && removed.length === 0,
  );
  return nothing && sent.status === next.status
    ? []
    : [
        {
          type: "changed",
          ...statusOf(next),
          conflicts: conflicts.changed,
          unchecked: unchecked.changed,
          removedConflictIds: conflicts.removed,
          removedUncheckedIds: unchecked.removed,
        },
      ];
}

const make = Effect.gen(function* () {
  const engine = yield* Orchestrator.OrchestratorV2;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const digest = yield* Digest.Digest;

  const state = yield* SubscriptionRef.make<RadarState>({
    status: "pending",
    conflicts: [],
    unchecked: [],
  });
  const checks = yield* FiberMap.make<string, void, never>();
  const checkSlots = yield* Semaphore.make(CONCURRENT_CHECKS);
  const watches = yield* FiberMap.make<string, void, never>();

  // Written by the one pass that runs at a time; a check only replaces its own pair's answer.
  // By folder; null is no repository.
  const checkouts = new Map<string, Checkout | null>();
  const branches = new Map<string, Branch>();
  const pairs = new Map<string, Pair>();
  let worktrees: ReadonlyMap<string, Worktree> = new Map();
  let uncompared: ReadonlyArray<Located<UncheckedWorktree>> = [];
  let gitTooOld = false;
  let passed = false;

  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => false));
  const isCheckout = (root: string) => exists(path.join(root, ".git"));

  const findCheckout = Effect.fnUntraced(function* ({ cwd, ref }: ProjectionStore.LiveCheckout) {
    const known = checkouts.get(cwd);
    if (known && (yield* isCheckout(known.root))) return known;
    // Only a repository has snapshots, so a folder without one is not looked at again.
    if (known === null && ref === null) return null;
    checkouts.delete(cwd);
    if (!(yield* exists(cwd))) return null;
    const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
    if (handle === null || handle.repository.metadataPath === null) {
      checkouts.set(cwd, null);
      return null;
    }
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const checkout: Checkout = {
      root: yield* realPath(handle.repository.rootPath),
      repository: yield* realPath(path.resolve(cwd, handle.repository.metadataPath)),
      git: handle.driver.checkpoints,
    };
    if (!(yield* isCheckout(checkout.root))) return null;
    checkouts.set(cwd, checkout);
    return checkout;
  });

  const unchecked = (
    worktree: Worktree,
    reason: "pending" | "limit" | "not-captured" | "failed",
    peerCount: number,
  ): Located<UncheckedWorktree> => ({
    entry: {
      id: `${worktree.root}\n${reason}`,
      worktree: worktree.described,
      peerCount,
      reason,
    },
    roots: [worktree.root],
    repository: worktree.repository,
  });

  const describe = (previous: RadarState): RadarState => {
    if (gitTooOld) {
      return {
        status: "unavailable",
        unavailableReason: "git-too-old",
        requiredGitVersion: MINIMUM_GIT_VERSION,
        conflicts: [],
        unchecked: [],
      };
    }
    const conflicts: Array<Located<WorktreeConflict>> = [];
    const missing = new Map<string, Located<UncheckedWorktree>>();
    const reasons = { Pending: "pending", OverLimit: "limit", Failed: "failed" } as const;
    for (const [id, { answer, worktrees: sides }] of pairs) {
      if (answer._tag === "Clean") continue;
      if (answer._tag === "Conflicts") {
        const { paths, pathCount, checkedAt } = answer;
        const [a, b] = sides;
        conflicts.push({
          entry: { id, worktrees: [a.described, b.described], paths, pathCount, checkedAt },
          roots: [a.root, b.root],
          repository: a.repository,
        });
        continue;
      }
      const reason = reasons[answer._tag];
      for (const side of sides) {
        const key = `${side.root}\n${reason}`;
        const others = missing.get(key)?.entry.peerCount ?? 0;
        missing.set(key, unchecked(side, reason, others + 1));
      }
    }
    return {
      status: passed ? "ready" : "pending",
      conflicts: keepEqual(previous.conflicts, conflicts),
      unchecked: keepEqual(previous.unchecked, [...uncompared, ...missing.values()]),
    };
  };

  // Nothing records that a folder was removed, by whatever tool. Only the folders that hold a
  // conflicting worktree are watched, and the system reports a change there without polling.
  const watchFolder = Effect.fnUntraced(function* (folder: string) {
    const ready = yield* Deferred.make<void>();
    const someWorktreeIsGone = SubscriptionRef.get(state).pipe(
      Effect.map(({ conflicts }) => conflicts.flatMap(({ roots }) => roots)),
      Effect.map((roots) => roots.filter((root) => path.dirname(root) === folder)),
      Effect.flatMap((roots) => Effect.forEach(new Set(roots), isCheckout)),
      Effect.map((present) => present.includes(false)),
    );
    yield* fileSystem.watch(folder, { onReady: () => Deferred.doneUnsafe(ready, Exit.void) }).pipe(
      Stream.as(undefined),
      Stream.merge(Stream.fromEffect(Deferred.await(ready))),
      Stream.filterEffect(() => someWorktreeIsGone),
      Stream.runHead,
      Effect.andThen(wake),
      Effect.ignore({ log: "Warn" }),
    );
  });

  const publish = Effect.gen(function* () {
    const { conflicts } = yield* SubscriptionRef.updateAndGet(state, describe);
    const folders = new Set(conflicts.flatMap(({ roots }) => roots.map(path.dirname)));
    for (const [folder] of watches) {
      if (!folders.has(folder)) yield* FiberMap.remove(watches, folder);
    }
    for (const folder of folders) {
      yield* FiberMap.run(watches, folder, watchFolder(folder), { onlyIfMissing: true });
    }
  });

  const check = Effect.fn("WorktreeConflictReactor.check")(function* (
    id: string,
    input: string,
    { git, root }: Checkout,
    branchPair: Pick<VcsDriver.VcsCheckBranchConflictsInput, "a" | "b">,
    origin: ProjectionStore.ForkOrigin | undefined,
  ) {
    const forkPointRef =
      origin === undefined
        ? undefined
        : yield* CheckpointService.forkPointCheckpointRef(origin.scopeId).pipe(
            Effect.provideService(Digest.Digest, digest),
          );
    const result = yield* git.checkBranchConflicts({
      cwd: root,
      ...branchPair,
      ...(forkPointRef === undefined ? {} : { forkPointRef }),
    });
    if (result._tag === "Unavailable") {
      yield* Effect.logWarning("Worktrees could not be checked for conflicts", result);
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const pair = pairs.get(id);
    if (pair?.input !== input) return;
    pairs.set(id, {
      ...pair,
      answer:
        result._tag === "Conflicts"
          ? {
              _tag: "Conflicts",
              paths: result.paths.slice(0, WORKTREE_CONFLICT_MAX_PATHS),
              pathCount: result.paths.length,
              checkedAt,
            }
          : { _tag: result._tag === "Clean" ? "Clean" : "Failed" },
    });
    yield* publish;
  });

  /** Compares one repository's worktrees and starts the checks that needs. */
  const compare = Effect.fnUntraced(function* (
    group: ReadonlyArray<Worktree>,
    origins: ReadonlyMap<string, ProjectionStore.ForkOrigin>,
  ) {
    const peers = group.length - 1;
    const captured = group
      .filter((worktree): worktree is CapturedWorktree => worktree.ref !== null)
      .toSorted((a, b) => (a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0));
    const compared = captured.length < 2 ? [] : captured.slice(0, MAX_COMPARED_WORKTREES);
    const missing =
      peers === 0
        ? []
        : [
            ...group.flatMap((worktree) =>
              worktree.ref === null ? [unchecked(worktree, "not-captured", peers)] : [],
            ),
            ...captured
              .slice(MAX_COMPARED_WORKTREES)
              .map((worktree) => unchecked(worktree, "limit", peers)),
          ];
    const snapshotOf = ({ ref, capturedAt }: CapturedWorktree) => `${ref} ${capturedAt}`;
    // What failed is tried again only when something in the repository is new.
    const isNew = compared.some(
      (worktree) => branches.get(worktree.root)?.snapshot !== snapshotOf(worktree),
    );
    const read = yield* Effect.forEach(
      compared,
      Effect.fnUntraced(function* (worktree) {
        const { root, ref, git } = worktree;
        const snapshot = snapshotOf(worktree);
        const known = branches.get(root);
        if (known?.snapshot === snapshot && (known.changes._tag === "BranchChanges" || !isNew)) {
          return { worktree, changes: known.changes };
        }
        const changes = yield* git.readBranchChanges({ cwd: root, checkpointRef: ref });
        branches.set(root, { snapshot, changes });
        return { worktree, changes };
      }),
      { concurrency: CONCURRENT_CHECKS },
    );
    const readable = read.flatMap(({ worktree, changes }) => {
      if (changes._tag === "BranchChanges") {
        gitTooOld = false;
        return [{ worktree, changes }];
      }
      if (changes.reason === "git-too-old") gitTooOld = true;
      else missing.push(unchecked(worktree, "failed", peers));
      return [];
    });

    const seen = new Set<string>();
    const starts = new Map<string, Effect.Effect<void>>();
    const obsolete: Array<string> = [];
    let merges = 0;
    // Newest first, so the limit leaves out the pairs that have been idle longest.
    for (const [index, older] of readable.entries()) {
      for (const newer of readable.slice(0, index)) {
        const [a, b] = newer.worktree.root < older.worktree.root ? [newer, older] : [older, newer];
        const id = `${a.worktree.root}\n${b.worktree.root}`;
        const origin = sharedForkOrigin(origins, a.worktree.root, b.worktree.root);
        const input = [a, b]
          .flatMap(({ changes }) => [changes.commit, changes.own?.base])
          .concat(origin?.scopeId)
          .join(" ");
        const known = pairs.get(id);
        const same = known?.input === input;
        const needsMerge = same ? known.merges : branchChangesMeet(a.changes, b.changes);
        if (needsMerge) merges += 1;
        const pair = {
          worktrees: [a.worktree, b.worktree] as const,
          input,
          merges: needsMerge,
        };
        seen.add(id);
        if (needsMerge && merges > MAX_MERGED_PAIRS) {
          pairs.set(id, { ...pair, answer: { _tag: "OverLimit" } });
          obsolete.push(id);
          continue;
        }
        const retry =
          known?.answer._tag === "OverLimit" || (known?.answer._tag === "Failed" && isNew);
        if (same && !retry) {
          pairs.set(id, { ...pair, answer: known.answer });
          continue;
        }
        if (!needsMerge) {
          pairs.set(id, { ...pair, answer: { _tag: "Clean" } });
          obsolete.push(id);
          continue;
        }
        pairs.set(id, {
          ...pair,
          answer: known?.answer._tag === "Conflicts" ? known.answer : { _tag: "Pending" },
        });
        starts.set(id, check(id, input, a.worktree, { a: a.changes, b: b.changes }, origin));
      }
    }
    for (const id of obsolete) yield* FiberMap.remove(checks, id);
    // Replaces the check that still runs on a worktree's older files.
    for (const [id, start] of starts) {
      yield* FiberMap.run(checks, id, checkSlots.withPermit(withoutParentSpan(start)));
    }
    return { missing, seen };
  });

  const pass = Effect.fn("WorktreeConflictReactor.pass")(
    function* () {
      const live = yield* projections.getLiveCheckouts(WORKTREE_CONFLICT_MAX_THREADS);
      const located = yield* Effect.forEach(
        live.checkouts,
        (folder) =>
          findCheckout(folder).pipe(
            Effect.map((checkout) => (checkout === null ? [] : [{ folder, checkout }])),
          ),
        { concurrency: 8 },
      ).pipe(Effect.map((found) => found.flat()));
      // Projects can open different folders of one checkout, or name it by different links.
      const current = new Map(
        [...Map.groupBy(located, ({ checkout }) => checkout.root)].map(([root, found]) => {
          const folders = found.map(({ folder }) => folder);
          const newest = folders.reduce((a, b) =>
            (b.capturedAt ?? "") > (a.capturedAt ?? "") ? b : a,
          );
          const worktree: Worktree = {
            ...found[0]!.checkout,
            described: {
              folders: [...new Set(folders.flatMap((folder) => folder.folders))],
              threadIds: [...new Set(folders.flatMap(({ threadIds }) => threadIds))].slice(
                0,
                WORKTREE_CONFLICT_MAX_THREADS,
              ),
              threadCount: folders.reduce((count, folder) => count + folder.threadCount, 0),
            },
            capturedAt: newest.capturedAt ?? "",
            ref: newest.ref,
          };
          return [root, worktree] as const;
        }),
      );
      const rootOf = (cwd: string) => checkouts.get(cwd)?.root ?? cwd;
      const origins = new Map(
        live.forkOrigins.map((origin) => [
          rootOf(origin.cwd),
          { ...origin, sourceCwd: rootOf(origin.sourceCwd) },
        ]),
      );

      const compared = yield* Effect.forEach(
        Map.groupBy(current.values(), ({ repository }) => repository).values(),
        (group) => compare(group, origins),
        { concurrency: CONCURRENT_CHECKS },
      );
      const seen = new Set(compared.flatMap((repository) => [...repository.seen]));
      for (const id of pairs.keys()) {
        if (seen.has(id)) continue;
        pairs.delete(id);
        yield* FiberMap.remove(checks, id);
      }
      worktrees = current;
      uncompared = compared.flatMap(({ missing }) => missing);
      passed = true;
      yield* publish;
      for (const cwd of checkouts.keys()) {
        if (!live.checkouts.some((folder) => folder.cwd === cwd)) checkouts.delete(cwd);
      }
      for (const root of branches.keys()) if (!current.has(root)) branches.delete(root);
    },
    Effect.provideService(VcsProcess.BackgroundGitWork, true),
  );

  let waiting = false;
  const worker = yield* makeDrainableWorker(() =>
    Effect.sleep(DEBOUNCE).pipe(
      Effect.andThen(
        Effect.suspend(() => {
          waiting = false;
          return pass();
        }),
      ),
    ),
  );
  // One pass waits at a time, and it covers whatever happens before it starts.
  const wake: Effect.Effect<void> = Effect.suspend(() => {
    if (waiting) return Effect.void;
    waiting = true;
    return worker.enqueue(undefined);
  });

  const start: WorktreeConflictReactor["Service"]["start"] = Effect.fn(
    "WorktreeConflictReactor.start",
  )(function* () {
    yield* forkParked(
      engine.streamReactorEvents("lifecycle").pipe(
        Stream.filter((event) => RELEVANT_EVENTS.has(event.type)),
        Stream.runForEach(() => wake),
        Effect.catchCause((cause) =>
          Effect.logError("Worktree conflicts are no longer updated", cause),
        ),
      ),
    );
    yield* forkParked(wake);
  });

  const read: WorktreeConflictReactor["Service"]["read"] = Effect.fn(
    "WorktreeConflictReactor.read",
  )(function* (cwd, about) {
    const current = yield* SubscriptionRef.get(state);
    const here = [...worktrees.values()].filter(({ described }) => described.folders.includes(cwd));
    const known = new Set(
      here.map(({ root, repository }) => (about === "worktree" ? root : repository)),
    );
    const concerns = ({ roots, repository }: Located<unknown>) =>
      (about === "worktree" ? roots : [repository]).some((place) => known.has(place));
    return toState({
      ...current,
      // Nothing to report about a folder no pass has seen is not the same as no conflicts.
      status: here.length === 0 && current.status === "ready" ? "pending" : current.status,
      conflicts: current.conflicts.filter(concerns),
      unchecked: current.unchecked.filter(concerns),
    });
  });

  return WorktreeConflictReactor.of({
    start,
    drain: worker.drain.pipe(Effect.andThen(FiberMap.awaitEmpty(checks)), Effect.orDie),
    events: SubscriptionRef.changes(state).pipe(
      // A slow reader gets one difference from what it has, not every step.
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.mapAccum(
        (): RadarState | null => null,
        (sent, next) => [next, worktreeConflictEvents(sent, next)] as const,
      ),
    ),
    read,
  });
});

export const layer = Layer.effect(WorktreeConflictReactor, make);
