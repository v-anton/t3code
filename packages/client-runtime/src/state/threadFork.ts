import type { EnvironmentId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import {
  ORCHESTRATION_V2_SHARED_WORKSPACE_RESTORE_CODE,
  OrchestrationV2DispatchCommandError,
  OrchestrationV2ForkIsolationRefusalCode,
  type OrchestrationV2AppThread,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ThreadForkWorkspace,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import type { ServerConfig } from "@t3tools/contracts/server";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, mSource, type M } from "gt-i18n";

import { thrownErrorMessage } from "../errors/translatable.ts";
import { ThreadForkIsolationUnsupportedError } from "../operations/commands.ts";
import type { EnvironmentProject, EnvironmentThread, EnvironmentThreadShell } from "./models.ts";
import { isScratchProject } from "./projects.ts";
import { findRevertCheckpoint } from "./threadCheckpoints.ts";
import { isRepositoryCheckpointScope } from "./threadRepositories.ts";

type ForkWorkspaceChoices = readonly [
  OrchestrationV2ThreadForkWorkspace,
  ...ReadonlyArray<OrchestrationV2ThreadForkWorkspace>,
];

/**
 * Where a fork of `source` can work, the default first. A single choice needs no menu, so what has
 * not loaded yet leaves both: guessing `shared` would let the fork change its source's files
 * unasked, while an `isolated` that cannot work is refused with its reason.
 */
export function forkWorkspaceChoices(input: {
  readonly config:
    | {
        readonly environment: {
          readonly capabilities: Pick<
            ServerConfig["environment"]["capabilities"],
            "isolatedThreadForks"
          >;
        };
        readonly scratchWorkspaceRoot?: string | null | undefined;
      }
    | null
    | undefined;
  /** The project folder's. A deleted worktree reads as no repository, so its status says nothing. */
  readonly isGitRepo: boolean | undefined;
  readonly project:
    | (Parameters<typeof isScratchProject>[0] & {
        readonly trackedFolders?: ReadonlyArray<unknown> | undefined;
      })
    | null
    | undefined;
  readonly source:
    | {
        readonly worktreePath: string | null;
        readonly lineage: Pick<OrchestrationV2AppThread["lineage"], "sideChat">;
      }
    | null
    | undefined;
  readonly checkpointScopes:
    | ReadonlyArray<Pick<OrchestrationV2CheckpointScope, "repositoryPath">>
    | undefined;
}): ForkWorkspaceChoices {
  const { config, project, source } = input;
  if (
    source == null ||
    (config != null && config.environment.capabilities.isolatedThreadForks !== true) ||
    input.isGitRepo === false ||
    (project != null && isScratchProject(project, config?.scratchWorkspaceRoot)) ||
    (project?.trackedFolders?.length ?? 0) > 0 ||
    input.checkpointScopes?.some(isRepositoryCheckpointScope) === true ||
    // The server saves no files for a side chat, so its replies have none to start from.
    source.lineage.sideChat === true
  ) {
    return ["shared"];
  }
  return source.worktreePath === null ? ["shared", "isolated"] : ["isolated", "shared"];
}

/**
 * `forkWorkspaceChoices` for a fork made from the open thread, from what its screen already
 * subscribes to. `sourceThreadId` is the thread the forked response belongs to.
 */
export function readForkWorkspaceChoices(
  registry: AtomRegistry.AtomRegistry,
  atoms: {
    readonly configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>;
    readonly projectAtom: (ref: ScopedProjectRef) => Atom.Atom<EnvironmentProject | null>;
    readonly threadShellAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThreadShell | null>;
    readonly threadAtom: (ref: ScopedThreadRef) => Atom.Atom<EnvironmentThread | null>;
    readonly vcsStatusAtom: (target: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly cwd: string };
    }) => Atom.Atom<AsyncResult.AsyncResult<VcsStatusResult, unknown>>;
  },
  threadRef: ScopedThreadRef,
  sourceThreadId: ThreadId,
): ForkWorkspaceChoices {
  const { environmentId } = threadRef;
  const projection = registry.get(atoms.threadAtom(threadRef))?.projection;
  const thread = projection?.thread ?? registry.get(atoms.threadShellAtom(threadRef));
  if (thread === null) return ["shared"];
  const config = registry.get(atoms.configValueAtom(environmentId));
  const project = registry.get(atoms.projectAtom({ environmentId, projectId: thread.projectId }));
  const cwd = thread.worktreePath === null ? project?.workspaceRoot : undefined;
  const status = cwd
    ? registry.get(atoms.vcsStatusAtom({ environmentId, input: { cwd } }))
    : undefined;
  return forkWorkspaceChoices({
    config,
    isGitRepo: status && AsyncResult.getOrElse(status, () => undefined)?.isRepo,
    project,
    source:
      registry.get(atoms.threadShellAtom({ environmentId, threadId: sourceThreadId })) ?? thread,
    checkpointScopes: projection?.checkpointScopes,
  });
}

