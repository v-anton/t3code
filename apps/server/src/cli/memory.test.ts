import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  MemoryExportMarkdownRpcResult,
  MemoryRecord,
  MemorySaveResult,
  MemorySearchRpcResult,
} from "@t3tools/contracts/memory";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as CliError from "effect/cli/CliError";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as TestConsole from "effect/testing/TestConsole";

import { runCliWith } from "../binCli.ts";

const REPO = "github.com/acme/app";
const CWD = "/work/acme_app";

const layerCli = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  FetchHttpClient.layer,
);

const isUserError = Schema.is(CliError.UserError);
const ListResult = Schema.Struct({ memories: Schema.Array(MemoryRecord) });
const RecordResult = Schema.Struct({ memory: MemoryRecord });
const ImportResult = Schema.Struct({
  imported: Schema.Int,
  deduplicated: Schema.Int,
  skipped: Schema.Int,
  rejectedSecrets: Schema.Int,
  sourceDir: Schema.String,
});

/** `t3 memory` against a throwaway home, as a person's shell or as an agent's. */
const makeCli = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-cli-" });
  const run = (args: ReadonlyArray<string>, environment: Record<string, string> = {}) =>
    runCliWith(["memory", ...args, "--base-dir", `${home}/t3`], { version: "0.0.0" }).pipe(
      Effect.provideService(HostProcess.Environment, environment),
      Effect.provideService(HostProcess.HomeDirectory, home),
      Effect.provideService(HostProcess.WorkingDirectory, CWD),
    );
  const json = Effect.fn("memoryCli.json")(function* <A, I>(
    schema: Schema.Codec<A, I>,
    args: ReadonlyArray<string>,
    environment?: Record<string, string>,
  ) {
    const before = (yield* TestConsole.logLines).length;
    yield* run([...args, "--json"], environment);
    // Anything else on stdout, such as a migration's log, would break a script that reads it.
    const printed = (yield* TestConsole.logLines).slice(before);
    assert.lengthOf(printed, 1);
    return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(schema))(printed[0]);
  });
  const refusal = (args: ReadonlyArray<string>) =>
    run(args).pipe(
      Effect.flip,
      Effect.map((error) => (isUserError(error) ? error.userMessage : error)),
    );
  return { home, run, json, refusal };
});

const saveArgs = (title: string, flags: ReadonlyArray<string> = []) =>
  ["save", "--kind", "pitfall", "--title", title].concat(
    ["--summary", `${title} summary.`, "--body", `${title} body.`],
    flags,
  );

it.effect("saves, finds, exports, forgets and imports memories in the chosen base directory", () =>
  Effect.gen(function* () {
    const { home, json, refusal } = yield* makeCli;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;

    const saved = yield* json(
      MemorySaveResult,
      saveArgs(
        "Flaky upload queue",
        `--scope-key ${REPO} --path-prefix apps/web --pin --symbol retryQueue --symbol uploadChunk`
          .split(" ")
          .concat("--cue", "lost files"),
      ),
    );
    if (saved.outcome !== "created") return assert.fail(`Not created: ${saved.outcome}`);
    const { id } = saved.memory;
    assert.deepInclude(saved.memory, {
      scope: { type: "path", scopeKey: REPO, pathPrefix: "apps/web" },
      pinned: true,
      symbols: ["retryQueue", "uploadChunk"],
      cues: ["lost files"],
      origin: "user_ui",
    });
    assert.isTrue(yield* fs.exists(path.join(home, "t3", "userdata", "statev2.sqlite")));

    const found = yield* json(MemorySearchRpcResult, ["search", "retryQueue", "--limit", "5"]);
    assert.deepEqual(
      found.hits.map((hit) => hit.card.id),
      [id],
    );
    const elsewhere = ["search", "retryQueue", "--scope-key", "github.com/acme/other"];
    assert.deepEqual((yield* json(MemorySearchRpcResult, elsewhere)).hits, []);
    assert.deepEqual((yield* json(RecordResult, ["get", id])).memory, saved.memory);

    yield* json(MemorySaveResult, saveArgs("Release checklist"));
    const pinned = yield* json(ListResult, ["list", "--pinned", "--kind", "pitfall"]);
    assert.deepEqual(pinned.memories, [saved.memory]);

    const out = path.join(home, "notes", "memories.md");
    assert.deepEqual(yield* json(MemoryExportMarkdownRpcResult, ["export", "--out", out]), {
      count: 2,
      path: out,
    });
    assert.include(yield* fs.readFileString(out), "Flaky upload queue body.");
    const { path: copy } = yield* json(MemoryExportMarkdownRpcResult, ["export"]);
    assert.equal(copy, path.join(home, "t3", "memory", "all-memories.md"));

    const forgotten = yield* json(RecordResult, ["forget", id, "--reason", "Fixed upstream"]);
    assert.equal(forgotten.memory.status, "retracted");
    assert.deepEqual((yield* json(MemorySearchRpcResult, ["search", "retryQueue"])).hits, []);
    assert.deepEqual(
      (yield* json(ListResult, ["list"])).memories.map((memory) => memory.title),
      ["Release checklist"],
    );
    assert.deepEqual(
      (yield* json(ListResult, ["list", "--status", "retracted"])).memories.map(
        (memory) => memory.id,
      ),
      [id],
    );
    assert.equal(yield* refusal(["get", "mem_missing"]), "No memory has the ID mem_missing.");

    const native = path.join(home, ".claude", "projects", "-work-acme-app", "memory");
    yield* fs.makeDirectory(native, { recursive: true });
    yield* fs.writeFileString(
      path.join(native, "releases.md"),
      "# Release notes\n\nWrite them before tagging.\n",
    );
    const importArgs = ["import", "--from", "claude", "--scope-key", REPO];
    assert.deepEqual(yield* json(ImportResult, importArgs), {
      imported: 1,
      deduplicated: 0,
      skipped: 0,
      rejectedSecrets: 0,
      sourceDir: native,
    });
    assert.deepInclude(yield* json(ImportResult, importArgs), { imported: 0, deduplicated: 1 });
  }).pipe(Effect.scoped, Effect.provide(layerCli)),
);

it.effect("refuses a secret, and flags that disagree about who sees a memory", () =>
  Effect.gen(function* () {
    const { json, refusal } = yield* makeCli;

    assert.include(
      yield* refusal(saveArgs("Staging login", ["--cue", "password: hunter2hunter2"])),
      "Not saved",
    );
    // Dropping the key would show one project's memory to all of them.
    assert.include(
      yield* refusal(saveArgs("Release checklist", ["--scope", "global", "--scope-key", REPO])),
      "--scope global takes no --scope-key",
    );
    assert.include(
      yield* refusal(saveArgs("Release checklist", ["--scope", "project"])),
      "--scope project needs --scope-key",
    );
    assert.deepEqual((yield* json(ListResult, ["list"])).memories, []);
  }).pipe(Effect.scoped, Effect.provide(layerCli)),
);

it.effect("leaves what an agent saves from its shell for the user to review", () =>
  Effect.gen(function* () {
    const { json } = yield* makeCli;

    const saved = yield* json(MemorySaveResult, saveArgs("Release checklist"), {
      T3CODE_THREAD_ID: "thread-1",
    });

    if (saved.outcome !== "created") return assert.fail(`Not created: ${saved.outcome}`);
    assert.deepInclude(saved.memory, { origin: "inline", reviewedAt: null });
    assert.equal(saved.memory.provenance.threadId, "thread-1");
  }).pipe(Effect.scoped, Effect.provide(layerCli)),
);
