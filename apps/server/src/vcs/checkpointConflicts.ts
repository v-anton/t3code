import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { VcsProcessExitError, type VcsError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  gitVersionAtLeast,
  isolatedGitConfigEnv,
  privateObjectDirectoryEnv,
} from "./GitVcsDriverCore.ts";
import * as VcsDriver from "./VcsDriver.ts";

const operation = "GitVcsDriver.checkpoints.checkConflicts";

/** Git 2.42 crashes merging with `GIT_ATTR_SOURCE`, and 2.40 ignores it. */
const MINIMUM_GIT_MINOR = 43;
const TIMEOUT = "30 seconds";

/**
 * Newer than any history. Git walks newest commits first, so without a commit-graph an old date
 * makes it read one side's whole history before it sees the other side. Fixed, so a fork point
 * rebuilt for each side is one commit.
 */
const REBUILT_COMMIT_DATE = "@4102444800 +0000";

const OBJECTS_MISSING =
  /could not (?:read|parse)|unable to read|not a valid object|not something we can merge|unknown revision/i;

/**
 * Each revision as `<commit>` and one `^<parent>` line per parent, then the work tree, the object
 * format and the common directory. The format separates the two paths, which can hold newlines.
 */
const REPOSITORY = /^((?:\^?[0-9a-f]{40,64}\n)+)([^]+)\n(sha1|sha256)\n([^]+)\n$/;
const MERGED_TREE = /^[0-9a-f]{40,64}\0/;

/** `GIT_NO_LAZY_FETCH` is missing from the first releases of Git 2.43. */
const READ_ENV = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" };

type Unavailable = Extract<VcsDriver.VcsConflictCheck, { readonly _tag: "Unavailable" }>;

const unavailable = (reason: Exclude<Unavailable["reason"], "other">): Unavailable => ({
  _tag: "Unavailable",
  reason,
});

interface CheckpointCommit {
  readonly id: string;
  /** HEAD at capture; undefined before the first commit. */
  readonly head: string | undefined;
}

/**
 * Merges two checkpoints in a throwaway repository that borrows the real one's objects. The user's
 * repository is only read: merging in it would leave objects behind, fail when it is read-only and
 * run its merge drivers.
 */
