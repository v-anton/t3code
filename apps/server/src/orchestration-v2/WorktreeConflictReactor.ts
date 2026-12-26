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
import * as Cause from "effect/Cause";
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
import * as Predicate from "effect/Predicate";
import * as Schedule from "effect/Schedule";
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
const MAX_COMPARED_WORKTREES = 60;
export const MAX_MERGED_PAIRS = 100;
/** Checks at once. They share the two background Git slots, so more would only wait there. */
const CONCURRENT_CHECKS = 2;
/** After the last one only a new event starts another pass. */
const PASS_RETRIES = 3;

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
  /** The folder itself: the root, or one inside it that a project opens. */
  readonly folder: string;
  /** Its repository's shared Git folder, the same for all its worktrees. */
  readonly repository: string;
  readonly git: VcsDriver.VcsCheckpointOps;
}

type Reason = "pending" | "limit" | "not-captured" | "git-too-old" | "failed";

interface Worktree {
  readonly root: string;
  /**
   * Where its snapshots are taken. They hold no uncommitted change outside it, so two projects in
   * one checkout are compared one by one.
   */
  readonly folder: string;
  /** Null when Git could read neither the worktree nor its project's folder. */
  readonly repository: string | null;
  readonly described: ConflictWorktree;
  readonly capturedAt: string;
  /** What to compare, or why there is nothing. */
  readonly snapshot:
    | { readonly ref: CheckpointRef; readonly git: VcsDriver.VcsCheckpointOps }
    | "not-captured"
    | "failed";
}

/** How many other worktrees one was not compared with, for one reason. */
type Gap = readonly [worktree: Worktree, reason: Reason, peerCount: number];

/** A fork with the folder its files came from. */
export interface LocatedFork extends ProjectionStore.ForkOrigin {
  readonly sourceCwd: string;
}

interface Comparable extends Worktree {
  readonly ref: CheckpointRef;
  readonly git: VcsDriver.VcsCheckpointOps;
}

type Changes = VcsDriver.VcsBranchChanges;
type BranchPair = Pick<VcsDriver.VcsCheckBranchConflictsInput, "a" | "b">;

interface Readable {
  readonly worktree: Comparable;
  readonly changes: Changes;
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
  /** False once it is known that the branches changed nothing in common, so no merge runs. */
  readonly merges: boolean;
  /** A conflict stays until the check of newer files answers. */
  readonly answer: Answer;
}

interface Located<A> {
  readonly entry: A;
  readonly worktrees: ReadonlyArray<Worktree>;
}

interface RadarState extends Pick<WorktreeConflictsState, "status" | "requiredGitVersion"> {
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
    readonly events: Stream.Stream<WorktreeConflictsEvent>;
    readonly readWorktree: (cwd: string) => Effect.Effect<WorktreeConflictsState>;
    /**
     * The same for every worktree of the repositories at `folders`, whoever works in those. A
     * folder outside any repository adds nothing; one that Git cannot read makes it `pending`.
     */
    readonly readRepositories: (
      folders: ReadonlyArray<string>,
    ) => Effect.Effect<WorktreeConflictsState>;
  }
>()("t3/orchestration-v2/WorktreeConflictReactor") {}

/**
 * The fork whose starting snapshot both worktrees grew from, when one was forked from the other or
 * both from the same folder. `origins` is by folder. Undefined also when a rewind took the snapshot
 * out of either one's history.
 */
