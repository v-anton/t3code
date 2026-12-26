import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import type {
  ConflictWorktree,
  UncheckedWorktree,
  WorktreeConflict,
  WorktreeConflictsEvent,
  WorktreeConflictsState,
} from "@t3tools/contracts/worktreeConflicts";
import { fileDisplayName } from "@t3tools/shared/path";
import { POP_DIRECTIONAL_ISOLATE, textDirectionIsolate } from "@t3tools/shared/textDirection";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { type M, mSource, msg, part, plural } from "gt-i18n";

import { parseThreadKey, threadKey } from "./entities.ts";
import type { EnvironmentProject, EnvironmentThreadShell } from "./models.ts";
import { sameData } from "./sameData.ts";
import { forkWorktreePending } from "./threadFork.ts";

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

type ThreadWorkspaceSource = Pick<OrchestrationV2ThreadProjection, "checkpointScopes" | "runs"> & {
  readonly thread: Pick<
    OrchestrationV2ThreadProjection["thread"],
    "forkWorkspace" | "projectId" | "worktreePath"
  >;
};

/** `awaitsWorktree`: the project's folder is not the thread's, its own worktree is still to come. */
export function threadConflictWorkspace(projection: ThreadWorkspaceSource | null) {
  if (projection === null) return null;
  const { thread, runs, checkpointScopes } = projection;
  return {
    projectId: thread.projectId,
    worktreePath: thread.worktreePath,
    awaitsWorktree:
      thread.worktreePath === null &&
      (forkWorktreePending(thread) ||
        // One that ran a turn and has no worktree now was moved to the project's folder.
        (checkpointScopes.length === 0 &&
          runs.findLast((run) => run.workspacePreparation !== undefined)?.workspacePreparation
            ?.type === "worktree")),
  };
}

export interface WorktreeConflictRow {
  readonly id: string;
  /** Null when this client does not know the thread, so the row cannot open it. */
  readonly threadRef: ScopedThreadRef | null;
  /** The other worktree's first thread, or its folder when that thread is not known here. */
  readonly name: string;
  readonly moreThreads: number;
  /** Tells rows of one thread apart, which changes several repositories. */
  readonly folder: string | null;
  readonly paths: ReadonlyArray<string>;
  readonly pathCount: number;
}

type NotComparedReason = "limit" | "not-captured" | "failed";

export interface WorktreeConflictsView {
  /** With the Git version to update to, when that is why nothing is checked. */
  readonly unavailable: { readonly requiredGitVersion: string | null } | null;
  readonly conflicts: ReadonlyArray<WorktreeConflictRow>;
  readonly notCompared: ReadonlyArray<{
    readonly reason: NotComparedReason;
    /** Zero when Git cannot even tell which repository the worktree belongs to. */
    readonly worktreeCount: number;
  }>;
}

const NOT_COMPARED_REASONS: ReadonlyArray<NotComparedReason> = ["limit", "not-captured", "failed"];

const notComparedReason = (reason: string): NotComparedReason =>
  reason === "limit" || reason === "not-captured" ? reason : "failed";

/** What to show for a thread that works in `folder`, or null for nothing at all. */
export function worktreeConflictsView(
  state: WorktreeConflictsState,
  folder: string,
  environmentId: EnvironmentId,
  threadTitle: (ref: ScopedThreadRef) => string | null,
): WorktreeConflictsView | null {
  const { conflicts, unchecked } = worktreeConflictsInFolder(state, folder);
  if (state.status === "unavailable") {
    if (unchecked.length === 0) return null;
    return {
      unavailable: { requiredGitVersion: state.requiredGitVersion ?? null },
      conflicts: [],
      notCompared: [],
    };
  }
  const reported = unchecked.filter(({ reason }) => reason !== "pending");
  if (conflicts.length === 0 && reported.length === 0) return null;
  return {
    unavailable: null,
    conflicts: conflicts.map(({ conflict, other }) => {
      const [threadId] = other.threadIds;
      const ref = threadId === undefined ? null : { environmentId, threadId };
      const title = ref && threadTitle(ref);
      const otherFolder = fileDisplayName(other.folders[0] ?? "");
      const repeats = conflicts.filter((entry) => entry.other.threadIds[0] === threadId).length > 1;
      return {
        id: conflict.id,
        threadRef: title === null ? null : ref,
        name: title ?? otherFolder,
        moreThreads: title === null ? 0 : other.threadCount - 1,
        folder: title !== null && repeats ? otherFolder : null,
        paths: conflict.paths,
        pathCount: conflict.pathCount,
      };
    }),
    notCompared: NOT_COMPARED_REASONS.flatMap((reason) => {
      const entries = reported.filter((entry) => notComparedReason(entry.reason) === reason);
      const worktreeCount = entries.reduce((sum, entry) => sum + entry.peerCount, 0);
      return entries.length === 0 ? [] : [{ reason, worktreeCount }];
    }),
  };
}

/**
 * One thread's `WorktreeConflictsView`, for a thread the server knows. The conflicts are read only
 * where the server offers them and the thread has a folder, and all threads of an environment
 * share that one subscription.
 */