export const make = (
  execute: VcsDriver.VcsDriver["Service"]["execute"],
  gitVersion: (cwd: string) => Effect.Effect<string, VcsError>,
  fileSystem: FileSystem.FileSystem,
  path: Path.Path,
  identity: NodeJS.ProcessEnv,
): VcsDriver.VcsCheckpointOps["checkConflicts"] => {
  // Untraced: every call runs inside checkConflicts' span.
  const git = Effect.fnUntraced(function* (
    cwd: string,
    args: ReadonlyArray<string>,
    env: NodeJS.ProcessEnv,
    expected = /^/,
    maxExitCode = 0,
  ) {
    const result = yield* execute({
      operation,
      cwd,
      args,
      env,
      allowNonZeroExit: true,
      maxOutputBytes: VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
      outputMode: "error",
    });
    // Before the exit code: Git 2.43 reports a merge even when it could not read the base's tree.
    if (OBJECTS_MISSING.test(result.stderr)) {
      return yield* Effect.fail(unavailable("objects-missing"));
    }
    if (result.exitCode <= maxExitCode && expected.test(result.stdout)) return result;
    if (result.stderr.includes("refusing to merge unrelated histories")) {
      return yield* Effect.fail(unavailable("no-common-ancestor"));
    }
    return yield* new VcsProcessExitError({
      operation,
      command: `git ${args[0]}`,
      cwd,
      exitCode: result.exitCode,
      detail: result.stderr.trim() || `git ${args[0]} returned no result.`,
    });
  });

  return Effect.fn(operation)(
    function* (input) {
      if (!gitVersionAtLeast(yield* gitVersion(input.cwd), MINIMUM_GIT_MINOR)) {
        return yield* Effect.fail(unavailable("git-too-old"));
      }

      const { a, b } = input;
      const forkPointRefs =
        a.forkPointRef === undefined || b.forkPointRef === undefined
          ? []
          : [a.forkPointRef, b.forkPointRef];
      const revisions = [a.checkpointRef, b.checkpointRef, ...forkPointRefs];
      const repository = yield* git(
        input.cwd,
        [
          "rev-parse",
          ...revisions.map((ref) => `${ref}^!`),
          "--path-format=absolute",
          "--show-toplevel",
          "--show-object-format",
          "--git-common-dir",
        ],
        READ_ENV,
        REPOSITORY,
      );
      const [, commits = "", topLevel = "", objectFormat = "", commonDir = ""] =
        REPOSITORY.exec(repository.stdout) ?? [];
      const [commitA, commitB, forkA, forkB] = commits
        .trimEnd()
        .split(/\n(?!\^)/)
        .map((lines): CheckpointCommit => {
          const [id = "", head] = lines.split("\n^");
          return { id, head };
        }) as [CheckpointCommit, CheckpointCommit, CheckpointCommit?, CheckpointCommit?];
      if (commitA.head === undefined || commitB.head === undefined) {
        return yield* Effect.fail(unavailable("no-commits"));
      }

      const sharedObjects = path.join(commonDir, "objects");
      const borrowsObjects = yield* fileSystem.exists(
        path.join(sharedObjects, "info", "alternates"),
      );
      const objectDirectories = borrowsObjects
        ? (yield* git(input.cwd, ["count-objects", "-v"], READ_ENV)).stdout
        : "";

      const scratch = yield* Effect.acquireRelease(
        fileSystem.makeTempDirectory({ prefix: "t3code-conflict-check-" }),
        (directory) =>
          fileSystem.remove(directory, { recursive: true }).pipe(Effect.ignore({ log: "Warn" })),
      );
      const platform = yield* HostProcess.Platform;
      const isolatedConfig = isolatedGitConfigEnv(platform);
      const privateObjects = path.join(scratch, "objects");
      yield* fileSystem.makeDirectory(privateObjects);
      yield* fileSystem.makeDirectory(path.join(scratch, "refs"));
      yield* fileSystem.writeFileString(path.join(scratch, "HEAD"), "ref: refs/heads/none\n");
      yield* fileSystem.writeFileString(
        path.join(scratch, "config"),
        [
          "[core]",
          "repositoryFormatVersion = 1",
          "bare = true",
          `attributesFile = ${isolatedConfig.GIT_CONFIG_GLOBAL}`,
          "[extensions]",
          `objectFormat = ${objectFormat}`,
          "",
        ].join("\n"),
      );
      // Tells Git where a shallow clone's history was cut, so it does not look for the rest.
      const shallow = path.join(commonDir, "shallow");
      if (yield* fileSystem.exists(shallow)) {
        yield* fileSystem.copyFile(shallow, path.join(scratch, "shallow"));
      }

      const inherited = Object.keys(yield* HostProcess.Environment);
      const env: NodeJS.ProcessEnv = {
        ...Object.fromEntries(
          inherited.filter((name) => /^GIT_/i.test(name)).map((name) => [name, undefined]),
        ),
        ...isolatedConfig,
        ...identity,
        ...privateObjectDirectoryEnv(platform, privateObjects, sharedObjects, objectDirectories),
        ...READ_ENV,
        GIT_AUTHOR_DATE: REBUILT_COMMIT_DATE,
        GIT_COMMITTER_DATE: REBUILT_COMMIT_DATE,
        GIT_DIR: scratch,
        // Git finds checked out submodules through it, so one side merely ahead is no conflict.
        GIT_WORK_TREE: topLevel,
        GIT_ATTR_SOURCE: commitA.id,
      };
      // The commit "commit everything" would have made. A checkpoint's other parent is the one
      // before it, which would make an abandoned branch part of this side's history.
      const rebuild = (commit: CheckpointCommit, forkPoint?: string) =>
        git(
          topLevel,
          [
            "commit-tree",
            `${commit.id}^{tree}`,
            ...[commit.head, forkPoint].flatMap((parent) =>
              parent === undefined ? [] : ["-p", parent],
            ),
            "-m",
            "t3 conflict check",
          ],
          env,
        ).pipe(Effect.map((result) => result.stdout.trim()));
      // Only while both sides still build on the commit it was taken on. A side that switched away
      // holds other files, where edits it never had would pass for edits it undid.
      const sharesForkPoint =
        forkA?.head !== undefined &&
        forkA.head === forkB?.head &&
        (yield* git(
          topLevel,
          ["merge-base", "--octopus", forkA.head, commitA.head, commitB.head],
          env,
          /^/,
          // Exits 1 when they share no history.
          1,
        )).stdout.trim() === forkA.head;
      const rebuiltForkA = sharesForkPoint ? yield* rebuild(forkA) : undefined;
      const rebuiltForkB =
        sharesForkPoint && forkB?.id !== forkA.id ? yield* rebuild(forkB) : rebuiltForkA;
      const [sideA, sideB] = yield* Effect.all(
        [rebuild(commitA, rebuiltForkA), rebuild(commitB, rebuiltForkB)],
        { concurrency: 2 },
      );

      // Git prints paths relative to its folder, so this runs at the root of the work tree.
      const merge = yield* git(
        topLevel,
        ["merge-tree", "--write-tree", "-z", "--name-only", "--no-messages", sideA, sideB],
        env,
        // Exit 1 also means Git could not read a commit; only a merge prints a tree.
        MERGED_TREE,
        1,
      );
      if (merge.exitCode === 0) return { _tag: "Clean" } as const;
      // A file in the way of a folder is listed as `<path>~<side>`, numbered if that name is taken.
      const sideSuffix = new RegExp(`~(?:${sideA}|${sideB})(?:_\\d+)?$`);
      const paths = merge.stdout
        .split("\0")
        .slice(1)
        .filter((entry) => entry !== "")
        .map((entry) => entry.replace(sideSuffix, ""));
      return { _tag: "Conflicts", paths: [...new Set(paths)].toSorted() } as const;
    },
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.fail(unavailable("timeout")),
    }),
    Effect.catch((error: Unavailable | VcsError | PlatformError.PlatformError) =>
      Effect.succeed<VcsDriver.VcsConflictCheck>(
        error._tag === "Unavailable"
          ? error
          : { _tag: "Unavailable", reason: "other", cause: error },
      ),
    ),
  );
};
