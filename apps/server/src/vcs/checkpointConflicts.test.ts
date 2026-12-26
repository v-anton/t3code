import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import { CheckpointRef } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { branchChangesMeet } from "./checkpointConflicts.ts";
import * as GitVcsDriver from "./GitVcsDriver.ts";
import * as VcsProcess from "./VcsProcess.ts";

const layerTest = VcsProcess.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** Contents by path; null deletes the file. */
type Files = Readonly<Record<string, string | null>>;

const checkpoint = (name: string) => CheckpointRef.make(`refs/t3/test/${name}`);
/** A commit is what a capture stores: the files, on top of HEAD. */
const branch = (name: string) => ({ checkpointRef: CheckpointRef.make(`refs/heads/${name}`) });

const makeRepository = Effect.fnUntraced(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const process = yield* VcsProcess.VcsProcess;
  const { checkpoints } = yield* GitVcsDriver.makeVcsDriverShape();
  const root = yield* fileSystem.realPath(
    yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-conflicts-" }),
  );
  const cwd = path.join(root, "repository");
  yield* fileSystem.makeDirectory(cwd);

  const git = (args: ReadonlyArray<string>, dir = cwd) =>
    process
      .run({ operation: "checkpointConflicts.test", command: "git", cwd: dir, args })
      .pipe(Effect.map((result) => result.stdout.trim()));
  const write = Effect.fnUntraced(function* (files: Files, dir = cwd) {
    for (const [name, contents] of Object.entries(files)) {
      const file = path.join(dir, name);
      if (contents === null) {
        yield* fileSystem.remove(file);
        continue;
      }
      yield* fileSystem.makeDirectory(path.dirname(file), { recursive: true });
      yield* fileSystem.writeFileString(file, contents);
    }
  });
  const commit = Effect.fnUntraced(function* (files: Files) {
    yield* write(files);
    yield* git(["add", "-A"]);
    yield* git(["commit", "-m", "test"]);
  });
  const commitBranch = Effect.fnUntraced(function* (name: string, files: Files) {
    yield* git(["checkout", "-b", name, "main"]);
    yield* commit(files);
  });
  const capture = (name: string, dir = cwd, previous?: string) =>
    checkpoints.captureCheckpoint({
      cwd: dir,
      checkpointRef: checkpoint(name),
      ...(previous === undefined ? {} : { previousCheckpointRef: checkpoint(previous) }),
    });

  yield* git(["init", "-b", "main"]);
  yield* git(["config", "user.email", "test@test.com"]);
  yield* git(["config", "user.name", "Test"]);
  return { root, cwd, checkpoints, git, write, commit, commitBranch, capture };
});

/** Every file below a folder with its contents. */
const readTree = Effect.fnUntraced(function* (directory: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tree: Record<string, string> = {};
  for (const entry of (yield* fileSystem.readDirectory(directory, {
    recursive: true,
  })).toSorted()) {
    const file = path.join(directory, entry);
    tree[entry] =
      (yield* fileSystem.stat(file)).type === "File"
        ? Buffer.from(yield* fileSystem.readFile(file)).toString("base64")
        : "";
  }
  return tree;
});

const folder = (name: string) => `${name} one\n${name} two\n${name} three\n`;

