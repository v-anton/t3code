import * as Effect from "effect/Effect";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import { VcsProcessExitError, type VcsError } from "@t3tools/contracts/vcs";
import * as HostProcess from "@t3tools/shared/HostProcess";

import {
  gitVersionAtLeast,
  isolatedGitConfigEnv,
  privateObjectDirectoryEnv,
} from "./GitVcsDriverCore.ts";
import * as VcsDriver from "./VcsDriver.ts";

/** Git 2.42 crashes merging with `GIT_ATTR_SOURCE`, and 2.40 ignores it. */
const MINIMUM_GIT_MINOR = 43;
export const MINIMUM_GIT_VERSION = `2.${MINIMUM_GIT_MINOR}`;
const TIMEOUT = "30 seconds";
/** A branch with more is a vendored tree or a rewrite: listing it says little and costs memory. */
const MAX_BRANCH_PATHS = 20_000;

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
const LIST_PATHS = [
  "-c",
  "diff.relative=false",
  "diff-tree",
  "-r",
  "-z",
  "--no-renames",
  "--ignore-submodules=none",
];

/** `GIT_NO_LAZY_FETCH` is missing from the first releases of Git 2.43. */
const READ_ENV = { LC_ALL: "C", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "none" };

type Unavailable = VcsDriver.VcsConflictsUnavailable;

const unavailable = (reason: Exclude<Unavailable["reason"], "other">): Unavailable => ({
  _tag: "Unavailable",
  reason,
});

/** Turns a failure into the answer that nothing is known. */
const orUnavailable = <A, R>(
  effect: Effect.Effect<A, Unavailable | VcsError | PlatformError.PlatformError, R>,
): Effect.Effect<A | Unavailable, never, R> =>
  effect.pipe(
    Effect.timeoutOrElse({
      duration: TIMEOUT,
      orElse: () => Effect.fail(unavailable("timeout")),
    }),
    Effect.catch((error) =>
      Effect.succeed<Unavailable>(
        error._tag === "Unavailable"
          ? error
          : { _tag: "Unavailable", reason: "other", cause: error },
      ),
    ),
  );

interface CheckpointCommit {
  readonly id: string;
  /** HEAD at capture; undefined before the first commit. */
  readonly head: string | undefined;
}

const share = (a: ReadonlySet<string>, b: ReadonlySet<string>) => {
  const [fewer, more] = a.size < b.size ? [a, b] : [b, a];
  for (const entry of fewer) if (more.has(entry)) return true;
  return false;
};

/**
 * Whether what two branches changed themselves can conflict: in the same path, with a file where
 * the other needs a folder, or with a file added to a folder the other moved. False needs no merge.
 */
export const branchChangesMeet = (
  { own: a }: VcsDriver.VcsBranchChanges,
  { own: b }: VcsDriver.VcsBranchChanges,
) =>
  a === null ||
  b === null ||
  share(a.paths, b.paths) ||
  share(a.paths, b.folders) ||
  share(a.folders, b.paths) ||
  share(a.drained, b.filled) ||
  share(a.filled, b.drained);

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
): Pick<
  VcsDriver.VcsCheckpointOps,
  "checkConflicts" | "readBranchChanges" | "checkBranchConflicts"
