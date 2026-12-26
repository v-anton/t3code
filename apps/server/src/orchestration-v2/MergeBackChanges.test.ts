import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import {
  type CheckpointRef,
  CheckpointScopeId,
  CommandId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";

import * as CheckpointFixtures from "../../testkit/CheckpointFixtures.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import * as CheckpointStore from "../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { checkpointRefForScopeOrdinal, forkPointCheckpointRef } from "./CheckpointService.ts";
import * as EventSink from "./EventSink.ts";
import * as MergeBackChanges from "./MergeBackChanges.ts";

const layerTest = MergeBackChanges.layer.pipe(
  Layer.provideMerge(CheckpointStore.layer),
  Layer.provide(VcsDriverRegistry.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerConfig.ServerConfig.layerTest("/unused", { prefix: "t3-merge-back-" })),
  Layer.provideMerge(makePersistenceLayers().layerAll),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const at = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
const parent = ThreadId.make("parent");
const fork = ThreadId.make("fork");
const scopeOf = (threadId: ThreadId) =>
  CheckpointScopeId.make(`checkpoint-scope:thread:${threadId}:name:root`);
const runOf = (threadId: ThreadId, ordinal: number) => RunId.make(`run:${threadId}:${ordinal}`);

it.layer(layerTest)("MergeBackChanges", (it) => {
  it.effect("hands over exactly what the fork changed and leaves the target as it was", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const process = yield* VcsProcess.VcsProcess;
      const store = yield* CheckpointStore.CheckpointStore;
      const root = yield* fileSystem.realPath(
        yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-merge-back-repository-" }),
      );
      const cwd = path.join(root, "repository");
      const worktree = path.join(root, "worktree");
      const git = (args: ReadonlyArray<string>, stdin?: string, dir = cwd) =>
        process
          .run({
            operation: "MergeBackChanges.test",
            command: "git",
            cwd: dir,
            args,
            ...(stdin === undefined ? {} : { stdin }),
          })
          .pipe(Effect.map((result) => result.stdout));
      const write = (dir: string, files: Readonly<Record<string, string>>) =>
        Effect.forEach(Object.entries(files), ([name, contents]) =>
          fileSystem.writeFileString(path.join(dir, name), contents),
        );
      const capture = (dir: string, threadId: ThreadId, ordinal: number, from?: CheckpointRef) =>
        Effect.gen(function* () {
          const checkpointRef = yield* checkpointRefForScopeOrdinal({
            scopeId: scopeOf(threadId),
            ordinalWithinScope: ordinal,
          });
          yield* store.captureCheckpoint({
            cwd: dir,
            checkpointRef,
            ...(from === undefined ? {} : { previousCheckpointRef: from }),
          });
          return CheckpointFixtures.makeCheckpoint(threadId, scopeOf(threadId), ordinal, at, {
            runId: runOf(threadId, ordinal),
            ref: checkpointRef,
          });
        });

      yield* fileSystem.makeDirectory(cwd);
      yield* git(["init", "-b", "main"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* git(["config", "user.name", "Test"]);
      yield* write(cwd, {
        "shared.txt": "start\n",
        "inherited.txt": "start\n",
        "both.txt": "1\n2\n",
      });
      yield* git(["add", "-A"]);
      yield* git(["commit", "-m", "test"]);
      yield* write(cwd, { "inherited.txt": "uncommitted before the fork\n" });
      const before = yield* capture(cwd, parent, 1);
      const forkPoint = yield* forkPointCheckpointRef(scopeOf(fork));
      yield* git(["update-ref", forkPoint, before.ref]);
      yield* git(["worktree", "add", "--detach", worktree]);
      yield* write(cwd, { "both.txt": "from the parent\n2\n" });
      yield* git(["commit", "-m", "test", "both.txt"]);
      yield* git(["merge", "--ff-only", "main"], undefined, worktree);
      yield* write(worktree, {
        "inherited.txt": "uncommitted before the fork\n",
        "shared.txt": "from the fork\n",
        "both.txt": "from the parent\nfrom the fork\n",
        "new file.ts": "/** A provider could take /compact for a command. */\n",
        "documented.ts": "/** Documented. */\nexport const value = 1;\n",
        "data.bin": "\0\u0001",
      });
      const forked = yield* capture(worktree, fork, 1, forkPoint);
      yield* write(cwd, { "shared.txt": "from the parent\n" });
      const latest = yield* capture(cwd, parent, 2, before.ref);
      yield* write(cwd, { "shared.txt": "edited since\n" });

      const targetState = Effect.all([
        git(["status", "--porcelain=v2", "--branch"]),
        git(["for-each-ref", "refs/heads"]),
        git(["ls-files", "--stage"]),
        fileSystem.readFileString(path.join(cwd, "shared.txt")),
      ]);
      const untouched = yield* targetState;
      yield* (yield* EventSink.EventSinkV2).write({
        events: [
          threadCreatedEvent("event:parent", makeThread(parent, at)),
          threadCreatedEvent("event:fork", makeThread(fork, at)),
          ...[before, latest, forked].flatMap((checkpoint) => [
            CheckpointFixtures.checkpointScopeCreatedEvent(
              `event:scope:${checkpoint.id}`,
              CheckpointFixtures.makeCheckpointScope(checkpoint.threadId, checkpoint.scopeId, at),
            ),
            CheckpointFixtures.checkpointCapturedEvent(`event:${checkpoint.id}`, checkpoint),
          ]),
        ],
      });
      const service = yield* MergeBackChanges.MergeBackChanges;
      const prepare = service.prepare({
        commandId: CommandId.make("merge-back"),
        runId: runOf(fork, 1),
        forkTurn: 1,
        laterTurns: 0,
        forkedAfterRunId: runOf(parent, 1),
        source: { threadId: fork, cwd: worktree },
        target: { threadId: parent, cwd },
      });
      const changes = yield* prepare;
      if (changes.status !== "carried") return assert.fail(JSON.stringify(changes));
      assert.equal(changes.fileCount, 5);
      // The edit both sides started with is no conflict, and neither are edits made since.
      assert.deepEqual(changes.merge, {
        status: "conflicts",
        targetTurn: 2,
        paths: ["shared.txt"],
        pathCount: 1,
      });

      const refs = yield* git(["for-each-ref", "refs/t3"]);
      assert.deepEqual(yield* prepare, changes);
      assert.equal(yield* git(["for-each-ref", "refs/t3"]), refs);

      const text = yield* service.readPatch({ cwd, changes, maxBytes: 10_000 });
      const [omitted = "", ...patch] = text.split("\n");
      assert.include(omitted, '"data.bin" (binary)');
      assert.include(omitted, '"new file.ts" (not shown exactly)');
      // The fork took this line in with a commit of the parent, so it is no news to it.
      assert.include(patch, " from the parent");
      yield* git(["read-tree", changes.fromRef], undefined, worktree);
      yield* git(["apply", "--cached"], patch.join("\n"), worktree);
      const applied = (yield* git(["write-tree"], undefined, worktree)).trim();
      assert.equal(
        yield* git(["diff-tree", "-r", "--name-only", applied, `${changes.toRef}^{tree}`]),
        "data.bin\nnew file.ts\n",
      );
      assert.deepEqual(yield* targetState, untouched);
    }),
  );
});
