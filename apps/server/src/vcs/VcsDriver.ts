import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as PlatformError from "effect/PlatformError";
import type * as Scope from "effect/Scope";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import type { VcsInitInput } from "@t3tools/contracts/git";
import type {
  VcsError,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts/vcs";
import * as VcsProcess from "./VcsProcess.ts";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** A slow first add can prepare blobs for a future snapshot without publishing a checkpoint. */
  readonly onStagingTimeout?: (prepare: Effect.Effect<void, VcsError>) => void;
}

/**
 * A turn's range as its capture found it, so summarizing it need not ask Git again. Commits, not
 * refs: a later capture cannot move them.
 */
export interface VcsCheckpointRange {
  /** Where the turn started: the previous checkpoint, or its turn start after a branch switch. */
  readonly from: string;
  /** The checkpoint just captured. */
  readonly to: string;
  /** `from`'s commit time, in epoch seconds. */
  readonly fromCapturedAt: string;
  /** The HEAD `from` and `to` recorded as first parent; empty for none. */
  readonly startHead: string;
  readonly endHead: string;
  /** `to` holds the same files as `from`, so the turn changed nothing. */
  readonly unchanged: boolean;
}

export interface VcsCaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
}

export interface VcsPrepareRestoreInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
}

/** Opaque pre-restore workspace probe produced by `prepareRestore` and consumed by `restoreCheckpoint`. */
export interface VcsPreparedRestore {
  readonly _brand: "VcsPreparedRestore";
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** Checkpoint ref just captured from the workspace under the same lock, for diff-based restore. */
  readonly currentCheckpointRef?: CheckpointRef;
  /** Read-only workspace probe collected under the same lock by `prepareRestore`. */
  readonly prepared?: VcsPreparedRestore;
  /**
   * `cwd` was just created for this checkpoint, without submodules, and nothing has used it. It
   * holds nothing to clean, and Git may take minutes to write a large change.
   */
  readonly intoNewWorktree?: boolean;
}

export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
  /** Compares from `fromCheckpointRef` itself, not from where a turn began after a branch switch. */
  readonly startsAtFrom?: boolean;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
  /** Compares from `fromCheckpointRef` itself, not from where a turn began after a branch switch. */
  readonly startsAtFrom?: boolean;
}

export interface VcsRebaseCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly sharedWithRef: CheckpointRef;
  readonly rebasedRef: CheckpointRef;
}

export interface VcsWriteDiffBaseInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** From the repository root, as a diff of the two names them; a rename needs both its names. */
  readonly paths: ReadonlySet<string>;
  readonly baseRef: CheckpointRef;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsForkPoint {
  /** The user's commit the checkpoint was taken on, null when the repository had none. */
  readonly head: string | null;
  /** The checkpoint records nested repositories, whose own files it does not hold. */
  readonly hasSubmodules: boolean;
}

export interface VcsConflictSide {
  readonly checkpointRef: CheckpointRef;
  /**
   * The checkpoint where this side's thread was forked from the other's, or where both left the
   * same thread. Counts only when both sides have one and still contain the commit it was taken on:
   * edits made before it are then shared, not conflicting. Leave it out once the side was rewound to
   * before it, or works in another folder.
   */
  readonly forkPointRef?: CheckpointRef;
}

export interface VcsCheckConflictsInput {
  /** Any work tree of the repository. Submodules are compared as this one has them checked out. */
  readonly cwd: string;
  /** The side merged into: its `.gitattributes` decide how files merge. */
  readonly a: VcsConflictSide;
  readonly b: VcsConflictSide;
}

/** Nothing is known either way; never show it as clean. */
export type VcsConflictsUnavailable =
  | {
      readonly _tag: "Unavailable";
      readonly reason:
        | "git-too-old"
        /** A checkpoint, or something it needs, is not in this repository. */
        | "objects-missing"
        | "no-common-ancestor"
        /** A checkpoint was captured before the repository's first commit. */
        | "no-commits"
        | "timeout";
    }
  | {
      readonly _tag: "Unavailable";
      readonly reason: "other";
      readonly cause: VcsError | PlatformError.PlatformError;
    };

export type VcsConflictCheck =
  | { readonly _tag: "Clean" }
  | {
      readonly _tag: "Conflicts";
      /**
       * Sorted, from the repository root. Still a conflict when empty: Git names no path when one
       * side added to a folder whose files the other side moved to several places.
       */
      readonly paths: ReadonlyArray<string>;
    }
  | VcsConflictsUnavailable;

/** What the branch a checkpoint was captured on has that the default branch does not. */
export interface VcsBranchChanges {
  readonly _tag: "BranchChanges";
  /** The checkpoint's commit. Its ref can name another one later. */
  readonly commit: CheckpointRef;
  /** The commit the branch was on. */
  readonly head: string;
  /** Null when Git cannot tell: any path may then be the branch's own. */
  readonly own: {
    /** The newest commit of the remote's default branch that this branch contains. */
    readonly base: string;
    /**
     * Changed since `base`, committed or not, with Git's letter for what happened. A renamed file
     * has both its names here, one deleted and one added.
     */
    readonly paths: ReadonlyMap<string, string>;
    readonly folders: ReadonlySet<string>;
    /** Every folder above a deleted file. One that moved is among them. */
    readonly drained: ReadonlySet<string>;
    /** Every folder above an added file. */
    readonly filled: ReadonlySet<string>;
  } | null;
}

/**
 * The other names files and folders have in one of two commits, by the name in the other. A folder
 * ends with a slash; the root is empty.
 */
export type VcsRenames = ReadonlyMap<string, ReadonlySet<string>>;

