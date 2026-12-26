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
export const MINIMUM_GIT_MINOR = 43;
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
const LIST_CHANGES = [
  "-c",
  "diff.relative=false",
  "diff-tree",
  "-r",
  "-z",
  "--ignore-submodules=none",
  "--name-status",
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

type BranchPaths = NonNullable<VcsDriver.VcsBranchChanges["own"]>;

const describeBranch = (
  base: string,
  changes: ReadonlyArray<readonly [path: string, status: string]>,
): BranchPaths => {
  const folders = new Set<string>();
  const drained = new Set<string>();
  const filled = new Set<string>();
  for (const [path, status] of changes) {
    for (let end = path.lastIndexOf("/"); end > 0; end = path.lastIndexOf("/", end - 1)) {
      const folder = path.slice(0, end);
      folders.add(folder);
      if (status === "D") drained.add(folder);
      if (status === "A") filled.add(folder);
    }
  }
  return { base, paths: new Map(changes), folders, drained, filled };
};

/** The folder that holds a file or folder, with its slash. Empty for the root. */
const parentOf = (name: string) => name.slice(0, name.lastIndexOf("/", name.length - 2) + 1);

/** The same changes, only under the other names their paths have across the renames. */
const underOtherNames = (own: BranchPaths, renames: VcsDriver.VcsRenames): BranchPaths =>
  describeBranch(
    own.base,
    [...own.paths].flatMap(([path, status]) => {
      const names = [...(renames.get(path) ?? [])];
      let folder = path;
      do {
        folder = parentOf(folder);
        for (const other of renames.get(folder) ?? [])
          names.push(other + path.slice(folder.length));
      } while (folder !== "");
      return names.map((name) => [name, status] as const);
    }),
  );

const share = (
  a: ReadonlySet<string> | ReadonlyMap<string, string>,
  b: ReadonlySet<string> | ReadonlyMap<string, string>,
) => {
  const [fewer, more] = a.size < b.size ? [a, b] : [b, a];
  for (const entry of fewer.keys()) if (more.has(entry)) return true;
  return false;
};

const pathsMeet = (a: BranchPaths, b: BranchPaths) =>
  share(a.paths, b.paths) ||
  share(a.paths, b.folders) ||
  share(a.folders, b.paths) ||
  share(a.drained, b.filled) ||
  share(a.filled, b.drained);

/**
 * Whether what two branches changed themselves can conflict: in the same path, with a file where
 * the other needs a folder, or with a file added to a folder the other moved. False needs no merge,
 * once `renames` holds what the default branch renamed between their bases.
 */
export const branchChangesMeet = (
  { own: a }: Pick<VcsDriver.VcsBranchChanges, "own">,
  { own: b }: Pick<VcsDriver.VcsBranchChanges, "own">,
  renames: VcsDriver.VcsRenames = new Map(),
) =>
  a === null ||
  b === null ||
  pathsMeet(a, b) ||
  (renames.size > 0 &&
    (pathsMeet(underOtherNames(a, renames), b) || pathsMeet(a, underOtherNames(b, renames))));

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
  | "checkConflicts"
  | "readBranchChanges"
  | "readSharedCommit"
  | "readChangesSince"
  | "readRenames"
  | "checkBranchConflicts"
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
    orUnavailable,
  );

  /** See `readSharedCommit`. Commits after the first count as one merged branch. */
  const readBase = (git: ReturnType<typeof gitFor>, cwd: string, commits: ReadonlyArray<string>) =>
    // Exits 1 when they share no history.
    git(cwd, ["merge-base", "--all", ...commits], READ_ENV, /^/, 1).pipe(
      Effect.map(({ stdout }) => {
        const bases = stdout.trim().split("\n");
        return bases.length === 1 && bases[0] ? bases[0] : null;
      }),
    );

  const readOwn = Effect.fnUntraced(function* (
    git: ReturnType<typeof gitFor>,
    { cwd, base, commit }: { readonly cwd: string; readonly base: string; readonly commit: string },
  ) {
    const listed = yield* git(cwd, [...LIST_CHANGES, "--no-renames", base, commit], READ_ENV).pipe(
      Effect.map((result) => result.stdout.split("\0")),
      Effect.catchTags({ VcsProcessOutputLimitError: () => Effect.succeed(null) }),
    );
    if (listed === null || listed.length > 2 * MAX_BRANCH_PATHS) return null;
    const paths: Array<readonly [string, string]> = [];
    for (let index = 0; index + 1 < listed.length; index += 2) {
      paths.push([listed[index + 1]!, listed[index]!]);
    }
    return describeBranch(base, paths);
  });

  const readSharedCommit: VcsDriver.VcsCheckpointOps["readSharedCommit"] = Effect.fn(
    "GitVcsDriver.checkpoints.readSharedCommit",
  )(function* ({ cwd, heads }) {
    return yield* readBase(gitFor("GitVcsDriver.checkpoints.readSharedCommit"), cwd, heads);
  }, orUnavailable);

  const readChangesSince: VcsDriver.VcsCheckpointOps["readChangesSince"] = Effect.fn(
    "GitVcsDriver.checkpoints.readChangesSince",
  )(function* (input) {
    return { own: yield* readOwn(gitFor("GitVcsDriver.checkpoints.readChangesSince"), input) };
  }, orUnavailable);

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
      head,
      own,
    });
    const defaultBranches = rows.flatMap(([ref, tip]) =>
      ref?.startsWith("refs/remotes/") && tip ? [tip] : [],
    );
    if (defaultBranches.length === 0) return changes(null);
    const base = yield* readBase(git, cwd, [head, ...defaultBranches]);
    if (base === null) return changes(null);
    return changes(yield* readOwn(git, { cwd, base, commit }));
  }, orUnavailable);

  const readChangesBetween = Effect.fnUntraced(function* (
    git: ReturnType<typeof gitFor>,
    { cwd, from, to }: { readonly cwd: string; readonly from: string; readonly to: string },
  ) {
    // Without a limit: Git does not say when it gave up, and a missed rename reads as no conflict.
    const listed = yield* git(cwd, [...LIST_CHANGES, "-M", "-l0", from, to], READ_ENV);
    const fields = listed.stdout.split("\0");
    const paths = new Set<string>();
    const renames = new Map<string, Set<string>>();
    const link = (a: string, b: string) => {
      renames.set(a, (renames.get(a) ?? new Set()).add(b));
      renames.set(b, (renames.get(b) ?? new Set()).add(a));
    };
    for (let index = 0; index + 1 < fields.length; index += 2) {
      const path = fields[index + 1]!;
      paths.add(path);
      if (!fields[index]!.startsWith("R")) continue;
      index += 1;
      const renamed = fields[index + 1]!;
      paths.add(renamed);
      link(path, renamed);
      // The folders moved with it, up to where their own names differ, as Git's merge sees it.
      let [a, b] = [parentOf(path), parentOf(renamed)];
      while (a !== b) {
        link(a, b);
        const [aboveA, aboveB] = [parentOf(a), parentOf(b)];
        if (a.slice(aboveA.length) !== b.slice(aboveB.length)) break;
        [a, b] = [aboveA, aboveB];
      }
    }
    return { paths, renames };
  });

  const readRenames: VcsDriver.VcsCheckpointOps["readRenames"] = Effect.fn(
    "GitVcsDriver.checkpoints.readRenames",
  )(function* (input) {
    const git = gitFor("GitVcsDriver.checkpoints.readRenames");
    return (yield* readChangesBetween(git, input)).renames;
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
    if (check.paths.every((path) => ownA.paths.has(path) && ownB.paths.has(path))) return check;
    const defaultBranch = yield* readChangesBetween(
      gitFor("GitVcsDriver.checkpoints.checkBranchConflicts"),
      { cwd, from: ownA.base, to: ownB.base },
    );
    const isChangedBy = (own: BranchPaths) => {
      const others = underOtherNames(own, defaultBranch.renames).paths;
      return (path: string) => own.paths.has(path) || others.has(path);
    };
    const [isInA, isInB] = [isChangedBy(ownA), isChangedBy(ownB)];
    // Left out only with proof: a conflict nobody is told about is worse than one too many.
    const paths = check.paths.filter(
      (path) => (isInA(path) && isInB(path)) || !defaultBranch.paths.has(path),
    );
    return paths.length === 0
      ? ({ _tag: "Clean" } as const)
      : ({ _tag: "Conflicts", paths } as const);
  }, orUnavailable);

  return {
    checkConflicts,
    readBranchChanges,
    readSharedCommit,
    readChangesSince,
    readRenames,
    checkBranchConflicts,
  };
};
