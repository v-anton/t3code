import type { CheckpointRef, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2RunStatus } from "@t3tools/contracts/orchestrationV2";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  OrchestrationGetTurnDiffResult,
  type OrchestrationGetFullThreadDiffInput,
  type OrchestrationGetFullThreadDiffResult,
  type OrchestrationGetTurnDiffInput,
  type OrchestrationGetTurnDiffResult as OrchestrationGetTurnDiffResultType,
  type ThreadTurnRepositoryDiff,
} from "@t3tools/contracts/checkpointDiff";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { CHECKPOINT_DIFF_MAX_OUTPUT_BYTES } from "../vcs/VcsDriver.ts";
import {
  checkpointRefForScopeOrdinal,
  nestedScopePaths,
} from "../orchestration-v2/CheckpointService.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  CheckpointDiffResultInvalidError,
  CheckpointPathsUnmatchedError,
  CheckpointRefUnavailableError,
  CheckpointThreadNotFoundError,
  CheckpointTurnRangeUnavailableError,
  CheckpointTurnUnreadableError,
  CheckpointWorkspacePathMissingError,
  type CheckpointAuthoredDiffError,
  type CheckpointDiffOperation,
  type CheckpointServiceError,
} from "./Errors.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { collapseBinaryFormatPatches } from "../vcs/binaryFormatDiff.ts";
import { isGitImport, parseTurnDiffFilesFromNumstat, type TurnDiffFileSummary } from "./Diffs.ts";

// Windows limits a command line to 32,767 characters. Leave room for the rest of git's arguments.
const MAX_PATHSPEC_CHARS = 24_000;
const REPOSITORY_DIFF_CONCURRENCY = 6;
const UNMATCHED_PATH_SAMPLE = 20;
const TRUNCATED_MARKER_BYTES = Buffer.byteLength(CHECKPOINT_DIFF_TRUNCATED_MARKER);

