import { GitRefName, type ProjectId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ThreadLaunchWorkspaceStrategy } from "@t3tools/contracts/orchestrationV2";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpWorkspaceStrategy,
} from "@t3tools/contracts/orchestratorMcp";
import type { TaskFolderError } from "@t3tools/contracts/workspaceFolders";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";

function worktreeCheckHint(
  error:
    | ThreadLaunch.ThreadLaunchBaseRefError
    | ThreadLaunch.ThreadLaunchBranchExistsError
    | ThreadLaunch.ThreadLaunchBranchConflictError
    | ThreadLaunch.ThreadLaunchNotRepositoryError
    | ThreadLaunch.ThreadLaunchRepositoryUnusableError
    | TaskFolderError,
  strategy: { readonly startFromOrigin?: boolean | undefined },
) {
  if (error._tag === "TaskFolderError")
    return "Pass `repositories` paths from the project's tracked Git folders.";
  if (error._tag === "ThreadLaunchRepositoryUnusableError")
    return `Fix the repository's Git configuration, or use workspaceStrategy: {type: "root"}.`;
  if (error._tag === "ThreadLaunchNotRepositoryError")
    return `Use workspaceStrategy: {type: "root"}, or pass the projectId of a Git repository.`;
  if (error._tag === "ThreadLaunchBranchExistsError")
    return "Pass a branch name that does not exist yet, or omit branch to get a generated name.";
  if (error._tag === "ThreadLaunchBranchConflictError") {
    const sibling = error.branch.replaceAll("/", "-");
    return `Use a name that does not nest under or contain an existing branch${
      sibling === error.branch ? "" : `, such as "${sibling}"`
    }.`;
  }
  return `Pass a branch, tag, or commit that exists there${
    strategy.startFromOrigin === true
      ? "; no remote of the project has it either."
      : ", or set startFromOrigin:true if it exists only on a remote."
  }`;
}

/**
 * Require project worktrees so launches cannot target arbitrary host directories. Returns the
 * path Git registered, so the thread stays bound to that worktree.
 */
export const projectWorktreePath = Effect.fn("mcp.assertProjectWorktree")(function* (
  workspaceRoot: string,
  worktreePath: string,
) {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const real = (path: string) => fileSystem.realPath(path).pipe(Effect.orElseSucceed(() => null));
  const registered = yield* git
    .listWorktreePaths(workspaceRoot)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
  const requested = yield* real(worktreePath);
  for (const candidate of registered) {
    if (requested !== null && (yield* real(candidate)) === requested) return candidate;
  }
  return yield* new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "worktreePath must be one of the project's git worktrees. t3_worktree_list shows them.",
  });
});

// Anchored to the fatal line: other diagnostics, such as a dubious-ownership refusal, quote the path.
const NON_REPOSITORY_FATAL =
  /^fatal: (?:not a git repository|gitfile does not point to a valid repository)/im;

/** Branches from the checkout's current branch, as the composer does; a checkout with no commit or a detached HEAD stays shared. */
export const defaultWorktreeStrategy = Effect.fn("mcp.defaultWorktreeStrategy")(function* (
  workspaceRoot: string,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy | undefined,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver
> {
  const git = yield* GitVcsDriver.GitVcsDriver;
  const unreadable = new OrchestratorMcpFailure({
    code: "orchestration_error",
    message:
      "Could not read the project's current branch for the new worktree. No thread was created. Retry, or pass workspaceStrategy.",
  });
  const commit = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      // Not peeled: a branch whose tip object is missing still resolves, so only an unborn HEAD exits 1.
      args: ["rev-parse", "--verify", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  // Only Git saying "no commit yet" (exit 1) or "not a repository" keeps the launch shared.
  if (commit?.exitCode === 1 || (commit !== null && NON_REPOSITORY_FATAL.test(commit.stderr)))
    return undefined;
  if (commit?.exitCode !== 0) return yield* unreadable;
  // symbolic-ref skips the index, so a held index lock cannot drop the launch into the shared checkout.
  const head = yield* git
    .execute({
      operation: "mcp.defaultWorktreeStrategy",
      cwd: workspaceRoot,
      args: ["symbolic-ref", "--quiet", "--short", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    })
    .pipe(Effect.orElseSucceed(() => null));
  if (head?.exitCode === 1) return undefined;
  const branch = head?.exitCode === 0 ? head.stdout.trim() : "";
  if (branch.length === 0) return yield* unreadable;
  return { type: "worktree" as const, baseRef: branch };
});

/**
 * Where an agent's new thread or task runs, from what the agent asked for: an existing worktree
 * must belong to the project, and a new one without `baseRef` starts at the default branch.
 */
export const agentWorkspaceStrategy = Effect.fn("mcp.agentWorkspaceStrategy")(function* (
  workspaceRoot: string,
  requested: OrchestratorMcpWorkspaceStrategy,
): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  GitVcsDriver.GitVcsDriver | FileSystem.FileSystem
> {
  if (requested.type === "root") return requested;
  if (requested.type === "existing_worktree")
    return {
      ...requested,
      worktreePath: yield* projectWorktreePath(workspaceRoot, requested.worktreePath),
    };
  if (requested.baseRef !== undefined) return { ...requested, baseRef: requested.baseRef };
  const git = yield* GitVcsDriver.GitVcsDriver;
  const remoteDefault = yield* git.resolvePrimaryRemoteName(workspaceRoot).pipe(
    Effect.flatMap((remoteName) =>
      git
        .resolveDefaultBranchName(workspaceRoot, remoteName)
        .pipe(
          Effect.map((branch) =>
            branch === null ? null : GitRefName.make(`${remoteName}/${branch}`),
          ),
        ),
    ),
    Effect.orElseSucceed(() => null),
  );
  if (remoteDefault !== null) return { ...requested, baseRef: remoteDefault };
  const fallback = yield* defaultWorktreeStrategy(workspaceRoot);
  return {
    ...requested,
    baseRef: fallback?.type === "worktree" ? fallback.baseRef : GitRefName.make("HEAD"),
  };
});

/**
 * Rejects an unresolved base ref or a blocked branch name while the agent can still fix the call;
 * the worktree itself is made later. An omitted `startFromOrigin` follows the new-worktree setting,
 * as the composer does. Otherwise a stale local branch silently becomes the base.
 */
export const checkedAgentWorkspace = Effect.fn("mcp.checkedAgentWorkspace")(function* (input: {
  readonly projectId: ProjectId;
  readonly strategy: OrchestrationV2ThreadLaunchWorkspaceStrategy;
  readonly startFromOriginByDefault: boolean;
  /** What did not happen, such as "No thread was created." */
  readonly refused: string;
}): Effect.fn.Return<
  OrchestrationV2ThreadLaunchWorkspaceStrategy,
  OrchestratorMcpFailure,
  ThreadLaunch.ThreadLaunchService
> {
  if (input.strategy.type !== "worktree") return input.strategy;
  const strategy = {
    ...input.strategy,
    startFromOrigin: input.strategy.startFromOrigin ?? input.startFromOriginByDefault,
  };
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  yield* launches
    .checkWorktreeBase({ projectId: input.projectId, workspaceStrategy: strategy })
    .pipe(
      Effect.mapError(
        (error) =>
          new OrchestratorMcpFailure({
            code: "invalid_request",
            message: `${error.message} ${input.refused} ${worktreeCheckHint(error, strategy)}`,
          }),
      ),
    );
  return strategy;
});
