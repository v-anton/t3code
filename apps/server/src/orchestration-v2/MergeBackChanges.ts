import type { CommandId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2MergeBackChanges } from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import { parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "../checkpointing/Diffs.ts";
import type { VcsConflictCheck } from "../vcs/VcsDriver.ts";
import {
  forkPointCheckpointRef,
  mergeBackCheckpointRefs,
  ROOT_CHECKPOINT_SCOPE_NAME,
} from "./CheckpointService.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

type Changes = OrchestrationV2MergeBackChanges;
export type CarriedChanges = Extract<Changes, { readonly status: "carried" }>;
type Merge = CarriedChanges["merge"];
type UnavailableReason = Extract<Changes, { readonly status: "unavailable" }>["reason"];

// Every client of the target thread loads the stored list.
const MAX_STORED_CONFLICTS_BYTES = 2_000;
// Smallest first, so a large merge-back does not spawn a Git process per file of it.
const MAX_PATCHED_FILES = 200;
const PATCH_CONCURRENCY = 6;

const UNKNOWN_MERGE_REASONS = {
  "git-too-old": "git_too_old",
  "objects-missing": "objects_missing",
  "no-common-ancestor": "no_common_ancestor",
  "no-commits": "no_commits",
  timeout: "timeout",
  other: "failed",
} as const satisfies Record<
  Extract<VcsConflictCheck, { readonly _tag: "Unavailable" }>["reason"],
  string
>;

const unavailable = (reason: UnavailableReason) =>
  ({ status: "unavailable", reason }) satisfies Changes;

const UNAVAILABLE_TEXT = {
  several_repositories: "it works in several repositories, which a merge-back cannot carry",
  no_longer_isolated: "it started in a worktree of its own and now shares this thread's folder",
  not_saved:
    "the files it started from, or the ones it ended with, are not saved in this thread's repository",
  failed: "Git could not read them",
} as const satisfies Record<UnavailableReason, string>;

const UNKNOWN_MERGE_TEXT = {
  no_target_checkpoint: "this thread has no saved files to compare with",
  git_too_old: "the installed Git is too old to check",
  objects_missing: "Git could not find some of the saved files",
  no_common_ancestor: "the two share no history",
  no_commits: "the repository had no commits yet",
  timeout: "the check took too long",
  failed: "the check failed",
} as const satisfies Record<Extract<Merge, { readonly status: "unknown" }>["reason"], string>;

const jsonBytes = (text: string) => Buffer.byteLength(JSON.stringify(text));

// A name is another agent's text. The escaped slash keeps it from reading as a command.
const quoteName = (name: string) => JSON.stringify(name).replace(/(?<=\s)\//gu, "\\/");

/** Leading names whose JSON fits. */
function fitNames(names: ReadonlyArray<string>, maxBytes: number) {
  let bytes = 0;
  const cut = names.findIndex((name) => (bytes += jsonBytes(name) + 2) > maxBytes);
  return cut === -1 ? names : names.slice(0, cut);
}

function listNames(names: ReadonlyArray<string>, count: number, maxBytes: number) {
  const shown = fitNames(names, maxBytes);
  if (shown.length === 0) return `${count} ${count === 1 ? "file" : "files"}`;
  return `${shown.join(", ")}${count > shown.length ? ` and ${count - shown.length} more` : ""}`;
}

function describeMerge(merge: Merge, maxNameBytes: number): string {
  if (merge.status === "unknown") {
    return `Whether it would merge into this thread's files without conflicts is not known: ${UNKNOWN_MERGE_TEXT[merge.reason]}.`;
  }
  const saved =
    merge.targetTurn === 0 ? "before its first turn" : `after its turn ${merge.targetTurn}`;
  const outcome =
    merge.status === "clean"
      ? "would merge without conflicts"
      : merge.pathCount === 0
        ? "would conflict, in files Git does not name"
        : `would conflict in ${listNames(merge.paths.map(quoteName), merge.pathCount, maxNameBytes)}`;
  return `Compared with this thread's files as saved ${saved}, the fork ${outcome}. Files edited here since then were not compared.`;
}

/** Which turns of the fork a merge-back leaves out; empty when it covers them all. */
export function describeLaterTurns({ laterTurns }: Pick<CarriedChanges, "laterTurns">): string {
  if (laterTurns === 0) return "";
  return `${laterTurns} later ${laterTurns === 1 ? "turn is" : "turns are"} not included: by default a merge-back goes up to the last completed turn.`;
}

/** What the target's agent reads about the fork's file changes, whether or not a patch follows. */
export function describeMergeBackChanges(changes: Changes, maxNameBytes: number): string {
  switch (changes.status) {
    case "same_checkout":
      return "The fork works in this thread's folder, so its file changes are already here and there is no patch.";
    case "unchanged":
      return `Up to its turn ${changes.forkTurn}, the fork changed no files besides what this thread's commits already have. ${describeLaterTurns(changes)}`.trimEnd();
    case "unavailable":
      return `The fork's file changes are not included: ${UNAVAILABLE_TEXT[changes.reason]}.`;
    case "carried":
      return [
        `Up to its turn ${changes.forkTurn}, the fork changed ${changes.fileCount} ${changes.fileCount === 1 ? "file" : "files"}, not counting what this thread's commits already have. ${describeLaterTurns(changes)}`.trimEnd(),
        `Nothing was applied here. To read any of it, run \`git diff ${changes.fromRef} ${changes.toRef}\` here, with \`-- ':/<path>'\` for one file.`,
        describeMerge(changes.merge, maxNameBytes),
      ].join("\n");
  }
}

function patchProblem(patch: string): string | null {
  // Lines from the files themselves start with a space, a sign or a backslash.
  if (/^(?:index .* |(?:new|deleted) file mode |(?:old|new) mode )160000$/mu.test(patch))
    return "nested repository";
  // Git's output is read as UTF-8, and a provider may run a command it finds inside a prompt.
  return patch === "" ||
    patch.includes("\uFFFD") ||
    /(?:^|\s)\/[A-Za-z0-9][^\s/]*(?:\s|$)/u.test(patch)
    ? "not shown exactly"
    : null;
}

export class MergeBackChanges extends Context.Service<
  MergeBackChanges,
  {
    /**
     * What a fork's turns changed since its fork point, up to `runId`, and whether that merges into
     * the target's latest saved files. Keeps both ends as refs of the target. Never fails: a fork
     * whose changes cannot be read still merges its conversation back.
     */
    readonly prepare: (input: {
      readonly commandId: CommandId;
      readonly runId: RunId;
      readonly forkTurn: number;
      /** The fork's turns after that one, finished or not. */
      readonly laterTurns: number;
      /** The target's run the fork was made after, if any. */
      readonly forkedAfterRunId: RunId | undefined;
      readonly source: { readonly threadId: ThreadId; readonly cwd: string };
      readonly target: { readonly threadId: ThreadId; readonly cwd: string };
    }) => Effect.Effect<Changes>;
    /** Drops the refs `prepare` made for a merge-back that did not happen. */
    readonly discard: (input: {
      readonly cwd: string;
      readonly changes: Changes;
    }) => Effect.Effect<void>;
    /**
     * The patch of the carried files that fit, exact enough to apply, after the names of those left
     * out. Its JSON stays within `maxBytes`.
     */
    readonly readPatch: (input: {
      readonly cwd: string;
      readonly changes: CarriedChanges;
      readonly maxBytes: number;
    }) => Effect.Effect<string>;
  }
>()("t3/orchestration-v2/MergeBackChanges") {}

const make = Effect.gen(function* () {
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;

  const discard: MergeBackChanges["Service"]["discard"] = Effect.fn("MergeBackChanges.discard")(
    function* ({ cwd, changes }) {
      if (changes.status !== "carried") return;
      yield* checkpointStore
        .deleteCheckpointRefs({ cwd, checkpointRefs: [changes.fromRef, changes.toRef] })
        .pipe(Effect.ignore({ log: "Warn" }));
    },
  );

  const prepare: MergeBackChanges["Service"]["prepare"] = Effect.fn("MergeBackChanges.prepare")(
    function* ({ commandId, runId, forkTurn, laterTurns, forkedAfterRunId, source, target }) {
      const { cwd } = target;
      const rootScopeId = (threadId: ThreadId) =>
        ids.allocate.checkpointScope({ threadId, name: ROOT_CHECKPOINT_SCOPE_NAME });
      const forkPoint = yield* forkPointCheckpointRef(yield* rootScopeId(source.threadId));
      if (path.resolve(source.cwd) === path.resolve(cwd)) {
        // A fork that had its own worktree left its files there: moving a thread brings none along.
        const wasIsolated = yield* checkpointStore
          .hasCheckpointRef({ cwd, checkpointRef: forkPoint })
          .pipe(Effect.orElseSucceed(() => false));
        return wasIsolated
          ? unavailable("no_longer_isolated")
          : ({ status: "same_checkout" } satisfies Changes);
      }
      const [fork, into] = yield* Effect.all([
        projectionStore.getCheckpointContext(source.threadId),
        projectionStore.getCheckpointContext(target.threadId),
      ]);
      if (fork.checkpointScopes.some((scope) => typeof scope.repositoryPath === "string")) {
        return unavailable("several_repositories");
      }
      const targetScopeId = yield* rootScopeId(target.threadId);
      const saved = fork.checkpoints.find((candidate) => candidate.runId === runId);
      if (saved?.status !== "ready") return unavailable("not_saved");
      for (const checkpointRef of [forkPoint, saved.ref]) {
        if (!(yield* checkpointStore.hasCheckpointRef({ cwd, checkpointRef }))) {
          return unavailable("not_saved");
        }
      }

      const files = yield* CheckpointStore.readAuthoredFiles(checkpointStore, {
        cwd,
        fromCheckpointRef: forkPoint,
        toCheckpointRef: saved.ref,
        ignoreWhitespace: false,
        startsAtFrom: true,
        // The fork may have taken in the target's commits since; those are no news to it.
        exceptHead: true,
      });
      if (files.length === 0) {
        return { status: "unchanged", forkTurn, laterTurns } satisfies Changes;
      }

      const latest = into.checkpoints
        .filter((candidate) => candidate.scopeId === targetScopeId && candidate.status === "ready")
        .toSorted((left, right) => right.ordinalWithinScope - left.ordinalWithinScope)[0];
      // A target rewound to before the fork point no longer holds the files the fork started from.
      const rewound = into.runs.some(
        (run) => run.id === forkedAfterRunId && run.status === "rolled_back",
      );
      const check: VcsConflictCheck | undefined =
        latest &&
        (yield* checkpointStore.checkConflicts({
          cwd,
          a: { checkpointRef: latest.ref, ...(rewound ? {} : { forkPointRef: forkPoint }) },
          b: { checkpointRef: saved.ref, forkPointRef: forkPoint },
        }));
      const merge = ((): Merge => {
        if (latest === undefined || check === undefined) {
          return { status: "unknown", reason: "no_target_checkpoint" };
        }
        const targetTurn = latest.ordinalWithinScope;
        switch (check._tag) {
          case "Clean":
            return { status: "clean", targetTurn };
          case "Conflicts":
            return {
              status: "conflicts",
              targetTurn,
              paths: fitNames(check.paths, MAX_STORED_CONFLICTS_BYTES),
              pathCount: check.paths.length,
            };
          case "Unavailable":
            return { status: "unknown", reason: UNKNOWN_MERGE_REASONS[check.reason] };
        }
      })();

      // A run is in the name too: a retry after a crash may merge back a later one.
      const { fromRef, toRef } = yield* mergeBackCheckpointRefs(
        targetScopeId,
        `${commandId}\n${runId}`,
      );
      const changes: Changes = {
        status: "carried",
        forkTurn,
        laterTurns,
        fromRef,
        toRef,
        fileCount: files.length,
        merge,
      };
      const kept = yield* checkpointStore
        .copyCheckpointRef({
          cwd,
          fromCheckpointRef: saved.ref,
          toCheckpointRef: toRef,
          // It is compared as saved; what the folder has checked out does not matter.
          ignoreSubmodules: true,
        })
        .pipe(
          // Whose change is whose is only certain now: a deleted fork takes its history along.
          Effect.tap(() =>
            checkpointStore.writeDiffBase({
              cwd,
              fromCheckpointRef: forkPoint,
              toCheckpointRef: saved.ref,
              paths: new Set(files.flatMap((file) => [file.path, file.previousPath ?? file.path])),
              baseRef: fromRef,
            }),
          ),
          Effect.onError(() => discard({ cwd, changes })),
        );
      if (kept) return changes;
      yield* discard({ cwd, changes });
      return unavailable("not_saved");
    },
    Effect.provideService(Digest.Digest, digest),
    Effect.catch((cause) =>
      Effect.logWarning("merge-back file changes could not be read", { cause }).pipe(
        Effect.as(unavailable("failed")),
      ),
    ),
  );

  const readPatch: MergeBackChanges["Service"]["readPatch"] = Effect.fn(
    "MergeBackChanges.readPatch",
  )(
    function* ({ cwd, changes, maxBytes }) {
      const comparison = {
        cwd,
        fromCheckpointRef: changes.fromRef,
        toCheckpointRef: changes.toRef,
        ignoreWhitespace: false,
        startsAtFrom: true,
      };
      const files = parseTurnDiffFilesFromNumstat(
        yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }),
      );
      const paths = new Set(files.map((file) => file.path));
      const lines = (file: TurnDiffFileSummary) => file.additions + file.deletions;
      const candidates = files
        // Every changed line takes at least two bytes, so a file longer than that cannot fit.
        .filter((file) => file.binary !== true && lines(file) * 2 <= maxBytes)
        .toSorted((left, right) => lines(left) - lines(right))
        .slice(0, MAX_PATCHED_FILES);
      const read = yield* Effect.forEach(
        candidates,
        (file) =>
          checkpointStore
            .diffCheckpoints({
              ...comparison,
              // A copy's source is a changed file of its own; named here, its patch would repeat.
              filePaths:
                file.previousPath === undefined || paths.has(file.previousPath)
                  ? [file.path]
                  : [file.previousPath, file.path],
              maxOutputBytes: maxBytes + 1,
            })
            .pipe(Effect.map((patch) => ({ file, patch }))),
        { concurrency: PATCH_CONCURRENCY },
      );

      const namesBytes = Math.floor(maxBytes / 4);
      let remaining = maxBytes - namesBytes;
      const patches = new Map<TurnDiffFileSummary, string>();
      const problems = new Map<TurnDiffFileSummary, string>();
      for (const { file, patch } of read) {
        if (jsonBytes(patch) > remaining) continue;
        const problem = patchProblem(patch);
        if (problem !== null) {
          problems.set(file, problem);
          continue;
        }
        patches.set(file, patch);
        remaining -= jsonBytes(patch);
      }
      const omitted = files
        .filter((file) => !patches.has(file))
        .map((file) => {
          const reason = file.binary ? "binary" : (problems.get(file) ?? "did not fit");
          const name =
            file.previousPath === undefined
              ? quoteName(file.path)
              : `${quoteName(file.previousPath)} -> ${quoteName(file.path)}`;
          return `${name} (${reason})`;
        });
      return [
        ...(omitted.length === 0
          ? []
          : [`Left out of this patch: ${listNames(omitted, omitted.length, namesBytes - 64)}.\n`]),
        ...files.flatMap((file) => patches.get(file) ?? []),
      ].join("");
    },
    Effect.catch((cause) =>
      Effect.logWarning("merge-back patch could not be read", { cause }).pipe(
        Effect.as("The patch could not be read."),
      ),
    ),
  );

  return MergeBackChanges.of({ prepare, discard, readPatch });
});

export const layer = Layer.effect(MergeBackChanges, make);