export const FORK_WORKSPACE_COPY = {
  isolated: {
    label: msg("New worktree"),
    description: msg("Own copy of the files at this point"),
  },
  shared: {
    label: msg("Same checkout"),
    description: msg("Both threads change the same files"),
  },
} as const satisfies Record<
  OrchestrationV2ThreadForkWorkspace,
  { readonly label: string; readonly description: string }
>;

/** Whether the fork still waits for the worktree it asked for, being prepared or failed. */
export function forkWorktreePending(
  thread: Pick<OrchestrationV2AppThread, "forkWorkspace"> | null | undefined,
): boolean {
  return thread?.forkWorkspace !== undefined && thread.forkWorkspace.status !== "ready";
}

/** Whether a thread can move to the project it is in: a fork whose worktree failed works nowhere yet. */
export function canMoveToOwnProject(
  workspace: { readonly worktreePath: string | null } | null,
  thread: Pick<OrchestrationV2AppThread, "forkWorkspace"> | null | undefined,
): boolean {
  return (
    (workspace !== null && workspace.worktreePath !== null) ||
    thread?.forkWorkspace?.status === "failed"
  );
}

/**
 * The saved files a rewind to `turnCount` goes back to, when a fork can start from them instead.
 * The conversation comes along, except before the first message of a thread that continues
 * another: that part lives in the other thread, so the server refuses the fork.
 */
export function findRewindForkCheckpoint(
  projection:
    | (Pick<OrchestrationV2ThreadProjection, "checkpoints" | "checkpointScopes"> & {
        readonly thread: Pick<OrchestrationV2AppThread, "forkedFrom" | "historyOrigin">;
      })
    | null
    | undefined,
  turnCount: number,
) {
  const checkpoint = findRevertCheckpoint(projection, turnCount);
  if (
    projection == null ||
    checkpoint?.status !== "ready" ||
    checkpoint.conversationOnly === true ||
    (checkpoint.runId === null &&
      (projection.thread.forkedFrom !== null || projection.thread.historyOrigin === "v1_import"))
  ) {
    return undefined;
  }
  return checkpoint;
}

/** The turns `findRewindForkCheckpoint` answers for, by the run each one ends with. */
export function rewindForkTurnCounts(
  projection: NonNullable<Parameters<typeof findRewindForkCheckpoint>[0]>,
): ReadonlyMap<RunId | null, number> {
  const turnCounts = new Map<RunId | null, number>();
  if (findRewindForkCheckpoint(projection, 0) !== undefined) turnCounts.set(null, 0);
  for (const { runId, appRunOrdinal, status, conversationOnly } of projection.checkpoints) {
    if (runId === null || appRunOrdinal === null || status === "stale") continue;
    if (status === "ready" && conversationOnly !== true) turnCounts.set(runId, appRunOrdinal);
    else turnCounts.delete(runId);
  }
  return turnCounts;
}

const isDispatchCommandError = Schema.is(OrchestrationV2DispatchCommandError);
const isIsolationUnsupportedError = Schema.is(ThreadForkIsolationUnsupportedError);
const isForkRefusalCode = Schema.is(OrchestrationV2ForkIsolationRefusalCode);

const FORK_REFUSALS: Record<OrchestrationV2ForkIsolationRefusalCode, string> = {
  fork_isolation_not_git: msg(
    "This project is not a Git repository, so a fork cannot get its own worktree.",
  ),
  fork_isolation_multiple_repositories: msg(
    "This thread works in several repositories, so a fork cannot get its own worktree yet.",
  ),
  fork_isolation_worktree_layout: msg(
    "This project lays out its worktrees with its own command, so a fork cannot get its own worktree yet.",
  ),
  fork_isolation_submodules: msg(
    "This project contains Git submodules or nested repositories, whose files a fork's own worktree would miss.",
  ),
  fork_isolation_no_commits: msg(
    "This repository had no commits at this point, so a fork cannot get its own worktree.",
  ),
  fork_isolation_checkpoint_unavailable: msg(
    "The files at this point were not saved, so a fork cannot get its own worktree with them.",
  ),
  fork_isolation_side_chat: msg("A side chat always works in its thread's folder."),
};

/** Why a fork was refused, or null for a failure that leaves open whether it was made. */
export function forkRefusalMessage(error: unknown, resolve: M = mSource): string | null {
  if (isDispatchCommandError(error) && isForkRefusalCode(error.code)) {
    return resolve(FORK_REFUSALS[error.code]);
  }
  return isDispatchCommandError(error) || isIsolationUnsupportedError(error)
    ? thrownErrorMessage(error, resolve)
    : null;
}

/** What to show for any failed fork. */
export function forkErrorMessage(error: unknown, resolve: M = mSource): string | null {
  return forkRefusalMessage(error, resolve) ?? thrownErrorMessage(error, resolve);
}

/** Whether the server kept the files because another thread works in the same checkout. */
export function isSharedWorkspaceRestoreRefusal(error: unknown): boolean {
  return (
    isDispatchCommandError(error) && error.code === ORCHESTRATION_V2_SHARED_WORKSPACE_RESTORE_CODE
  );
}