> => {
  // Untraced: every call runs inside its operation's span.
  const gitFor = (operation: string) =>
    Effect.fnUntraced(function* (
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

  const requireGit = Effect.fnUntraced(function* (cwd: string) {
    if (!gitVersionAtLeast(yield* gitVersion(cwd), MINIMUM_GIT_MINOR)) {
      return yield* Effect.fail(unavailable("git-too-old"));
    }
  });

  const checkConflicts: VcsDriver.VcsCheckpointOps["checkConflicts"] = Effect.fn(
    "GitVcsDriver.checkpoints.checkConflicts",
  )(
    function* (input) {
      const git = gitFor("GitVcsDriver.checkpoints.checkConflicts");
      yield* requireGit(input.cwd);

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
        LC_ALL: "C",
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
    orUnavailable,
  );

  const readBranchChanges: VcsDriver.VcsCheckpointOps["readBranchChanges"] = Effect.fn(
    "GitVcsDriver.checkpoints.readBranchChanges",
  )(function* ({ cwd, checkpointRef }) {
    const git = gitFor("GitVcsDriver.checkpoints.readBranchChanges");
    yield* requireGit(cwd);
    // The remotes' default branches: a local one can hold work nobody else has.
    const refs = yield* git(
      cwd,
      [
        "for-each-ref",
        "--format=%(refname) %(objectname) %(parent)",
        checkpointRef,
        "refs/remotes/*/HEAD",
      ],
      READ_ENV,
    );
    const rows = refs.stdout.split("\n").map((line) => line.split(" "));
    const [, commit, head] = rows.find(([ref]) => ref === checkpointRef) ?? [];
    if (commit === undefined) return yield* Effect.fail(unavailable("objects-missing"));
    if (!head) return yield* Effect.fail(unavailable("no-commits"));
    const changes = (own: VcsDriver.VcsBranchChanges["own"]): VcsDriver.VcsBranchChanges => ({
      _tag: "BranchChanges",
      commit: CheckpointRef.make(commit),
      own,
    });
    const defaultBranches = rows.flatMap(([ref, tip]) =>
      ref?.startsWith("refs/remotes/") && tip ? [tip] : [],
    );
    if (defaultBranches.length === 0) return changes(null);
    // Exits 1 when they share no history.
    const mergeBase = yield* git(cwd, ["merge-base", head, ...defaultBranches], READ_ENV, /^/, 1);
    const base = mergeBase.stdout.trim();
    if (base === "") return changes(null);
    const listed = yield* git(cwd, [...LIST_PATHS, "--name-status", base, commit], READ_ENV).pipe(
      Effect.map((result) => result.stdout.split("\0")),
      Effect.catchTags({ VcsProcessOutputLimitError: () => Effect.succeed(null) }),
    );
    if (listed === null || listed.length > 2 * MAX_BRANCH_PATHS) return changes(null);

    const paths = new Set<string>();
    const folders = new Set<string>();
    const drained = new Set<string>();
    const filled = new Set<string>();
    for (let index = 0; index + 1 < listed.length; index += 2) {
      const status = listed[index];
      const changed = listed[index + 1] ?? "";
      paths.add(changed);
      let end = changed.lastIndexOf("/");
      if (status === "D" && end > 0) drained.add(changed.slice(0, end));
      for (; end > 0; end = changed.lastIndexOf("/", end - 1)) {
        folders.add(changed.slice(0, end));
        if (status === "A") filled.add(changed.slice(0, end));
      }
    }
    return changes({ base, paths, folders, drained, filled });
  }, orUnavailable);

  const checkBranchConflicts: VcsDriver.VcsCheckpointOps["checkBranchConflicts"] = Effect.fn(
    "GitVcsDriver.checkpoints.checkBranchConflicts",
  )(function* ({ cwd, a, b, forkPointRef }) {
    const side = (branch: VcsDriver.VcsBranchChanges): VcsDriver.VcsConflictSide => ({
      checkpointRef: branch.commit,
      ...(forkPointRef === undefined ? {} : { forkPointRef }),
    });
    const check = yield* checkConflicts({ cwd, a: side(a), b: side(b) });
    const [ownA, ownB] = [a.own, b.own];
    if (check._tag !== "Conflicts" || ownA === null || ownB === null || ownA.base === ownB.base) {
      return check;
    }
    const byBoth = (path: string) => ownA.paths.has(path) && ownB.paths.has(path);
    if (check.paths.every(byBoth)) return check;
    const between = yield* gitFor("GitVcsDriver.checkpoints.checkBranchConflicts")(
      cwd,
      [...LIST_PATHS, "--name-only", ownA.base, ownB.base],
      READ_ENV,
    );
    const changedByDefaultBranch = new Set(between.stdout.split("\0"));
    // Left out only with proof: a conflict nobody is told about is worse than one too many.
    const paths = check.paths.filter((path) => byBoth(path) || !changedByDefaultBranch.has(path));
    return paths.length === 0
      ? ({ _tag: "Clean" } as const)
      : ({ _tag: "Conflicts", paths } as const);
  }, orUnavailable);

  return { checkConflicts, readBranchChanges, checkBranchConflicts };
};