export function sharedForkOrigin(
  origins: ReadonlyMap<string, LocatedFork>,
  a: string,
  b: string,
): LocatedFork | undefined {
  const ancestors = (folder: string) => {
    const via = new Map<string, LocatedFork | undefined>([[folder, undefined]]);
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

/** How many of `others` are other checkouts than its own. */
const countPeers = ({ root }: Worktree, others: ReadonlyArray<Worktree>) =>
  new Set(others.flatMap((other) => (other.root === root ? [] : [other.root]))).size;

/** Whether all who see the second entry see the first one too, which would count its peers twice. */
const tellsAll = ([a, reason, peerCount]: Gap, [b, otherReason, otherCount]: Gap) =>
  a.root === b.root &&
  reason === otherReason &&
  peerCount >= otherCount &&
  b.described.folders.every((folder) => a.described.folders.includes(folder));

const statusOf = ({ status, requiredGitVersion }: RadarState) => ({
  status,
  ...(requiredGitVersion === undefined ? {} : { requiredGitVersion }),
});

/** What concerns some worktrees. A place nobody has looked at is not a place without conflicts. */
const only = (
  state: RadarState,
  isKnown: boolean,
  concerns: (located: Located<unknown>) => boolean,
): WorktreeConflictsState =>
  toState({
    ...state,
    status: !isKnown && state.status === "ready" ? "pending" : state.status,
    conflicts: state.conflicts.filter(concerns),
    unchecked: state.unchecked.filter(concerns),
  });

/** What a subscriber that has `sent` still needs to know. */
function worktreeConflictEvents(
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
  // By the two commits of the default branch they lie between.
  const renames = new Map<string, VcsDriver.VcsRenames>();
  // Without a default branch, by the two commits the branches are on.
  const sharedCommits = new Map<string, string | null>();
  // Then also by such a shared commit and a snapshot's.
  const changesSince = new Map<string, Pick<Changes, "own">>();
  // Where a fork's starting snapshot was taken, by fork and repository; null is not known.
  const captureFolders = new Map<string, string | null>();
  let worktrees: ReadonlyMap<string, Worktree> = new Map();
  let gaps: ReadonlyArray<Gap> = [];
  let passed = false;

  // One that cannot be read is not gone.
  const exists = (target: string) =>
    fileSystem.exists(target).pipe(Effect.orElseSucceed(() => true));
  const isCheckout = (root: string) => exists(path.join(root, ".git"));
  const isInCheckout = Effect.fnUntraced(function* (folder: string) {
    if (!(yield* exists(folder))) return false;
    for (let above = folder; ; above = path.dirname(above)) {
      if (yield* isCheckout(above)) return true;
      if (path.dirname(above) === above) return false;
    }
  });

  /** Null when the folder is in no repository, or Git cannot read it. */
  const findCheckout = Effect.fnUntraced(function* (cwd: string) {
    const known = checkouts.get(cwd);
    if (known && (yield* isCheckout(known.root))) return known;
    checkouts.delete(cwd);
    const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
    if (handle === null || handle.repository.metadataPath === null) {
      checkouts.set(cwd, null);
      return null;
    }
    const realPath = (target: string) =>
      fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => target));
    const checkout: Checkout = {
      root: yield* realPath(handle.repository.rootPath),
      folder: yield* realPath(cwd),
      repository: yield* realPath(path.resolve(cwd, handle.repository.metadataPath)),
      git: handle.driver.checkpoints,
    };
    checkouts.set(cwd, checkout);
    return checkout;
  });

  /** A folder where threads work, with its checkout. Undefined when it holds none. */
  const locate = Effect.fnUntraced(function* (live: ProjectionStore.LiveCheckout) {
    const { cwd, repositoryFolder } = live;
    // Git is asked again only about a folder that could have an answer.
    if (checkouts.get(cwd) === null && !(yield* isInCheckout(cwd))) return undefined;
    const checkout = yield* findCheckout(cwd);
    if (checkout !== null) return { live, ...checkout };
    if (!(yield* isInCheckout(cwd))) return undefined;
    // Git cannot read it, but its peers must hear that nobody compared them with it.
    const other = repositoryFolder === null ? null : yield* findCheckout(repositoryFolder);
    return { live, root: cwd, folder: cwd, repository: other?.repository ?? null, git: null };
  });

  const describe = (previous: RadarState): RadarState => {
    const conflicts: Array<Located<WorktreeConflict>> = [];
    const unchecked = new Map<string, Located<UncheckedWorktree>>();
    const add = ([worktree, reason, peerCount]: Gap) => {
      const id = `${worktree.folder}\n${reason}`;
      const others = unchecked.get(id)?.entry.peerCount ?? 0;
      unchecked.set(id, {
        entry: { id, worktree: worktree.described, peerCount: others + peerCount, reason },
        worktrees: [worktree],
      });
    };
    gaps.forEach(add);
    const reasons = { Pending: "pending", OverLimit: "limit", Failed: "failed" } as const;
    for (const [id, { answer, worktrees: sides }] of pairs) {
      if (answer._tag === "Clean") continue;
      if (answer._tag === "Conflicts") {
        const { paths, pathCount, checkedAt } = answer;
        const [a, b] = sides;
        conflicts.push({
          entry: { id, worktrees: [a.described, b.described], paths, pathCount, checkedAt },
          worktrees: sides,
        });
        continue;
      }
      for (const side of sides) add([side, reasons[answer._tag], 1]);
    }
    return {
      ...(gaps.some(([, reason]) => reason === "git-too-old")
        ? {
            status: "unavailable",
            requiredGitVersion: MINIMUM_GIT_VERSION,
          }
        : { status: passed ? "ready" : "pending" }),
      conflicts: keepEqual(previous.conflicts, conflicts),
      unchecked: keepEqual(previous.unchecked, [...unchecked.values()]),
    };
  };

  const conflictingRoots = (conflicts: RadarState["conflicts"]) => [
    ...new Set(conflicts.flatMap(({ worktrees: sides }) => sides.map(({ root }) => root))),
  ];

  // Nothing records that a folder was removed, by whatever tool. Only the folders that hold a
  // conflicting worktree are watched, and the system reports a change there without polling.
  const watchFolder = Effect.fnUntraced(function* (folder: string) {
    const ready = yield* Deferred.make<void>();
    const someWorktreeIsGone = SubscriptionRef.get(state).pipe(
      Effect.map(({ conflicts }) => conflictingRoots(conflicts)),
      Effect.map((roots) => roots.filter((root) => path.dirname(root) === folder)),
      Effect.flatMap((roots) => Effect.forEach(roots, isCheckout)),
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
    const folders = new Set(conflictingRoots(conflicts).map(path.dirname));
    for (const [folder] of watches) {
      if (!folders.has(folder)) yield* FiberMap.remove(watches, folder);
    }
    for (const folder of folders) {
      yield* FiberMap.run(watches, folder, watchFolder(folder), { onlyIfMissing: true });
    }
  });

  /** What Git found is kept by the commits it depends on; what it could not read is not. */
  const remember = Effect.fnUntraced(function* <A extends string | object | null>(
    known: Map<string, A>,
    commits: ReadonlyArray<string>,
    read: Effect.Effect<A | VcsDriver.VcsConflictsUnavailable>,
  ) {
    const key = commits.join(" ");
    const before = known.get(key);
    if (before !== undefined) return before;
    const found = yield* read;
    if (Predicate.isTagged(found, "Unavailable")) return undefined;
    known.set(key, found);
    return found;
  });

  /**
   * Whether two branches changed anything in common since they parted. For a pair without a default
   * branch to tell what is whose; it takes Git calls, so it runs with the check and not the pass.
   */
  const meetSinceParting = Effect.fnUntraced(function* (
    { git, root: cwd }: Comparable,
    { a, b }: BranchPair,
  ) {
    const heads = a.head < b.head ? ([a.head, b.head] as const) : ([b.head, a.head] as const);
    const base =
      a.head === b.head
        ? a.head
        : yield* remember(sharedCommits, heads, git.readSharedCommit({ cwd, heads }));
    if (base == null) return true;
    const [sinceA, sinceB] = yield* Effect.forEach([a, b], ({ commit }) =>
      remember(changesSince, [base, commit], git.readChangesSince({ cwd, base, commit })),
    );
    return sinceA === undefined || sinceB === undefined || branchChangesMeet(sinceA, sinceB);
  });

  const check = Effect.fn("WorktreeConflictReactor.check")(function* (
    id: string,
    input: string,
    worktree: Comparable,
    branchPair: BranchPair,
    origin: LocatedFork | undefined,
  ) {
    const merges =
      origin !== undefined ||
      (branchPair.a.own !== null && branchPair.b.own !== null) ||
      (yield* meetSinceParting(worktree, branchPair));
    const result: VcsDriver.VcsConflictCheck = merges
      ? yield* worktree.git.checkBranchConflicts({
          cwd: worktree.root,
          ...branchPair,
          ...(origin === undefined ? {} : { forkPointRef: yield* forkPointRef(origin) }),
        })
      : { _tag: "Clean" };
    if (result._tag === "Unavailable") {
      yield* Effect.logWarning("Worktrees could not be checked for conflicts", result);
    }
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const pair = pairs.get(id);
    if (pair?.input !== input) return;
    pairs.set(id, {
      ...pair,
      merges,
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
    const tookPlaceOf = (other: Pair) =>
      other.answer._tag === "OverLimit" && other.worktrees[0].repository === worktree.repository;
    if (!merges && [...pairs.values()].some(tookPlaceOf)) yield* wake;
  });

  const folderOf = (cwd: string) => checkouts.get(cwd)?.folder ?? cwd;
  const forkPointRef = ({ scopeId }: ProjectionStore.ForkOrigin) =>
    CheckpointService.forkPointCheckpointRef(scopeId).pipe(
      Effect.provideService(Digest.Digest, digest),
    );

  /** The forks whose files came from a folder that is known, by their own folder. */
  const locateForks = Effect.fnUntraced(
    function* (
      { git, root }: Comparable,
      repository: string,
      forks: ReadonlyArray<ProjectionStore.ForkOrigin>,
    ) {
      const keyOf = ({ scopeId }: ProjectionStore.ForkOrigin) => `${scopeId}\n${repository}`;
      const unknown = forks.filter((fork) => !captureFolders.has(keyOf(fork)));
      if (unknown.length > 0) {
        const refs = yield* Effect.forEach(unknown, forkPointRef);
        const folders = yield* git.readCaptureFolders({ cwd: root, checkpointRefs: refs });
        for (const [index, fork] of unknown.entries()) {
          captureFolders.set(keyOf(fork), folders.get(refs[index]!) ?? null);
        }
      }
      return new Map(
        forks.flatMap((fork) => {
          const source = captureFolders.get(keyOf(fork));
          return source == null
            ? []
            : [[folderOf(fork.cwd), { ...fork, sourceCwd: folderOf(source) }] as const];
        }),
      );
    },
    // Without them, what a fork inherited may show as a conflict, but none is hidden.
    Effect.catch((cause) =>
      Effect.logWarning("Forks are compared without the files they started from", cause).pipe(
        Effect.as(new Map<string, LocatedFork>()),
      ),
    ),
  );

  const needMerge = Effect.fnUntraced(function* ({ worktree, changes: a }: Readable, b: Changes) {
    if (branchChangesMeet(a, b)) return true;
    const [from = "", to = ""] = [a.own?.base, b.own?.base].toSorted();
    if (from === to) return false;
    const between = yield* remember(
      renames,
      [from, to],
      worktree.git.readRenames({ cwd: worktree.root, from, to }),
    );
    return between === undefined || branchChangesMeet(a, b, between);
  });

  const compare = Effect.fnUntraced(function* (
    repository: string,
    group: ReadonlyArray<Worktree>,
    forks: ReadonlyArray<ProjectionStore.ForkOrigin>,
  ) {
    const uncompared: Array<readonly [Worktree, Reason]> = [];
    const captured: Array<Comparable> = [];
    for (const worktree of group.toSorted((a, b) =>
      a.capturedAt < b.capturedAt ? 1 : a.capturedAt > b.capturedAt ? -1 : 0,
    )) {
      const { snapshot } = worktree;
      if (typeof snapshot === "string") uncompared.push([worktree, snapshot]);
      else if (captured.length === MAX_COMPARED_WORKTREES) uncompared.push([worktree, "limit"]);
      else captured.push({ ...worktree, ...snapshot });
    }
    const snapshotOf = ({ ref, capturedAt }: Comparable) => `${ref} ${capturedAt}`;
    // What failed is tried again only when something in the repository is new.
    const isNew = captured.some(
      (worktree) => branches.get(worktree.folder)?.snapshot !== snapshotOf(worktree),
    );
    const read = yield* Effect.forEach(
      captured.some((worktree) => countPeers(worktree, captured) > 0) ? captured : [],
      Effect.fnUntraced(function* (worktree) {
        const { root, folder, ref, git } = worktree;
        const snapshot = snapshotOf(worktree);
        const known = branches.get(folder);
        if (known?.snapshot === snapshot && (known.changes._tag === "BranchChanges" || !isNew)) {
          return { worktree, changes: known.changes };
        }
        const changes = yield* git.readBranchChanges({ cwd: root, checkpointRef: ref });
        branches.set(folder, { snapshot, changes });
        return { worktree, changes };
      }),
      { concurrency: CONCURRENT_CHECKS },
    );
    const readable: Array<Readable> = [];
    for (const { worktree, changes } of read) {
      if (changes._tag === "BranchChanges") readable.push({ worktree, changes });
      else
        uncompared.push([worktree, changes.reason === "git-too-old" ? changes.reason : "failed"]);
    }

    const origins =
      readable.length < 2 || forks.length === 0
        ? new Map<string, LocatedFork>()
        : yield* locateForks(readable[0]!.worktree, repository, forks);
    const candidates = readable.flatMap((older, index) =>
      // Newest first, so the limit leaves out the pairs that have been idle longest.
      readable.slice(0, index).flatMap((newer) => {
        if (newer.worktree.root === older.worktree.root) return [];
        const [a, b] =
          newer.worktree.folder < older.worktree.folder ? [newer, older] : [older, newer];
        const id = `${a.worktree.folder}\n${b.worktree.folder}`;
        const origin = sharedForkOrigin(origins, a.worktree.folder, b.worktree.folder);
        const input = [a, b]
          .flatMap(({ changes }) => [changes.commit, changes.own?.base])
          .concat(origin?.scopeId)
          .join(" ");
        return [{ id, a, b, origin, input }];
      }),
    );
    const needsMerge = yield* Effect.forEach(
      candidates,
      ({ id, a, b, origin, input }) =>
        // A fork can undo what it inherited, which is no change of its branch.
        origin !== undefined || pairs.get(id)?.input === input
          ? Effect.succeed(true)
          : needMerge(a, b.changes),
      { concurrency: CONCURRENT_CHECKS },
    );

    const starts = new Map<string, Effect.Effect<void>>();
    const obsolete: Array<string> = [];
    let mergeCount = 0;
    // Without a wait in between, or the answer of a check that ends meanwhile is lost.
    for (const [index, { id, a, b, origin, input }] of candidates.entries()) {
      const known = pairs.get(id);
      const merges = known?.input === input ? known.merges : needsMerge[index]!;
      if (merges) mergeCount += 1;
      const pair = { worktrees: [a.worktree, b.worktree] as const, input, merges };
      if (merges && mergeCount > MAX_MERGED_PAIRS) {
        pairs.set(id, { ...pair, answer: { _tag: "OverLimit" } });
        obsolete.push(id);
        continue;
      }
      const retry =
        known?.answer._tag === "OverLimit" || (known?.answer._tag === "Failed" && isNew);
      if (known?.input === input && !retry) {
        pairs.set(id, { ...pair, answer: known.answer });
        continue;
      }
      if (!merges) {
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
    for (const id of obsolete) yield* FiberMap.remove(checks, id);
    // Replaces the check that still runs on a worktree's older files.
    for (const [id, start] of starts) {
      yield* FiberMap.run(checks, id, checkSlots.withPermit(withoutParentSpan(start)));
    }

    // Both sides miss the comparison, so both say so.
    const comparable = read.length === 0 ? captured : readable.map(({ worktree }) => worktree);
    const missing = [...Map.groupBy(uncompared, ([, reason]) => reason)].map(
      ([reason, peers]) => [reason, peers.map(([worktree]) => worktree)] as const,
    );
    const found = [
      ...uncompared.map(([worktree, reason]): Gap => [
        worktree,
        reason,
        countPeers(worktree, group),
      ]),
      ...comparable.flatMap((worktree) =>
        missing.map(([reason, peers]): Gap => [worktree, reason, countPeers(worktree, peers)]),
      ),
    ];
    return {
      seen: candidates.map(({ id }) => id),
      gaps: found.filter(
        (gap, index) =>
          gap[2] > 0 &&
          !found.some(
            (other, before) => tellsAll(other, gap) && (before < index || !tellsAll(gap, other)),
          ),
      ),
    };
  });

  const forgetUnused = ({ checkouts: live, forkOrigins }: ProjectionStore.LiveCheckouts) => {
    const folders = new Set(live.map(({ cwd }) => cwd));
    for (const cwd of checkouts.keys()) if (!folders.has(cwd)) checkouts.delete(cwd);
    for (const folder of branches.keys()) if (!worktrees.has(folder)) branches.delete(folder);
    const commits = new Set<string | undefined>(
      [...branches.values()].flatMap(({ changes }) =>
        changes._tag === "BranchChanges" ? [changes.commit, changes.head, changes.own?.base] : [],
      ),
    );
    for (const known of [renames, sharedCommits]) {
      for (const key of known.keys()) {
        if (!key.split(" ").every((commit) => commits.has(commit))) known.delete(key);
      }
    }
    const bases = new Set<string | null | undefined>([...commits, ...sharedCommits.values()]);
    for (const key of changesSince.keys()) {
      const [base, commit] = key.split(" ");
      if (!bases.has(base) || !commits.has(commit)) changesSince.delete(key);
    }
    const forks = new Set<string>(forkOrigins.map(({ scopeId }) => scopeId));
    for (const key of captureFolders.keys()) {
      if (!forks.has(key.slice(0, key.indexOf("\n")))) captureFolders.delete(key);
    }
  };

  const pass = Effect.fn("WorktreeConflictReactor.pass")(
    function* () {
      const live = yield* projections.getLiveCheckouts(WORKTREE_CONFLICT_MAX_THREADS);
      const located = (yield* Effect.forEach(live.checkouts, locate, { concurrency: 8 })).filter(
        (found) => found !== undefined,
      );
      const holds = (outer: (typeof located)[number], inner: (typeof located)[number]) =>
        outer.root === inner.root &&
        (outer.folder === inner.folder || inner.folder.startsWith(outer.folder + path.sep));
      // Projects can name one folder by different links, or open a folder inside another's. A newer
      // snapshot of the outer one holds the inner one's files too.
      const groups: Array<[(typeof located)[number], ...typeof located]> = [];
      for (const next of located.toSorted((a, b) =>
        (b.live.capturedAt ?? "").localeCompare(a.live.capturedAt ?? ""),
      )) {
        const covering = groups.find(([newest]) => holds(newest, next));
        if (covering === undefined) groups.push([next]);
        else covering.push(next);
      }
      const current = new Map(
        groups.flatMap((group) => {
          const [{ live: newest, root, folder, repository, git }] = group;
          const inUse = ({ live: { threadCount } }: (typeof located)[number]) => threadCount > 0;
          // It concerns those who work around it too, also when nobody works in the folder now.
          const around = located.filter(
            (other) => !group.includes(other) && holds(other, group[0]),
          );
          const places = [...group, ...around].filter(inUse).map((place) => place.live);
          if (places.length === 0) return [];
          const worktree: Worktree = {
            root,
            folder,
            repository,
            described: {
              folders: [...new Set(places.flatMap((place) => place.folders))],
              threadIds: [...new Set(places.flatMap(({ threadIds }) => threadIds))].slice(
                0,
                WORKTREE_CONFLICT_MAX_THREADS,
              ),
              threadCount: places.reduce((count, place) => count + place.threadCount, 0),
            },
            capturedAt: newest.capturedAt ?? "",
            snapshot:
              git === null
                ? "failed"
                : newest.ref === null
                  ? "not-captured"
                  : { ref: newest.ref, git },
          };
          return [[folder, worktree] as const];
        }),
      );

      const compared = yield* Effect.forEach(
        Map.groupBy(current.values(), ({ repository }) => repository),
        ([repository, group]) =>
          repository === null
            ? // Nobody can say how many peers these have.
              Effect.succeed({
                seen: [],
                gaps: group.map((worktree): Gap => [worktree, "failed", 0]),
              })
            : compare(repository, group, live.forkOrigins),
        { concurrency: CONCURRENT_CHECKS },
      );
      const seen = new Set(compared.flatMap((repository) => repository.seen));
      for (const id of pairs.keys()) {
        if (seen.has(id)) continue;
        pairs.delete(id);
        yield* FiberMap.remove(checks, id);
      }
      worktrees = current;
      gaps = compared.flatMap((repository) => repository.gaps);
      passed = true;
      yield* publish;
      forgetUnused(live);
    },
    Effect.provideService(VcsProcess.BackgroundGitWork, true),
  );

  // What was found before is no longer the current state.
  const loseTrack = Effect.suspend(() => {
    passed = false;
    return publish;
  });
  let waiting = false;
  const worker = yield* makeDrainableWorker(() =>
    Effect.sleep(DEBOUNCE).pipe(
      Effect.andThen(
        Effect.sync(() => {
          waiting = false;
        }),
      ),
      Effect.andThen(
        Effect.suspend(pass).pipe(
          Effect.retry({ schedule: Schedule.exponential("1 second"), times: PASS_RETRIES }),
        ),
      ),
      Effect.tapCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.void : loseTrack)),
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
          Effect.logError("Worktree conflicts are no longer updated", cause).pipe(
            Effect.andThen(loseTrack),
          ),
        ),
      ),
    );
    yield* forkParked(wake);
  });

  const readWorktree: WorktreeConflictReactor["Service"]["readWorktree"] = Effect.fn(
    "WorktreeConflictReactor.readWorktree",
  )(function* (cwd) {
    const known = new Set(
      [...worktrees.values()].flatMap(({ described, folder }) =>
        described.folders.includes(cwd) ? [folder] : [],
      ),
    );
    return only(yield* SubscriptionRef.get(state), known.size > 0, ({ worktrees: sides }) =>
      sides.some(({ folder }) => known.has(folder)),
    );
  });

  const readRepositories: WorktreeConflictReactor["Service"]["readRepositories"] = Effect.fn(
    "WorktreeConflictReactor.readRepositories",
  )(function* (folders) {
    const found = yield* Effect.forEach(
      folders,
      Effect.fnUntraced(function* (folder) {
        const checkout = yield* findCheckout(folder);
        if (checkout !== null) return [checkout.repository];
        return (yield* isInCheckout(folder)) ? [null] : [];
      }),
      { concurrency: 8 },
    );
    const known = new Set(found.flat());
    return only(
      yield* SubscriptionRef.get(state),
      known.size > 0 && !known.has(null),
      ({ worktrees: sides }) =>
        sides.some(({ repository }) => repository !== null && known.has(repository)),
    );
  });

  return WorktreeConflictReactor.of({
    start,
    drain: worker.drain.pipe(Effect.andThen(FiberMap.awaitEmpty(checks))),
    events: SubscriptionRef.changes(state).pipe(
      // A slow reader gets one difference from what it has, not every step.
      Stream.buffer({ capacity: 1, strategy: "sliding" }),
      Stream.mapAccum(
        (): RadarState | null => null,
        (sent, next) => [next, worktreeConflictEvents(sent, next)] as const,
      ),
    ),
    readWorktree,
    readRepositories,
  });
});

export const layer = Layer.effect(WorktreeConflictReactor, make);
