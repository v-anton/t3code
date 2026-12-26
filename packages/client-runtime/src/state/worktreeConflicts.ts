import type {
  ConflictWorktree,
  UncheckedWorktree,
  WorktreeConflict,
  WorktreeConflictsEvent,
  WorktreeConflictsState,
} from "@t3tools/contracts/worktreeConflicts";

/** Before the server's first answer, and without a connection. */
export const NO_WORKTREE_CONFLICTS_YET: WorktreeConflictsState = {
  status: "pending",
  conflicts: [],
  unchecked: [],
};

const replaceEntries = <A extends { readonly id: string }>(
  current: ReadonlyArray<A>,
  changed: ReadonlyArray<A>,
  removedIds: ReadonlyArray<string>,
): ReadonlyArray<A> => {
  if (changed.length === 0 && removedIds.length === 0) return current;
  const entries = new Map(current.map((entry) => [entry.id, entry]));
  for (const id of removedIds) entries.delete(id);
  for (const entry of changed) entries.set(entry.id, entry);
  return [...entries.values()];
};

export function applyWorktreeConflictsEvent(
  state: WorktreeConflictsState,
  event: WorktreeConflictsEvent,
): WorktreeConflictsState {
  if (event.type === "snapshot") return event.state;
  const { status, unavailableReason, requiredGitVersion } = event;
  return {
    status,
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
    ...(requiredGitVersion === undefined ? {} : { requiredGitVersion }),
    conflicts: replaceEntries(state.conflicts, event.conflicts, event.removedConflictIds),
    unchecked: replaceEntries(state.unchecked, event.unchecked, event.removedUncheckedIds),
  };
}

export interface ThreadWorktreeConflicts {
  /** Each with the other worktree. */
  readonly conflicts: ReadonlyArray<{
    readonly conflict: WorktreeConflict;
    readonly other: ConflictWorktree;
  }>;
  readonly unchecked: ReadonlyArray<UncheckedWorktree>;
}

/**
 * What concerns a thread that works in `folder`: its `worktreePath`, or its project's folder. Both
 * empty does not mean no conflicts; see {@link WorktreeConflictsState}.
 */
export function worktreeConflictsInFolder(
  state: WorktreeConflictsState,
  folder: string,
): ThreadWorktreeConflicts {
  return {
    conflicts: state.conflicts.flatMap((conflict) => {
      const [a, b] = conflict.worktrees;
      if (a.folders.includes(folder)) return [{ conflict, other: b }];
      return b.folders.includes(folder) ? [{ conflict, other: a }] : [];
    }),
    unchecked: state.unchecked.filter(({ worktree }) => worktree.folders.includes(folder)),
  };
}