it.layer(layerTest)("checkConflicts", (it) => {
  it.effect.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "compares two worktrees without writing to the repository or running its programs",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const repository = yield* makeRepository();
        const { root, cwd, checkpoints, git } = repository;
        yield* repository.commit({
          ".gitattributes": "* merge=evil filter=evil diff=evil\n",
          "shared.txt": "start\n",
        });
        const linked = path.join(root, "linked");
        yield* git(["worktree", "add", "-b", "linked", linked]);
        yield* repository.write({ "shared.txt": "ours\n", "ours.txt": "new\n" });
        yield* repository.write({ "shared.txt": "theirs\n", "theirs.txt": "new\n" }, linked);
        yield* repository.capture("ours");
        yield* repository.capture("theirs", linked);
        assert.deepEqual(
          yield* checkpoints.readCaptureFolders({
            cwd,
            checkpointRefs: ["ours", "theirs", "unknown"].map(checkpoint),
          }),
          new Map([
            [checkpoint("ours"), cwd],
            [checkpoint("theirs"), linked],
          ]),
        );

        const ran = path.join(root, "ran");
        const program = path.join(root, "program");
        yield* fileSystem.writeFileString(program, `#!/bin/sh\necho "$0 $*" >> '${ran}'\n`, {
          mode: 0o755,
        });
        const hooks = path.join(root, "hooks");
        yield* fileSystem.makeDirectory(hooks);
        for (const hook of ["post-index-change", "reference-transaction", "post-merge"]) {
          yield* fileSystem.copyFile(program, path.join(hooks, hook));
        }
        for (const [key, value] of [
          ["merge.evil.driver", `${program} %A %B`],
          ["diff.evil.textconv", program],
          ["filter.evil.clean", program],
          ["filter.evil.smudge", program],
          ["merge.renormalize", "true"],
          ["core.fsmonitor", program],
          ["core.hooksPath", hooks],
        ] as const) {
          yield* git(["config", key, value]);
        }

        const before = yield* readTree(path.join(cwd, ".git"));
        for (const from of [cwd, linked]) {
          const result = yield* checkpoints.checkConflicts({
            cwd: from,
            a: { checkpointRef: checkpoint("ours") },
            b: { checkpointRef: checkpoint("theirs") },
          });
          assert.deepEqual(result, { _tag: "Conflicts", paths: ["shared.txt"] });
        }
        assert.deepEqual(yield* readTree(path.join(cwd, ".git")), before);
        assert.isFalse(yield* fileSystem.exists(ran));
      }),
  );

  it.effect.each<{
    readonly name: string;
    readonly base: Files;
    readonly a: Files;
    readonly b: Files;
    readonly expected: ReadonlyArray<string> | null;
  }>([
    {
      name: "follows the merge attributes of the side merged into",
      base: { "CHANGELOG.md": "start\n" },
      a: { ".gitattributes": "CHANGELOG.md merge=union\n", "CHANGELOG.md": "start\na\n" },
      // Checked out during the check, without the attribute.
      b: { "CHANGELOG.md": "start\nb\n" },
      expected: null,
    },
    {
      name: "keeps a conflict Git names no path for",
      base: { "d/1": folder("1"), "d/2": folder("2"), "d/3": folder("3") },
      a: {
        "d/1": null,
        "d/2": null,
        "d/3": null,
        "e/1": folder("1"),
        "f/2": folder("2"),
        "g/3": folder("3"),
      },
      b: { "d/new": "new\n" },
      expected: [],
    },
    {
      name: "names a file in the way of a folder, and files whose own name has a ~",
      base: { "draft~1": "start\n" },
      a: { "draft~1": "a\n", notes: "a file\n" },
      b: { "draft~1": "b\n", "notes/one": "in a folder\n" },
      expected: ["draft~1", "notes"],
    },
  ])("$name", ({ base, a, b, expected }) =>
    Effect.gen(function* () {
      const { cwd, checkpoints, commit, commitBranch } = yield* makeRepository();
      yield* commit(base);
      yield* commitBranch("a", a);
      yield* commitBranch("b", b);
      assert.deepEqual(
        yield* checkpoints.checkConflicts({ cwd, a: branch("a"), b: branch("b") }),
        expected === null ? { _tag: "Clean" } : { _tag: "Conflicts", paths: expected },
      );
    }),
  );

  it.effect("leaves out a path only when the default branch provably changed it for one side", () =>
    Effect.gen(function* () {
      const { cwd, checkpoints, git, commit, commitBranch } = yield* makeRepository();
      yield* commit({ "both.txt": "start\n", "moved-on.txt": "start\n" });
      yield* commitBranch("early", { "both.txt": "early\n", "moved-on.txt": "early\n" });
      yield* git(["checkout", "main"]);
      yield* commit({ "moved-on.txt": "the default branch\n" });
      yield* commitBranch("late", { "both.txt": "late\n" });
      const check = Effect.gen(function* () {
        const [a, b] = yield* Effect.all([
          checkpoints.readBranchChanges({ cwd, ...branch("early") }),
          checkpoints.readBranchChanges({ cwd, ...branch("late") }),
        ]);
        assert(a._tag === "BranchChanges" && b._tag === "BranchChanges");
        assert.isTrue(branchChangesMeet(a, b));
        return yield* checkpoints.checkBranchConflicts({ cwd, a, b });
      });

      // Without a remote nothing says which changes are whose.
      assert.deepEqual(yield* check, {
        _tag: "Conflicts",
        paths: ["both.txt", "moved-on.txt"],
      });
      yield* git(["update-ref", "refs/remotes/origin/main", "main"]);
      yield* git(["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
      assert.deepEqual(yield* check, { _tag: "Conflicts", paths: ["both.txt"] });
    }),
  );

  it.effect.each<{
    readonly name: string;
    /** What the default branch did after `a` left it. */
    readonly main?: Files;
    readonly a: Files;
    readonly b: Files;
    readonly expected: ReadonlyArray<string>;
  }>([
    {
      name: "a file where the other has a folder",
      a: { notes: "a\n" },
      b: { "notes/one": "b\n" },
      expected: ["notes"],
    },
    {
      name: "a file added to a folder the other moved",
      a: { "d/s/1": null, "d/s/2": null, "e/s/1": folder("1"), "e/s/2": folder("2") },
      b: { "d/new": "new\n" },
      expected: ["e/new"],
    },
    {
      name: "a file the default branch renamed",
      main: { "d/s/1": null, renamed: folder("1") },
      a: { "d/s/1": folder("a") + folder("1") },
      b: { renamed: folder("b") + folder("1") },
      expected: ["renamed"],
    },
    {
      name: "files added to a folder the default branch moved",
      main: { "d/s/1": null, "d/s/2": null, "e/s/1": folder("1"), "e/s/2": folder("2") },
      a: { "d/new": "a\n" },
      b: { "e/new": "b\n" },
      expected: ["e/new"],
    },
  ])(
    "a pair in conflict without a common path is still compared: $name",
    ({ main, a, b, expected }) =>
      Effect.gen(function* () {
        const { cwd, checkpoints, git, commit, commitBranch } = yield* makeRepository();
        yield* commit({ "d/s/1": folder("1"), "d/s/2": folder("2") });
        yield* commitBranch("a", a);
        yield* git(["checkout", "main"]);
        yield* commit({ "unrelated.txt": "the default branch moved on\n", ...main });
        yield* git(["update-ref", "refs/remotes/origin/HEAD", "main"]);
        yield* commitBranch("b", b);
        const read = Effect.fnUntraced(function* (name: string) {
          const changes = yield* checkpoints.readBranchChanges({ cwd, ...branch(name) });
          assert(changes._tag === "BranchChanges");
          return changes;
        });
        for (const [first, second] of [
          ["a", "b"],
          ["b", "a"],
        ] as const) {
          const [one, other] = [yield* read(first), yield* read(second)];
          assert.deepEqual(yield* checkpoints.checkBranchConflicts({ cwd, a: one, b: other }), {
            _tag: "Conflicts",
            paths: expected,
          });
          const renames = yield* checkpoints.readRenames({
            cwd,
            from: one.own?.base ?? "",
            to: other.own?.base ?? "",
          });
          assert(!("_tag" in renames));
          assert.isTrue(branchChangesMeet(one, other, renames));

          // As without a default branch.
          const base = yield* checkpoints.readSharedCommit({ cwd, heads: [one.head, other.head] });
          assert(typeof base === "string");
          const [sinceOne, sinceOther] = [
            yield* checkpoints.readChangesSince({ cwd, base, commit: one.commit }),
            yield* checkpoints.readChangesSince({ cwd, base, commit: other.commit }),
          ];
          assert(!("_tag" in sinceOne) && !("_tag" in sinceOther));
          assert.isTrue(branchChangesMeet(sinceOne, sinceOther));
        }
      }),
  );

  it.effect("branches that merged each other parted at no single commit", () =>
    Effect.gen(function* () {
      const { cwd, checkpoints, git, commit, commitBranch } = yield* makeRepository();
      yield* commit({ "file.txt": "start\n" });
      yield* commitBranch("a", { "file.txt": "a\n" });
      yield* commitBranch("b", { "file.txt": "b\n" });
      yield* git(["branch", "a-before", "a"]);
      // Each keeps its own text, so since either commit only one of them changed the file.
      yield* git(["merge", "-s", "ours", "-m", "test", "a-before"]);
      yield* commit({ "b.txt": "b\n" });
      yield* git(["checkout", "a"]);
      yield* git(["merge", "-s", "ours", "-m", "test", "b~2"]);
      yield* commit({ "a.txt": "a\n" });

      const read = (name: string) => checkpoints.readBranchChanges({ cwd, ...branch(name) });
      const [a, b] = [yield* read("a"), yield* read("b")];
      assert(a._tag === "BranchChanges" && b._tag === "BranchChanges");
      assert.deepEqual(yield* checkpoints.checkBranchConflicts({ cwd, a, b }), {
        _tag: "Conflicts",
        paths: ["file.txt"],
      });
      assert.isNull(yield* checkpoints.readSharedCommit({ cwd, heads: [a.head, b.head] }));

      yield* git(["update-ref", "refs/remotes/origin/HEAD", "b"]);
      const withDefault = yield* read("a");
      assert(withDefault._tag === "BranchChanges");
      assert.isNull(withDefault.own);
    }),
  );

  it.effect("compares a worktree with the branch it left by the branch it is on now", () =>
    Effect.gen(function* () {
      const { cwd, checkpoints, git, write, commit, commitBranch, capture } =
        yield* makeRepository();
      yield* commit({ "file.txt": "start\n" });
      yield* commitBranch("peer", { "file.txt": "peer\n" });
      yield* capture("before");
      yield* git(["checkout", "main"]);
      yield* write({ "file.txt": "mine\n" });
      yield* capture("after", cwd, "before");
      // The second parent leads back to the branch this worktree left.
      yield* git(["merge-base", "--is-ancestor", "peer", checkpoint("after")]);

      assert.deepEqual(
        yield* checkpoints.checkConflicts({
          cwd,
          a: { checkpointRef: checkpoint("after") },
          b: branch("peer"),
        }),
        { _tag: "Conflicts", paths: ["file.txt"] },
      );
    }),
  );

  it.effect("only edits made after a fork conflict between a thread and its fork", () =>
    Effect.gen(function* () {
      const { cwd, checkpoints, write, commit, capture } = yield* makeRepository();
      yield* commit({ "file.txt": "start\n" });
      yield* write({ "file.txt": "uncommitted at the fork\n" });
      yield* capture("fork-point");
      yield* write({ "other.txt": "from the fork\n" });
      yield* capture("fork");
      yield* write({ "file.txt": "rewritten by the parent\n", "other.txt": "from the parent\n" });
      yield* capture("parent");

      const forkPointRef = checkpoint("fork-point");
      const check = (fork: { readonly forkPointRef?: CheckpointRef }) =>
        checkpoints.checkConflicts({
          cwd,
          a: { checkpointRef: checkpoint("parent"), forkPointRef },
          b: { checkpointRef: checkpoint("fork"), ...fork },
        });
      assert.deepEqual(yield* check({ forkPointRef }), {
        _tag: "Conflicts",
        paths: ["other.txt"],
      });
      // Git alone cannot know that both sides started with the uncommitted edit.
      assert.deepEqual(yield* check({}), {
        _tag: "Conflicts",
        paths: ["file.txt", "other.txt"],
      });
    }),
  );

  it.effect("a fork point stops counting once a side left the branch it was taken on", () =>
    Effect.gen(function* () {
      const { cwd, checkpoints, git, write, commit, commitBranch, capture } =
        yield* makeRepository();
      yield* commit({ "file.txt": "start\n" });
      yield* commitBranch("feature", { "file.txt": "feature\n" });
      yield* capture("fork-point");
      yield* write({ "other.txt": "from the fork\n" });
      yield* capture("fork");
      yield* git(["checkout", "main"]);
      yield* write({ "file.txt": "from the parent\n" });
      yield* capture("parent");

      const forkPointRef = checkpoint("fork-point");
      const parent = { checkpointRef: checkpoint("parent"), forkPointRef };
      const fork = { checkpointRef: checkpoint("fork"), forkPointRef };
      const conflicts = { _tag: "Conflicts", paths: ["file.txt"] } as const;
      assert.deepEqual(yield* checkpoints.checkConflicts({ cwd, a: parent, b: fork }), conflicts);
      assert.deepEqual(yield* checkpoints.checkConflicts({ cwd, a: fork, b: parent }), conflicts);
    }),
  );

  it.effect("a submodule conflicts when its commits diverged, not when one side is ahead", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, cwd, checkpoints, git, commit } = yield* makeRepository();
      const library = path.join(root, "library");
      yield* fileSystem.makeDirectory(library);
      yield* git(["init", "-b", "main"], library);
      const commitLibrary = (message: string) =>
        git(
          [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@test.com",
            "commit",
            "--allow-empty",
            "-m",
            message,
          ],
          library,
        ).pipe(Effect.andThen(git(["rev-parse", "HEAD"], library)));
      const first = yield* commitLibrary("first");
      const second = yield* commitLibrary("second");
      const third = yield* commitLibrary("third");
      yield* git(["checkout", "-b", "side", first], library);
      const side = yield* commitLibrary("side");

      yield* git(["-c", "protocol.file.allow=always", "submodule", "add", library, "lib"]);
      const pin = (name: string, target: string) =>
        Effect.gen(function* () {
          yield* git(["checkout", "-B", name, "main"]);
          yield* git(["checkout", target], path.join(cwd, "lib"));
          yield* commit({});
        });
      yield* git(["checkout", first], path.join(cwd, "lib"));
      yield* commit({});
      yield* pin("behind", second);
      yield* pin("ahead", third);
      yield* pin("diverged", side);

      assert.deepEqual(
        yield* checkpoints.checkConflicts({ cwd, a: branch("behind"), b: branch("ahead") }),
        { _tag: "Clean" },
      );
      assert.deepEqual(
        yield* checkpoints.checkConflicts({ cwd, a: branch("behind"), b: branch("diverged") }),
        { _tag: "Conflicts", paths: ["lib"] },
      );
    }),
  );

  it.effect.each(["git-too-old", "objects-missing", "no-commits", "no-common-ancestor"] as const)(
    "does not guess when it cannot tell: %s",
    (reason) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const process = yield* VcsProcess.VcsProcess;
        const { cwd, git, write, commit, commitBranch, capture } = yield* makeRepository();
        const { checkpoints } = yield* GitVcsDriver.makeVcsDriverShape().pipe(
          Effect.provideService(VcsProcess.VcsProcess, {
            run: (input) =>
              process
                .run(input)
                .pipe(
                  Effect.map((result) =>
                    reason === "git-too-old" && input.args.includes("version")
                      ? { ...result, stdout: "git version 2.42.4\n" }
                      : result,
                  ),
                ),
          }),
        );
        if (reason === "no-commits") {
          yield* write({ "file.txt": "before the first commit\n" });
          yield* capture("early");
        }
        yield* commit({ "file.txt": "start\n" });
        yield* commitBranch("a", { "file.txt": "a\n" });
        yield* commitBranch("b", { "other.txt": "b\n", "file.txt": "b\n" });
        if (reason === "no-common-ancestor") {
          yield* git(["checkout", "--orphan", "unrelated"]);
          yield* commit({ "file.txt": "unrelated\n" });
          yield* commit({ "file.txt": "still unrelated\n" });
        }
        if (reason === "objects-missing") {
          const blob = yield* git(["rev-parse", "main:file.txt"]);
          yield* fileSystem.remove(
            path.join(cwd, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
          );
        }

        const b = {
          "git-too-old": branch("b"),
          "objects-missing": branch("b"),
          "no-commits": { checkpointRef: checkpoint("early") },
          "no-common-ancestor": branch("unrelated"),
        }[reason];
        assert.deepEqual(yield* checkpoints.checkConflicts({ cwd, a: branch("a"), b }), {
          _tag: "Unavailable",
          reason,
        });
      }),
  );

  it.effect("gives up on a slow merge and removes its scratch repository", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const process = yield* VcsProcess.VcsProcess;
      const { cwd, commit, commitBranch } = yield* makeRepository();
      const merging = yield* Deferred.make<string>();
      const { checkpoints } = yield* GitVcsDriver.makeVcsDriverShape().pipe(
        Effect.provideService(VcsProcess.VcsProcess, {
          run: (input) =>
            input.args.includes("merge-tree")
              ? Deferred.succeed(merging, input.env?.GIT_DIR ?? "").pipe(
                  Effect.andThen(Effect.never),
                )
              : process.run(input),
        }),
      );
      yield* commit({ "file.txt": "start\n" });
      yield* commitBranch("a", { "file.txt": "a\n" });
      yield* commitBranch("b", { "file.txt": "b\n" });

      const check = yield* Effect.forkChild(
        checkpoints.checkConflicts({ cwd, a: branch("a"), b: branch("b") }),
      );
      const scratch = yield* Deferred.await(merging);
      assert.isTrue(yield* fileSystem.exists(scratch));
      yield* TestClock.adjust("30 seconds");
      assert.deepEqual(yield* Fiber.join(check), { _tag: "Unavailable", reason: "timeout" });
      assert.isFalse(yield* fileSystem.exists(scratch));
    }),
  );
});
