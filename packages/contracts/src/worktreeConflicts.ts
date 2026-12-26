import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonBlankString,
  NonNegativeInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";

export const WORKTREE_CONFLICT_MAX_PATHS = 100;
export const WORKTREE_CONFLICT_MAX_THREADS = 10;

/** One checkout and who works in it. Side chats, subagents and shared forks are in their thread's. */
export const ConflictWorktree = Schema.Struct({
  /**
   * Its own folder first, then others its threads name it by, such as the task folder around it. A
   * thread works in it when its `worktreePath`, or its project's `workspaceRoot`, is listed here.
   */
  folders: Schema.Array(NonBlankString),
  /** The first {@link WORKTREE_CONFLICT_MAX_THREADS}: subagents and side chats last, then newest snapshot first. */
  threadIds: Schema.Array(ThreadId),
  threadCount: NonNegativeInt,
});
export type ConflictWorktree = typeof ConflictWorktree.Type;

/** Two worktrees of one repository whose own changes would not merge, committed or not. */
export const WorktreeConflict = Schema.Struct({
  id: TrimmedNonEmptyString,
  worktrees: Schema.Tuple([ConflictWorktree, ConflictWorktree]),
  /**
   * The first {@link WORKTREE_CONFLICT_MAX_PATHS}, from the repository root. Still a conflict when
   * empty: Git names no file for some moved folders.
   */
  paths: Schema.Array(Schema.String),
  pathCount: NonNegativeInt,
  /** It compares each worktree's newest snapshot, taken when a turn ends, not the files right now. */
  checkedAt: IsoDateTime,
});
export type WorktreeConflict = typeof WorktreeConflict.Type;

/** A worktree that was not compared with some others. Never show it as free of conflicts. */
export const UncheckedWorktree = Schema.Struct({
  id: TrimmedNonEmptyString,
  worktree: ConflictWorktree,
  /** How many other worktrees of its repository it was not compared with. */
  peerCount: NonNegativeInt,
  /**
   * `pending` (waits or runs), `limit` (too many worktrees, the newest are compared),
   * `not-captured` (it or the others have no snapshot yet, or none since a rewind that kept the
   * files), `git-too-old` or `failed`.
   * A string, because released clients reject a literal they do not know. Treat others as `failed`.
   */
  reason: TrimmedNonEmptyString,
});
export type UncheckedWorktree = typeof UncheckedWorktree.Type;

const WorktreeConflictsStatus = Schema.Struct({
  /**
   * `pending` (the server has not looked yet), `ready` (`conflicts` and `unchecked` say all that
   * is known) or `unavailable` (nothing is checked, see `unavailableReason`; `unchecked` has the
   * worktrees that concerns). A string for the same reason as an unchecked worktree's.
   */
  status: TrimmedNonEmptyString,
  /** `git-too-old`, with the version to update to. */
  unavailableReason: Schema.optionalKey(TrimmedNonEmptyString),
  requiredGitVersion: Schema.optionalKey(TrimmedNonEmptyString),
});

/**
 * Never says that a worktree has no conflicts: one in neither list was compared with all others, or
 * no live thread has run a turn in it. Conflicts that exist only because the default branch moved on
 * under one worktree are left out: bringing it up to date shows those whatever the other one holds.
 */
export const WorktreeConflictsState = Schema.Struct({
  ...WorktreeConflictsStatus.fields,
  conflicts: Schema.Array(WorktreeConflict),
  unchecked: Schema.Array(UncheckedWorktree),
});
export type WorktreeConflictsState = typeof WorktreeConflictsState.Type;

export const WorktreeConflictsEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), state: WorktreeConflictsState }),
  Schema.Struct({
    type: Schema.Literal("changed"),
    ...WorktreeConflictsStatus.fields,
    /** New entries, and changed ones under the id they had. */
    conflicts: Schema.Array(WorktreeConflict),
    unchecked: Schema.Array(UncheckedWorktree),
    removedConflictIds: Schema.Array(TrimmedNonEmptyString),
    removedUncheckedIds: Schema.Array(TrimmedNonEmptyString),
  }),
]);
export type WorktreeConflictsEvent = typeof WorktreeConflictsEvent.Type;

export const SubscribeWorktreeConflictsInput = Schema.Struct({});