function batchFilePaths(files: ReadonlyArray<TurnDiffFileSummary>) {
  const batches: string[][] = [];
  let batch: string[] = [];
  let length = 0;
  for (const file of files) {
    const paths = file.previousPath === undefined ? [file.path] : [file.previousPath, file.path];
    const size = paths.reduce((total, path) => total + path.length + 16, 0);
    if (batch.length > 0 && length + size > MAX_PATHSPEC_CHARS) {
      batches.push(batch);
      batch = [];
      length = 0;
    }
    batch.push(...paths);
    length += size;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

/** `uncaptured`: ended without a checkpoint. A turn that just ended can still get one. */
export interface ThreadTurn {
  readonly turn: number;
  readonly status: "ready" | "missing" | "error" | "running" | "uncaptured";
}

// Settled runs capture a checkpoint (RunExecutionService), so they are turns with a diff.
const SETTLED_RUN_STATUSES: ReadonlySet<OrchestrationV2RunStatus> = new Set([
  "completed",
  "interrupted",
  "cancelled",
  "failed",
]);

/** The turns a caller can name, oldest first: queued runs are not turns yet, and rewound ones are gone. */
function listThreadTurns(projection: ProjectionCheckpointContext): ReadonlyArray<ThreadTurn> {
  const statuses = new Map(
    projection.checkpoints.flatMap((checkpoint) =>
      checkpoint.appRunOrdinal === null || checkpoint.status === "stale"
        ? []
        : [[checkpoint.runId, checkpoint.status] as const],
    ),
  );
  // A thread folder outside Git records missing checkpoints, and its repositories still have diffs.
  const hasRepositories = projection.checkpointScopes.some(
    (scope) => typeof scope.repositoryPath === "string",
  );
  return projection.runs.flatMap((run) => {
    if (run.status === "queued" || run.status === "rolled_back") return [];
    const captured = statuses.get(run.id) ?? "uncaptured";
    return [
      {
        turn: run.ordinal,
        status: !SETTLED_RUN_STATUSES.has(run.status)
          ? "running"
          : captured === "missing" && hasRepositories
            ? "ready"
            : captured,
      },
    ];
  });
}

/** `1-3 ready, 4 running` */
export function describeThreadTurns(turns: ReadonlyArray<ThreadTurn>): string {
  const ranges: Array<{ readonly from: number; to: number; readonly status: string }> = [];
  for (const { turn, status } of turns) {
    const last = ranges.at(-1);
    if (last?.status === status && last.to === turn - 1) last.to = turn;
    else ranges.push({ from: turn, to: turn, status });
  }
  return ranges
    .map(({ from, to, status }) => `${from === to ? from : `${from}-${to}`} ${status}`)
    .join(", ");
}

export interface AuthoredRepositoryDiff {
  /** From the thread's folder, `/`-separated; empty for that folder itself. */
  readonly relativePath: string;
  readonly files: ReadonlyArray<TurnDiffFileSummary>;
  /** Changed files the budget left out of `files`. */
  readonly omittedFiles: number;
  readonly patch: string;
  /** Turns whose changes in this repository could not be read. */
  readonly unreadTurns: ReadonlyArray<number>;
}

export interface AuthoredThreadDiff {
  readonly turns: ReadonlyArray<ThreadTurn>;
  /** The first and last turn the diff covers. */
  readonly fromTurn: number;
  readonly toTurn: number;
  /** Part of a patch or of a file list was left out. */
  readonly truncated: boolean;
  /** Only repositories with a changed file. */
  readonly repositories: ReadonlyArray<AuthoredRepositoryDiff>;
}

export class CheckpointDiffQuery extends Context.Service<
  CheckpointDiffQuery,
  {
    /**
     * What a thread's turns changed themselves, whitespace included, for a reader with a budget.
     * Both turns are inclusive and default to all of them.
     */
    readonly getAuthoredDiff: (input: {
      readonly threadId: ThreadId;
      readonly fromTurn?: number | undefined;
      readonly toTurn?: number | undefined;
      /** Files or folders, relative to their repository. */
      readonly paths?: ReadonlyArray<string> | undefined;
      /** Bounds the file lists and the patches together. */
      readonly maxBytes: number;
    }) => Effect.Effect<AuthoredThreadDiff, CheckpointAuthoredDiffError>;

    readonly getTurnDiff: (
      input: OrchestrationGetTurnDiffInput,
    ) => Effect.Effect<OrchestrationGetTurnDiffResultType, CheckpointServiceError>;

    readonly getFullThreadDiff: (
      input: OrchestrationGetFullThreadDiffInput,
    ) => Effect.Effect<OrchestrationGetFullThreadDiffResult, CheckpointServiceError>;
  }
>()("t3/checkpointing/CheckpointDiffQuery") {}

const isTurnDiffResult = Schema.is(OrchestrationGetTurnDiffResult);

// Streaming decode drops an incomplete final UTF-8 character at the byte boundary.
const cutToBytes = (text: string, maxBytes: number) =>
  new TextDecoder().decode(Buffer.from(text).subarray(0, Math.max(0, maxBytes)), { stream: true });

/** The whole lines that fit, without the marker a process cut off at its limit leaves. */
function cutToLines(patch: string, maxBytes: number) {
  const cut = cutToBytes(patch.replace(CHECKPOINT_DIFF_TRUNCATED_MARKER, ""), maxBytes);
  return cut.slice(0, cut.lastIndexOf("\n") + 1);
}

/** Whether a changed file is one of `paths` or inside one. Git only ever sees the names it printed. */
function pathMatcher(paths: ReadonlyArray<string>) {
  const wanted = paths.map((entry) => entry.replace(/^(?:\.\/+)+/, "").replace(/\/+$/, ""));
  const matches = (name: string | undefined) =>
    name !== undefined &&
    wanted.some(
      (entry) => entry === "" || entry === "." || name === entry || name.startsWith(`${entry}/`),
    );
  return (file: TurnDiffFileSummary) =>
    wanted.length === 0 || matches(file.path) || matches(file.previousPath);
}

/** The leading files whose JSON fits, and the bytes it takes. */
function fitFileList(files: ReadonlyArray<TurnDiffFileSummary>, maxBytes: number) {
  let bytes = 0;
  for (const [index, file] of files.entries()) {
    const fileBytes = Buffer.byteLength(JSON.stringify(file)) + 1;
    if (bytes + fileBytes > maxBytes) return { files: files.slice(0, index), bytes };
    bytes += fileBytes;
  }
  return { files, bytes };
}

function buildTurnDiffResult(
  input: {
    readonly threadId: ThreadId;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
  },
  diff: string,
  repositories?: ReadonlyArray<ThreadTurnRepositoryDiff>,
): OrchestrationGetTurnDiffResultType {
  return {
    threadId: input.threadId,
    fromTurnCount: input.fromTurnCount,
    toTurnCount: input.toTurnCount,
    diff,
    ...(repositories === undefined ? {} : { repositories }),
  };
}

type ContextCheckpoint = ProjectionCheckpointContext["checkpoints"][number];

/**
 * A repository's checkpoints for a turn range. Only turns that changed it are recorded, each with
 * the baseline before it, so the range runs from its first record to its last turn checkpoint
 * inside the range. None when no turn in the range changed it.
 */
function repositoryDiffRange(
  checkpoints: ReadonlyArray<ContextCheckpoint>,
  range: { readonly fromTurnCount: number; readonly toTurnCount: number },
): { readonly from: ContextCheckpoint; readonly to: ContextCheckpoint } | undefined {
  const ready = checkpoints
    .filter(
      (checkpoint) =>
        checkpoint.status === "ready" &&
        checkpoint.ordinalWithinScope >= range.fromTurnCount &&
        checkpoint.ordinalWithinScope <= range.toTurnCount,
    )
    .toSorted((left, right) => left.ordinalWithinScope - right.ordinalWithinScope);
  const from = ready[0];
  const to = ready.findLast((checkpoint) => checkpoint.runId !== null);
  return from === undefined || to === undefined || from === to ? undefined : { from, to };
}

/** @public */
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const checkpointStore = yield* CheckpointStore.CheckpointStore;
  const digest = yield* Digest.Digest;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  interface Comparison {
    readonly cwd: string;
    readonly fromCheckpointRef: CheckpointRef;
    readonly toCheckpointRef: CheckpointRef;
    readonly fallbackFromToHead: false;
    readonly ignoreWhitespace: boolean;
    readonly excludePaths?: ReadonlyArray<string>;
  }

  // What a pull or rebase brought in is not the turn's work. Null keeps every changed file.
  const retainedFilePaths = Effect.fn("CheckpointDiffQuery.retainedFilePaths")(function* (
    comparison: Comparison,
  ) {
    const authoredPaths = yield* checkpointStore
      .listAuthoredPaths(comparison)
      .pipe(Effect.orElseSucceed(() => null));
    const files =
      authoredPaths === null
        ? []
        : yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
            Effect.map(parseTurnDiffFilesFromNumstat),
            Effect.orElseSucceed(() => []),
          );
    const retainedFiles = files.filter((file) => !isGitImport(file, authoredPaths));
    return retainedFiles.length === files.length ? null : retainedFiles;
  });

  // Unlike `retainedFilePaths`, fails when Git cannot tell the thread's changes from a pull's.
  const authoredFiles = Effect.fn("CheckpointDiffQuery.authoredFiles")(function* (
    comparison: Comparison,
  ) {
    const authoredPaths = yield* checkpointStore.listAuthoredPaths(comparison);
    const numstat = yield* checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" });
    return parseTurnDiffFilesFromNumstat(numstat).filter(
      (file) => !isGitImport(file, authoredPaths),
    );
  });

  // The patch of `files`, or of every change. Cut off, it runs past `maxBytes` by up to a character.
  const readPatch = Effect.fnUntraced(function* (
    comparison: Comparison,
    files: ReadonlyArray<TurnDiffFileSummary> | null,
    maxBytes: number,
  ) {
    let patch = "";
    let remainingBytes = maxBytes;
    for (const filePaths of files === null ? [undefined] : batchFilePaths(files)) {
      const rawPatch = yield* checkpointStore
        .diffCheckpoints({
          ...comparison,
          ...(filePaths === undefined ? {} : { filePaths }),
          // One extra byte distinguishes an exact fit from a truncated patch.
          maxOutputBytes: remainingBytes + 1,
        })
        .pipe(Effect.withSpan("checkpoint.turnDiff.diffCheckpoints"));
      const batch = collapseBinaryFormatPatches(rawPatch);
      patch += batch;
      if (Buffer.byteLength(rawPatch) > remainingBytes) return { patch, truncated: true };
      remainingBytes -= Buffer.byteLength(batch);
    }
    return { patch, truncated: false };
  });

  // Selects retained paths before generating a patch, so imported bulk cannot exhaust the limit.
  const patchBetween = Effect.fn("CheckpointDiffQuery.patchBetween")(function* (
    comparison: Comparison,
    maxBytes: number,
  ) {
    const retainedFiles = yield* retainedFilePaths(comparison);
    const { patch, truncated } = yield* readPatch(comparison, retainedFiles, maxBytes);
    // Reserve marker space only on overflow, which may trim an earlier batch.
    return truncated
      ? cutToBytes(patch, maxBytes - TRUNCATED_MARKER_BYTES) + CHECKPOINT_DIFF_TRUNCATED_MARKER
      : patch;
  });

  // Each tracked repository's part of a turn range, and the turns there that no comparison covers.
  const trackedComparisons = (input: {
    readonly projection: ProjectionCheckpointContext;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
    readonly ignoreWhitespace: boolean;
    readonly nested: ReadonlyMap<string, ReadonlyArray<string>>;
  }) =>
    input.projection.checkpointScopes
      .filter((scope) => typeof scope.repositoryPath === "string")
      .map((scope) => {
        const checkpoints = input.projection.checkpoints.filter(
          (checkpoint) => checkpoint.scopeId === scope.id,
        );
        const range = repositoryDiffRange(checkpoints, input);
        const excludePaths = input.nested.get(scope.id);
        const comparison: Comparison | undefined =
          range === undefined
            ? undefined
            : {
                cwd: scope.cwd,
                fromCheckpointRef: range.from.ref,
                toCheckpointRef: range.to.ref,
                fallbackFromToHead: false,
                ignoreWhitespace: input.ignoreWhitespace,
                ...(excludePaths === undefined ? {} : { excludePaths }),
              };
        const recordedTurns = checkpoints.flatMap(({ ordinalWithinScope, runId, status }) =>
          runId !== null &&
          status !== "stale" &&
          ordinalWithinScope > input.fromTurnCount &&
          ordinalWithinScope <= input.toTurnCount
            ? [ordinalWithinScope]
            : [],
        );
        const uncoveredTurns = recordedTurns.filter(
          (turn) =>
            range === undefined ||
            turn <= range.from.ordinalWithinScope ||
            turn > range.to.ordinalWithinScope,
        );
        return { scope, comparison, recordedTurns, uncoveredTurns };
      });

  const relativeToThread = (threadCwd: string, cwd: string) =>
    path.relative(threadCwd, cwd).split(path.sep).join("/");

  // A numstat finds the few repositories a turn changed before any patch is built; their patches
  // share what the thread's own patch left. Once only the truncation marker would fit, none is
  // read: a marker-only section cannot be parsed and makes clients show the whole turn as raw
  // text. The last patch returned carries the marker when authored changes are left out.
  const repositoryDiffs = Effect.fn("CheckpointDiffQuery.repositoryDiffs")(function* (input: {
    readonly projection: ProjectionCheckpointContext;
    readonly threadCwd: string;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
    readonly ignoreWhitespace: boolean;
    readonly nested: ReadonlyMap<string, ReadonlyArray<string>>;
    readonly threadDiff: string;
  }) {
    let threadDiff = input.threadDiff;
    let remainingBytes = Math.max(
      0,
      CHECKPOINT_DIFF_MAX_OUTPUT_BYTES - Buffer.byteLength(threadDiff),
    );
    const repositories: Array<ThreadTurnRepositoryDiff> = [];
    if (
      remainingBytes <= TRUNCATED_MARKER_BYTES &&
      threadDiff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)
    ) {
      return { threadDiff, repositories };
    }
    const changed = yield* Effect.forEach(
      trackedComparisons(input),
      ({ scope, comparison }) => {
        if (comparison === undefined) return Effect.succeed([]);
        return checkpointStore.diffCheckpoints({ ...comparison, format: "numstat" }).pipe(
          Effect.map((numstat) => (numstat === "" ? [] : [{ scope, comparison }])),
          Effect.catch((cause) =>
            Effect.logWarning("checkpoint repository diff unavailable", {
              scopeId: scope.id,
              cause: String(cause),
            }).pipe(Effect.as([])),
          ),
        );
      },
      { concurrency: REPOSITORY_DIFF_CONCURRENCY },
    );
    for (const { scope, comparison } of changed.flat()) {
      if (remainingBytes <= TRUNCATED_MARKER_BYTES) {
        const last = repositories.at(-1);
        if ((last?.diff ?? threadDiff).endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER)) break;
        // A numstat that lists only what a pull brought in leaves nothing out.
        const retainedFiles = yield* retainedFilePaths(comparison);
        if (retainedFiles?.length === 0) continue;
        // Appended past the budget, as the marker-only section was, so nothing is re-encoded.
        if (last === undefined) {
          threadDiff += CHECKPOINT_DIFF_TRUNCATED_MARKER;
        } else {
          repositories[repositories.length - 1] = {
            ...last,
            diff: last.diff + CHECKPOINT_DIFF_TRUNCATED_MARKER,
          };
        }
        break;
      }
      const diff = yield* patchBetween(comparison, remainingBytes).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("checkpoint repository diff unavailable", {
            scopeId: scope.id,
            cause: String(cause),
          }).pipe(Effect.as("")),
        ),
      );
      if (diff === "") continue;
      remainingBytes = Math.max(0, remainingBytes - Buffer.byteLength(diff));
      repositories.push({
        name: scope.label ?? path.basename(scope.cwd),
        repositoryPath: scope.repositoryPath ?? scope.cwd,
        relativePath: relativeToThread(input.threadCwd, scope.cwd),
        diff,
      });
    }
    return { threadDiff, repositories };
  });

  const readContext = (operation: CheckpointDiffOperation, threadId: ThreadId) =>
    threads.getCheckpointContext(threadId).pipe(
      Effect.mapError((cause) => new CheckpointThreadNotFoundError({ operation, threadId, cause })),
      Effect.withSpan("checkpoint.turnDiff.lookupContext"),
    );

  // What to compare for a turn range, and the folders of the thread's tracked repositories.
  const resolveTurnRange = Effect.fn("CheckpointDiffQuery.resolveTurnRange")(function* (input: {
    readonly operation: CheckpointDiffOperation;
    readonly threadId: ThreadId;
    readonly projection: ProjectionCheckpointContext;
    readonly fromTurnCount: number;
    readonly toTurnCount: number;
    readonly ignoreWhitespace: boolean;
    /** Lets a range of several turns start at a baseline no turn ended with, as after a rewind. */
    readonly startsAtBaseline: boolean;
  }) {
    const { operation, projection } = input;
    const turnRunIds = new Set(
      projection.runs.filter((run) => SETTLED_RUN_STATUSES.has(run.status)).map((run) => run.id),
    );
    const hasRepositories = projection.checkpointScopes.some(
      (scope) => typeof scope.repositoryPath === "string",
    );
    // A thread folder that is not a Git repository records missing checkpoints; its turns still
    // exist, for the repositories inside it and as an empty patch while none of them changed.
    const turnCheckpoints = projection.checkpoints.filter(
      (checkpoint) =>
        (checkpoint.status === "ready" || checkpoint.status === "missing") &&
        checkpoint.appRunOrdinal !== null &&
        checkpoint.runId !== null &&
        turnRunIds.has(checkpoint.runId),
    );
    const readyCheckpoints = turnCheckpoints.filter((checkpoint) => checkpoint.status === "ready");
    const maxTurnCount = turnCheckpoints.reduce(
      (max, checkpoint) => Math.max(max, checkpoint.appRunOrdinal ?? 0),
      0,
    );
    if (input.toTurnCount > maxTurnCount) {
      return yield* new CheckpointTurnRangeUnavailableError({
        operation,
        threadId: input.threadId,
        requestedTurnCount: input.toTurnCount,
        availableTurnCount: maxTurnCount,
      });
    }

    const toCheckpoint = turnCheckpoints.find(
      (checkpoint) => checkpoint.appRunOrdinal === input.toTurnCount,
    );
    if (toCheckpoint === undefined) {
      return yield* new CheckpointRefUnavailableError({
        operation,
        threadId: input.threadId,
        turnCount: input.toTurnCount,
        checkpoint: "to",
      });
    }

    const toScope = projection.checkpointScopes.find((scope) => scope.id === toCheckpoint.scopeId);
    if (toScope === undefined) {
      return yield* new CheckpointWorkspacePathMissingError({
        operation,
        threadId: input.threadId,
      });
    }

    const nested = hasRepositories
      ? yield* nestedScopePaths([
          toScope,
          // A folder that became a repository after the range still belongs to the thread's patch.
          ...projection.checkpointScopes.filter(
            (scope) =>
              typeof scope.repositoryPath === "string" &&
              projection.checkpoints.some(
                (checkpoint) =>
                  checkpoint.scopeId === scope.id &&
                  checkpoint.runId !== null &&
                  checkpoint.ordinalWithinScope <= input.toTurnCount,
              ),
          ),
        ]).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
        )
      : undefined;
    if (toCheckpoint.status === "missing") {
      return {
        threadCwd: toScope.cwd,
        nested,
        startOrdinal: input.fromTurnCount,
        comparison: undefined,
      };
    }

    const hasRef = (checkpointRef: CheckpointRef) =>
      checkpointStore
        .hasCheckpointRef({ cwd: toScope.cwd, checkpointRef })
        .pipe(Effect.orElseSucceed(() => false));
    const isSingleTurn = input.fromTurnCount > 0 && input.toTurnCount === input.fromTurnCount + 1;

    // Capture compares against the preceding scope ordinal, even when that
    // checkpoint belongs to a stopped run, has no run, or kept a non-ready run row
    // whose baseline ref was later captured in Git.
    const parentCheckpoint =
      isSingleTurn || (input.startsAtBaseline && input.fromTurnCount > 0)
        ? projection.checkpoints.find(
            (checkpoint) =>
              checkpoint.status !== "stale" &&
              checkpoint.scopeId === toCheckpoint.scopeId &&
              checkpoint.ordinalWithinScope ===
                (isSingleTurn ? toCheckpoint.ordinalWithinScope - 1 : input.fromTurnCount),
          )
        : undefined;
    const parentCheckpointRef =
      parentCheckpoint === undefined
        ? undefined
        : parentCheckpoint.status === "ready" || (yield* hasRef(parentCheckpoint.ref))
          ? parentCheckpoint.ref
          : undefined;

    const firstScope =
      input.fromTurnCount === 0
        ? projection.checkpointScopes.find((scope) => scope.kind === "root_run")
        : undefined;
    let fromCheckpointRef =
      input.fromTurnCount === 0
        ? firstScope === undefined
          ? undefined
          : yield* checkpointRefForScopeOrdinal({
              scopeId: firstScope.id,
              ordinalWithinScope: 0,
            }).pipe(Effect.provideService(Digest.Digest, digest))
        : (parentCheckpointRef ??
          readyCheckpoints.find((checkpoint) => checkpoint.appRunOrdinal === input.fromTurnCount)
            ?.ref);
    const missingBaseline =
      input.fromTurnCount === 0 &&
      firstScope !== undefined &&
      fromCheckpointRef !== undefined &&
      projection.checkpoints.some(
        (checkpoint) =>
          checkpoint.scopeId === firstScope.id &&
          checkpoint.ordinalWithinScope === 0 &&
          (checkpoint.status === "missing" || checkpoint.status === "error"),
      ) &&
      // A failed lookup must not drop the baseline: that would return a partial diff.
      !(yield* checkpointStore.hasCheckpointRef({
        cwd: toScope.cwd,
        checkpointRef: fromCheckpointRef,
      }));
    let startOrdinal = input.fromTurnCount;
    if (missingBaseline) fromCheckpointRef = undefined;
    if (missingBaseline || (input.fromTurnCount > 0 && fromCheckpointRef === undefined)) {
      const candidates = projection.checkpoints
        .filter(
          (checkpoint) =>
            checkpoint.scopeId === toScope.id &&
            checkpoint.status !== "stale" &&
            (checkpoint.runId === null || turnRunIds.has(checkpoint.runId)) &&
            (input.fromTurnCount === 0
              ? checkpoint.ordinalWithinScope > 0
              : checkpoint.appRunOrdinal === input.fromTurnCount && checkpoint.runId !== null),
        )
        .toSorted((left, right) => left.ordinalWithinScope - right.ordinalWithinScope);
      for (const candidate of candidates) {
        if (
          candidate.ordinalWithinScope < toCheckpoint.ordinalWithinScope &&
          (candidate.status === "ready" || (yield* hasRef(candidate.ref)))
        ) {
          fromCheckpointRef = candidate.ref;
          startOrdinal = candidate.ordinalWithinScope;
          break;
        }
      }
    }
    if (fromCheckpointRef === undefined) {
      return yield* new CheckpointRefUnavailableError({
        operation,
        threadId: input.threadId,
        turnCount: input.fromTurnCount,
        checkpoint: "from",
      });
    }

    const excludePaths = nested?.get(toScope.id);
    const comparison: Comparison = {
      cwd: toScope.cwd,
      fromCheckpointRef,
      toCheckpointRef: toCheckpoint.ref,
      fallbackFromToHead: false,
      ignoreWhitespace: input.ignoreWhitespace,
      ...(excludePaths === undefined ? {} : { excludePaths }),
    };
    return { threadCwd: toScope.cwd, nested, startOrdinal, comparison };
  });

  const getTurnDiff: CheckpointDiffQuery["Service"]["getTurnDiff"] = Effect.fn("getTurnDiff")(
    function* (input) {
      const operation = "CheckpointDiffQuery.getTurnDiff";
      const ignoreWhitespace = input.ignoreWhitespace ?? true;
      yield* Effect.annotateCurrentSpan({
        "checkpoint.thread_id": input.threadId,
        "checkpoint.from_turn_count": input.fromTurnCount,
        "checkpoint.to_turn_count": input.toTurnCount,
        "checkpoint.ignore_whitespace": ignoreWhitespace,
      });

      if (input.fromTurnCount === input.toTurnCount) {
        const emptyDiff = buildTurnDiffResult(input, "");
        if (!isTurnDiffResult(emptyDiff)) {
          return yield* new CheckpointDiffResultInvalidError({
            operation,
            threadId: input.threadId,
          });
        }
        return emptyDiff;
      }

      const projection = yield* readContext(operation, input.threadId);
      const { threadCwd, nested, comparison } = yield* resolveTurnRange({
        ...input,
        operation,
        projection,
        ignoreWhitespace,
        startsAtBaseline: false,
      });
      const diff =
        comparison === undefined
          ? ""
          : yield* patchBetween(comparison, CHECKPOINT_DIFF_MAX_OUTPUT_BYTES);
      const withTracked =
        nested === undefined
          ? undefined
          : yield* repositoryDiffs({
              projection,
              threadCwd,
              fromTurnCount: input.fromTurnCount,
              toTurnCount: input.toTurnCount,
              ignoreWhitespace,
              nested,
              threadDiff: diff,
            });
      const turnDiff = buildTurnDiffResult(
        input,
        withTracked?.threadDiff ?? diff,
        withTracked?.repositories,
      );
      if (!isTurnDiffResult(turnDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return turnDiff;
    },
  );

  const getAuthoredDiff: CheckpointDiffQuery["Service"]["getAuthoredDiff"] = Effect.fn(
    "CheckpointDiffQuery.getAuthoredDiff",
  )(function* (input) {
    const operation = "CheckpointDiffQuery.getAuthoredDiff";
    const { threadId } = input;
    const projection = yield* readContext(operation, threadId);
    const turns = listThreadTurns(projection);
    const unreadable = (turn: number, problem: CheckpointTurnUnreadableError["problem"]) =>
      new CheckpointTurnUnreadableError({
        threadId,
        turn,
        problem,
        turns: describeThreadTurns(turns),
      });

    const last =
      input.toTurn === undefined
        ? (turns.findLast(({ status }) => status === "ready") ?? turns.at(-1))
        : turns.find(({ turn }) => turn === input.toTurn);
    if (last?.status !== "ready") {
      return yield* unreadable(last?.turn ?? input.toTurn ?? 0, last?.status ?? "unknown");
    }
    const toTurn = last.turn;
    const fromTurn = input.fromTurn ?? 1;
    if (input.fromTurn !== undefined) {
      const first = turns.find(({ turn }) => turn === fromTurn);
      if (first === undefined) return yield* unreadable(fromTurn, "unknown");
      if (fromTurn > toTurn) {
        return yield* unreadable(fromTurn, first.status === "ready" ? "after_end" : first.status);
      }
    }
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": threadId,
      "checkpoint.from_turn_count": fromTurn - 1,
      "checkpoint.to_turn_count": toTurn,
      "checkpoint.ignore_whitespace": false,
    });

    const { threadCwd, nested, startOrdinal, comparison } = yield* resolveTurnRange({
      operation,
      threadId,
      projection,
      fromTurnCount: fromTurn - 1,
      toTurnCount: toTurn,
      ignoreWhitespace: false,
      startsAtBaseline: true,
    }).pipe(
      Effect.catchTags({
        CheckpointRefUnavailableError: (error) =>
          Effect.fail(
            error.checkpoint === "from" ? unreadable(fromTurn, "unrecorded_start") : error,
          ),
      }),
    );
    const coveredTurns = turns.flatMap(({ turn }) =>
      turn > startOrdinal && turn <= toTurn ? [turn] : [],
    );
    const threadFolder = {
      relativePath: "",
      comparison,
      changed: comparison === undefined ? [] : yield* authoredFiles(comparison),
      unreadTurns: comparison === undefined ? coveredTurns : [],
    };
    const tracked =
      nested === undefined
        ? []
        : yield* Effect.forEach(
            trackedComparisons({
              projection,
              fromTurnCount: startOrdinal,
              toTurnCount: toTurn,
              ignoreWhitespace: false,
              nested,
            }),
            (repository) => {
              const section = {
                relativePath: relativeToThread(threadCwd, repository.scope.cwd),
                comparison: repository.comparison,
                changed: [],
                unreadTurns: repository.uncoveredTurns,
              };
              if (repository.comparison === undefined) return Effect.succeed(section);
              return authoredFiles(repository.comparison).pipe(
                Effect.map((changed) => ({ ...section, changed })),
                Effect.catch((cause) =>
                  Effect.logWarning("checkpoint repository diff unavailable", {
                    scopeId: repository.scope.id,
                    cause: String(cause),
                  }).pipe(Effect.as({ ...section, unreadTurns: repository.recordedTurns })),
                ),
              );
            },
            { concurrency: REPOSITORY_DIFF_CONCURRENCY },
          );

    const isWanted = pathMatcher(input.paths ?? []);
    const sections = [threadFolder, ...tracked].flatMap((section) => {
      const files = section.changed.filter(isWanted);
      return files.length === 0 && section.unreadTurns.length === 0 ? [] : [{ ...section, files }];
    });
    if (sections.length === 0) {
      const changedPaths = [threadFolder, ...tracked].flatMap(({ changed }) =>
        changed.map((file) => file.path),
      );
      if (changedPaths.length > 0) {
        return yield* new CheckpointPathsUnmatchedError({
          threadId,
          changedFiles: changedPaths.length,
          changedPaths: changedPaths.slice(0, UNMATCHED_PATH_SAMPLE),
        });
      }
    }

    // Lists come first and take at most half, so a long one still leaves room to read a patch.
    let listBytes = Math.floor(input.maxBytes / 2);
    let patchBytes = input.maxBytes;
    const listed = sections.map((section) => {
      const fitted = fitFileList(section.files, listBytes);
      listBytes -= fitted.bytes;
      patchBytes -= fitted.bytes;
      return { ...section, listedFiles: fitted.files };
    });
    let truncated = false;
    const repositories: Array<AuthoredRepositoryDiff> = [];
    for (const section of listed) {
      const omittedFiles = section.files.length - section.listedFiles.length;
      let patch = "";
      let cut = section.files.length > 0;
      if (section.comparison !== undefined && cut && patchBytes > 0) {
        const read = yield* readPatch(section.comparison, section.files, patchBytes);
        cut = read.truncated;
        patch = cut ? cutToLines(read.patch, patchBytes) : read.patch;
        patchBytes = cut ? 0 : patchBytes - Buffer.byteLength(patch);
      }
      truncated ||= cut || omittedFiles > 0;
      repositories.push({
        relativePath: section.relativePath,
        files: section.listedFiles,
        omittedFiles,
        patch,
        unreadTurns: section.unreadTurns,
      });
    }
    return { turns, fromTurn: coveredTurns[0] ?? fromTurn, toTurn, truncated, repositories };
  });

  const getFullThreadDiff: CheckpointDiffQuery["Service"]["getFullThreadDiff"] = Effect.fn(
    "CheckpointDiffQuery.getFullThreadDiff",
  )(function* (input) {
    const operation = "CheckpointDiffQuery.getFullThreadDiff";
    const ignoreWhitespace = input.ignoreWhitespace ?? true;
    yield* Effect.annotateCurrentSpan({
      "checkpoint.thread_id": input.threadId,
      "checkpoint.from_turn_count": 0,
      "checkpoint.to_turn_count": input.toTurnCount,
      "checkpoint.ignore_whitespace": ignoreWhitespace,
      "checkpoint.diff_kind": "full-thread",
    });

    if (input.toTurnCount === 0) {
      const emptyDiff = buildTurnDiffResult(
        {
          threadId: input.threadId,
          fromTurnCount: 0,
          toTurnCount: 0,
        },
        "",
      );
      if (!isTurnDiffResult(emptyDiff)) {
        return yield* new CheckpointDiffResultInvalidError({
          operation,
          threadId: input.threadId,
        });
      }
      return emptyDiff satisfies OrchestrationGetFullThreadDiffResult;
    }

    const turnDiff = yield* getTurnDiff({
      threadId: input.threadId,
      fromTurnCount: 0,
      toTurnCount: input.toTurnCount,
      ignoreWhitespace,
    });
    if (!isTurnDiffResult(turnDiff)) {
      return yield* new CheckpointDiffResultInvalidError({
        operation,
        threadId: input.threadId,
      });
    }

    return turnDiff satisfies OrchestrationGetFullThreadDiffResult;
  });

  return CheckpointDiffQuery.of({
    getAuthoredDiff,
    getTurnDiff,
    getFullThreadDiff,
  });
});

export const layer = Layer.effect(CheckpointDiffQuery, make);