export function createThreadWorktreeConflictsAtomFamily(atoms: {
  readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
  readonly projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>;
  readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
  readonly structureValueAtom: (
    ref: ScopedThreadRef,
    select: typeof threadConflictWorkspace,
  ) => Atom.Atom<ReturnType<typeof threadConflictWorkspace>>;
  readonly worktreeConflictsAtom: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: Record<string, never>;
  }) => Atom.Atom<AsyncResult.AsyncResult<WorktreeConflictsState, unknown>>;
}) {
  const family = Atom.family((key: string) => {
    const threadRef = parseThreadKey(key);
    const { environmentId } = threadRef;
    return Atom.make((get): WorktreeConflictsView | null => {
      const config = get(atoms.configValueAtom(environmentId));
      if (config?.environment.capabilities.worktreeConflicts !== true) return null;
      const workspace = get(atoms.structureValueAtom(threadRef, threadConflictWorkspace));
      if (workspace === null || workspace.awaitsWorktree) return null;
      const folder =
        workspace.worktreePath ??
        get(atoms.projectAtom({ environmentId, projectId: workspace.projectId }))?.workspaceRoot;
      if (!folder) return null;
      return worktreeConflictsView(
        AsyncResult.getOrElse(
          get(atoms.worktreeConflictsAtom({ environmentId, input: {} })),
          () => NO_WORKTREE_CONFLICTS_YET,
        ),
        folder,
        environmentId,
        (ref) => get(atoms.threadShellAtom(ref))?.title ?? null,
      );
    }).pipe(
      Atom.withEquality(sameData),
      Atom.setIdleTTL(0),
      Atom.withLabel(`environment-thread-worktree-conflicts:${key}`),
    );
  });
  return (ref: ScopedThreadRef) => family(threadKey(ref));
}

/** For the marker beside a thread's branch or Git controls. */
export function worktreeConflictsMarkerLabel(count: number, m: M = mSource): string {
  return m(
    msg`${plural(
      { count },
      {
        one: "Conflicts with another worktree",
        other: part`Conflicts with ${{ count }} other worktrees`,
      },
    )}`,
  );
}

export function worktreeConflictTitle(row: WorktreeConflictRow, m: M = mSource): string {
  const more = row.moreThreads > 0 ? ` +${row.moreThreads}` : "";
  const name = `${textDirectionIsolate(row.name)}${row.name}${POP_DIRECTIONAL_ISOLATE}${more}`;
  return m(msg`Conflicts with ${{ name }}`);
}

export function worktreeConflictDetail(row: WorktreeConflictRow, m: M = mSource): string {
  const files =
    row.pathCount === 0
      ? null
      : m(
          msg`${plural(
            { count: row.pathCount },
            {
              one: part`${{ count: row.pathCount }} file`,
              other: part`${{ count: row.pathCount }} files`,
            },
          )}`,
        );
  return [row.folder, files].filter((text) => text !== null).join(" · ");
}

/** Stands after the listed paths, or in their place when Git names none. */
export function worktreeConflictUnlistedFiles(
  { paths, pathCount }: WorktreeConflictRow,
  m: M = mSource,
): string | null {
  if (pathCount === 0) return m(msg("A moved folder conflicts. Git does not name its files."));
  const count = pathCount - paths.length;
  if (count <= 0) return null;
  return m(
    msg`${plural(
      { count },
      {
        one: part`And ${{ count }} more file`,
        other: part`And ${{ count }} more files`,
      },
    )}`,
  );
}

function unavailableText(
  { requiredGitVersion }: NonNullable<WorktreeConflictsView["unavailable"]>,
  m: M = mSource,
): string {
  return requiredGitVersion === null
    ? m(msg("Conflicts with other worktrees can't be checked."))
    : m(
        msg`Conflicts with other worktrees can't be checked. This needs Git ${{ version: requiredGitVersion }} or newer.`,
      );
}

function notComparedText(
  { reason, worktreeCount: count }: WorktreeConflictsView["notCompared"][number],
  m: M = mSource,
): string {
  if (count === 0) return m(msg("Not compared with other worktrees. The check failed."));
  switch (reason) {
    case "limit":
      return m(
        msg`${plural(
          { count },
          {
            one: part`Not compared with ${{ count }} other worktree. Only the most recent ones are compared.`,
            other: part`Not compared with ${{ count }} other worktrees. Only the most recent ones are compared.`,
          },
        )}`,
      );
    case "not-captured":
      return m(
        msg`${plural(
          { count },
          {
            one: part`Not compared with ${{ count }} other worktree. A worktree is compared after a turn ends in it.`,
            other: part`Not compared with ${{ count }} other worktrees. A worktree is compared after a turn ends in it.`,
          },
        )}`,
      );
    case "failed":
      return m(
        msg`${plural(
          { count },
          {
            one: part`Not compared with ${{ count }} other worktree. The check failed.`,
            other: part`Not compared with ${{ count }} other worktrees. The check failed.`,
          },
        )}`,
      );
  }
}

/** What to say beside the conflicts, or in their place. */
export function worktreeConflictNotes(
  { unavailable, notCompared, conflicts }: WorktreeConflictsView,
  m: M = mSource,
): ReadonlyArray<string> {
  if (unavailable !== null) return [unavailableText(unavailable, m)];
  const notes = notCompared.map((entry) => notComparedText(entry, m));
  return conflicts.length === 0
    ? notes
    : [...notes, m(msg("Compares the files as they were when each thread's last turn ended."))];
}