export interface VcsCheckBranchConflictsInput {
  /** Any work tree of the repository. */
  readonly cwd: string;
  readonly a: VcsBranchChanges;
  readonly b: VcsBranchChanges;
  /** See {@link VcsConflictSide.forkPointRef}. */
  readonly forkPointRef?: CheckpointRef;
}

export interface VcsCheckpointOps {
  readonly prepareCheckpoint?: (cwd: string) => Effect.Effect<void>;
  /** The range from `previousCheckpointRef`, or null when there is none to compare with. */
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
  ) => Effect.Effect<VcsCheckpointRange | null, VcsError>;
  /**
   * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
   * Null otherwise. One status, where a capture stages the whole worktree.
   */
  readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, VcsError>;
  /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
  readonly captureHeadCheckpoint: (
    input: VcsCaptureHeadCheckpointInput,
  ) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too, keeping an existing one. False, copying
   * nothing, when the source is absent or the folder holds populated submodules (their own refs).
   */
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range" | "startsAtFrom"> & {
      /** The caller knows the commit holds no submodules, so the folder's own do not matter. */
      readonly ignoreSubmodules?: boolean;
    },
  ) => Effect.Effect<boolean, VcsError>;
  /** What a new worktree needs to start from a checkpoint, or null when the ref is absent. */
  readonly readForkPoint: (
    input: Pick<VcsRestoreCheckpointInput, "cwd" | "checkpointRef">,
  ) => Effect.Effect<VcsForkPoint | null, VcsError>;
  /**
   * After a restore, keeps the checkpoint's new files that its ignore rules hide in the index as
   * intent-to-add, as the user had force-added them. A later capture would drop them otherwise.
   */
  readonly keepIgnoredFiles: (
    input: Pick<VcsRestoreCheckpointInput, "cwd" | "checkpointRef">,
  ) => Effect.Effect<void, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too when a capture of the folder would
   * record the files that commit holds, for the price of one status instead of staging them all.
   * False, copying nothing, when a file, HEAD or a submodule changed, or when that cannot be told
   * without a capture.
   */
  readonly copyCheckpointRefIfUnchanged: (
    input: Omit<VcsListAuthoredPathsInput, "range" | "startsAtFrom"> & {
      /** Folders below `cwd` left out, as in a capture. */
      readonly excludePaths?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<boolean, VcsError>;
  readonly prepareRestore?: (
    input: VcsPrepareRestoreInput,
  ) => Effect.Effect<VcsPreparedRestore | undefined>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Copies the index of the folder's repository and its populated submodules until the scope closes.
   * The returned effect puts the copies back; an index it cannot copy or put back is left alone.
   */
  readonly saveIndex: (cwd: string) => Effect.Effect<Effect.Effect<void>, never, Scope.Scope>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  /**
   * Saves `checkpointRef` as `rebasedRef`, moved onto the newest commit in the history of both
   * `cwd`'s HEAD and `sharedWithRef`. Files those commits changed are as they left them; the
   * checkpoint's other uncommitted edits stay. Nothing newer in common saves it unchanged.
   */
  readonly rebaseCheckpoint: (input: VcsRebaseCheckpointInput) => Effect.Effect<void, VcsError>;
  /**
   * Saves `toCheckpointRef`'s files as `baseRef`, with `paths` as `fromCheckpointRef` has them. A
   * plain diff from it then shows those paths alone, also once no history tells who changed what.
   */
  readonly writeDiffBase: (input: VcsWriteDiffBaseInput) => Effect.Effect<void, VcsError>;
  /**
   * The folder each checkpoint was taken in, by ref; its thread can work elsewhere by now. Without
   * the refs that are not in this repository, or older than this record.
   */
  readonly readCaptureFolders: (input: {
    readonly cwd: string;
    readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
  }) => Effect.Effect<ReadonlyMap<string, string>, VcsError>;
  /** Merges two checkpoints of one repository without writing to it or running its programs. */
  readonly checkConflicts: (input: VcsCheckConflictsInput) => Effect.Effect<VcsConflictCheck>;
  /** Reads refs and trees only, and never fetches. */
  readonly readBranchChanges: (
    input: Pick<VcsRestoreCheckpointInput, "cwd" | "checkpointRef">,
  ) => Effect.Effect<VcsBranchChanges | VcsConflictsUnavailable>;
  /**
   * Where two branches parted, by the commits they are on. Null without a shared commit, and with
   * several: changes since only one of them can miss what the branches disagree on.
   */
  readonly readSharedCommit: (input: {
    readonly cwd: string;
    readonly heads: readonly [string, string];
  }) => Effect.Effect<string | null | VcsConflictsUnavailable>;
  /** `readBranchChanges` from a commit that the caller chose. */
  readonly readChangesSince: (input: {
    readonly cwd: string;
    readonly base: string;
    readonly commit: string;
  }) => Effect.Effect<Pick<VcsBranchChanges, "own"> | VcsConflictsUnavailable>;
  /** Between two commits, as far as Git can tell from the files. */
  readonly readRenames: (input: {
    readonly cwd: string;
    readonly from: string;
    readonly to: string;
  }) => Effect.Effect<VcsRenames | VcsConflictsUnavailable>;
  /**
   * `checkConflicts` without the paths where one branch only meets what the default branch changed
   * after the other left it. Merging either branch with the default branch shows those too.
   */
  readonly checkBranchConflicts: (
    input: VcsCheckBranchConflictsInput,
  ) => Effect.Effect<VcsConflictCheck>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
}

export class VcsDriver extends Context.Service<
  VcsDriver,
  {
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    readonly checkpoints: VcsCheckpointOps;
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
    readonly listWorkspaceFiles: (
      cwd: string,
    ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
    readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
    readonly filterIgnoredPaths: (
      cwd: string,
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
  }
>()("t3/vcs/VcsDriver") {}
