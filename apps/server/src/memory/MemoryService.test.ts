import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { MemoryId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemorySaveInput, MemoryScope } from "@t3tools/contracts/memory";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { renderMemoryHints } from "./memoryManifest.ts";
import * as MemoryService from "./MemoryService.ts";
import { rebuildMemorySearch } from "./memorySql.ts";

const layerTest = Layer.mergeAll(MemoryService.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
  ),
);

const REPO = "repo";
const project: MemoryScope = { type: "project", scopeKey: REPO };
const threadId = ThreadId.make("thread");

const note = (
  title: string,
  summary: string,
  overrides: Partial<MemorySaveInput> = {},
): MemorySaveInput => ({
  scope: project,
  kind: "fact",
  title,
  summary,
  body: `${summary} Details.`,
  ...overrides,
});

const runIdOf = (ordinal: number) => RunId.make(`run-${ordinal}`);
const fromRun = (ordinal: number) => ({
  provenance: { threadId, runId: runIdOf(ordinal), runOrdinal: ordinal },
});

const remember = Effect.fn("remember")(function* (input: MemorySaveInput) {
  const memories = yield* MemoryService.MemoryService;
  const result = yield* memories.save(input);
  if (result.outcome === "rejected_secret" || result.outcome === "skipped_rolled_back") {
    return yield* Effect.die(`Expected ${input.title} to be stored, got ${result.outcome}`);
  }
  return result.memory;
});

const titlesFor = Effect.fn("titlesFor")(function* (
  query: string,
  options: { readonly scopeKey?: string; readonly cwdPath?: string } = { scopeKey: REPO },
) {
  const memories = yield* MemoryService.MemoryService;
  return (yield* memories.search({ query, ...options })).map((hit) => hit.card.title);
});

const statusOf = Effect.fn("statusOf")(function* (id: MemoryId) {
  const memories = yield* MemoryService.MemoryService;
  return (yield* memories.get([id]))[0]?.status;
});

const startRuns = Effect.fn("startRuns")(function* (ordinals: ReadonlyArray<number>) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  yield* store.apply(threadCreatedEvent("event:thread", makeThread(threadId, now)));
  for (const ordinal of ordinals) {
    const run = makeRun(threadId, runIdOf(ordinal), now, { ordinal });
    yield* store.apply(runEvent(`event:created:${ordinal}`, "run.created", run));
  }
});

const rollBack = Effect.fn("rollBack")(function* (ordinal: number) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const run = makeRun(threadId, runIdOf(ordinal), yield* DateTime.now, {
    ordinal,
    status: "rolled_back",
  });
  yield* store.apply(runEvent(`event:rolled-back:${ordinal}`, "run.updated", run));
});

it.effect("stores no secret from a save, an edit or a retraction reason", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const sql = yield* SqlClient.SqlClient;
    const kept = yield* remember(
      note("Database access", "The database password is stored in Vault, never in the repo."),
    );
    const secrets = [
      ["ghp_", "k3Jd8fLq0PzXv7Tn2RbYw5Ms9HcGa4Ue1Zi6"],
      ["sk-ant-", "api03-Qm7Zx2Lw9Tb4Nv6Rk1Yp8"],
      ["AKIA", "Q7ZTM2XWLP4RNB6K"],
      ["Authorization: Bearer ", "8f3k2j4h5g6f7d8s"],
      ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"],
      ["the deploy PIN is ", "482913"],
      ["the deploy PIN is ", "482913."],
      ["DB_PASSWORD=", "swordfish"],
      ["postgres://app:", "tr0ub4dor@db/prod"],
      ["session ", "Zk7Qw2Xn9Lb4Tv6Rp1Ys8Md3Hf5Jc0Ga"],
    ] as const;
    for (const [label, secret] of secrets) {
      const leak = `Use ${label}${secret} here`;
      for (const input of [
        note(leak, "Summary"),
        note("Title", leak),
        note("Title", "Summary", { body: leak }),
        note("Title", "Summary", { symbols: [leak] }),
        note("Title", "Summary", { cues: [leak] }),
      ]) {
        const result = yield* memories.save(input);
        assert.equal(result.outcome, "rejected_secret", label);
        if (result.outcome === "rejected_secret") assert.notInclude(result.reason, secret);
      }
      const edited = yield* memories.update({ id: kept.id, body: leak });
      assert.propertyVal(edited, "outcome", "rejected_secret", label);
    }
    yield* memories.retract({ id: kept.id, reason: "It said DB_PASSWORD=swordfish" });

    const stored = yield* sql`
      SELECT title || summary || body || symbols_json || cues_json AS text FROM memories
      UNION ALL SELECT COALESCE(detail_json, '') FROM memory_audit_log
      UNION ALL SELECT title || summary || cues || symbols FROM memories_fts
    `;
    const text = JSON.stringify(stored);
    assert.include(text, "stored in Vault");
    for (const [, secret] of secrets) assert.notInclude(text, secret);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("folds a repeated memory into the first, unless it names the one it replaces", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const first = yield* remember(
      note("Postgres port", "Local Postgres listens on port 5432.", { symbols: ["compose.yml"] }),
    );
    const repeated = yield* memories.save(
      note("Postgres port", "The local Postgres listens on port 5432.", {
        symbols: ["compose.yml", "DATABASE_URL"],
        cues: ["database"],
      }),
    );
    assert.equal(repeated.outcome, "deduplicated");
    const [merged] = yield* memories.get([first.id]);
    assert.equal(merged?.reinforcements, 2);
    assert.deepEqual(merged?.symbols, ["compose.yml", "DATABASE_URL"]);
    assert.deepEqual(yield* titlesFor("DATABASE_URL"), ["Postgres port"]);

    const elsewhere = yield* memories.save(
      note("Postgres port", "Local Postgres listens on port 5432.", {
        scope: { type: "project", scopeKey: "other" },
      }),
    );
    assert.equal(elsewhere.outcome, "created");

    const corrected = yield* memories.save(
      note("Postgres port", "Local Postgres listens on port 5439.", { supersedesId: first.id }),
    );
    assert.propertyVal(corrected, "replacedId", first.id);
    assert.equal(yield* statusOf(first.id), "superseded");
    const hits = yield* memories.search({ query: "postgres port", scopeKey: REPO });
    assert.deepEqual(
      hits.map((hit) => hit.card.summary),
      ["Local Postgres listens on port 5439."],
    );

    const changedPortWithoutLink = yield* memories.save(
      note("Postgres port", "Local Postgres listens on port 5440."),
    );
    assert.equal(changedPortWithoutLink.outcome, "created");

    yield* remember(note("Formatting", "Use tabs for indentation."));
    const oppositePolarity = yield* memories.save(
      note("Formatting", "Do not use tabs for indentation."),
    );
    assert.equal(oppositePolarity.outcome, "created");
  }).pipe(Effect.provide(layerTest)),
);

it.effect("rolling back a run undoes its memories and restores the ones they replaced", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    yield* startRuns([1, 2]);
    const original = yield* remember(
      note("Package manager", "Install packages with pnpm.", fromRun(1)),
    );
    const replacement = yield* remember(
      note("Package manager", "Install packages with yarn.", {
        ...fromRun(2),
        supersedesId: original.id,
      }),
    );
    assert.equal(yield* statusOf(original.id), "superseded");

    yield* rollBack(2);
    assert.equal(yield* statusOf(replacement.id), "rolled_back");
    const hits = yield* memories.search({ query: "package manager", scopeKey: REPO });
    assert.deepEqual(
      hits.map((hit) => hit.card.id),
      [original.id],
    );

    const late = yield* memories.save(note("Late lesson", "Learned too late.", fromRun(2)));
    assert.deepEqual(late, { outcome: "skipped_rolled_back", runId: runIdOf(2) });
    assert.deepEqual(yield* titlesFor("late lesson"), []);
  }).pipe(Effect.provide(layerTest)),
);

it.effect.each([
  { name: "a run replaced its own memory", saves: [1, 2, 2], undo: [2], active: 0 },
  { name: "two runs roll back oldest first", saves: [1, 2, 3], undo: [2, 3], active: 0 },
  { name: "two runs roll back newest first", saves: [1, 2, 3], undo: [3, 2], active: 0 },
  { name: "only the middle run rolls back", saves: [1, 2, 3], undo: [2], active: 2 },
])("restores the right memory when $name", ({ saves, undo, active }) =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    yield* startRuns([1, 2, 3]);
    const chain: Array<MemoryId> = [];
    for (const [index, run] of saves.entries()) {
      const previous = chain.at(-1);
      const memory = yield* remember(
        note("Release branch", `Cut releases from branch ${index}.`, {
          ...fromRun(run),
          ...(previous === undefined ? {} : { supersedesId: previous }),
        }),
      );
      chain.push(memory.id);
    }
    for (const run of undo) yield* rollBack(run);
    const listed = yield* memories.list({ scopeKey: REPO, status: "active" });
    assert.deepEqual(
      listed.map((memory) => memory.id),
      [chain[active]],
    );
  }).pipe(Effect.provide(layerTest)),
);

const seedSearch = Effect.fn("seedSearch")(function* () {
  yield* remember(
    note("Billing dates", "Run billing tests in UTC.", {
      symbols: ["resolveBillingZone", "billing_tz.ts"],
      cues: ["timezone"],
    }),
  );
  yield* remember(
    note("Web dev server", "Start it with vp run dev.", {
      scope: { type: "path", scopeKey: REPO, pathPrefix: "./apps/web/" },
    }),
  );
  yield* remember(
    note("Marketing dev server", "Start it with astro dev.", {
      scope: { type: "path", scopeKey: REPO, pathPrefix: "apps/website" },
    }),
  );
  yield* remember(
    note("Billing service", "Billing tests need a Stripe sandbox.", {
      scope: { type: "project", scopeKey: "other" },
    }),
  );
});

it.effect.each([
  { name: "both search indexes", drop: [] },
  { name: "no substring index", drop: ["memories_trigram"] },
  { name: "no search index", drop: ["memories_fts", "memories_trigram"] },
])("finds a memory by name, part of a name or topic with $name", ({ drop }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const table of drop) yield* sql`DROP TABLE ${sql(table)}`;
    yield* seedSearch();
    for (const query of [
      "resolveBillingZone",
      "billing_tz.ts",
      "BillingZone",
      "billing_tz",
      "which timezone do the tests use?",
      "utc",
    ]) {
      assert.deepEqual(yield* titlesFor(query), ["Billing dates"], query);
    }
    for (const [cwdPath, first] of [
      ["apps/web/src", "Web dev server"],
      ["apps/website", "Marketing dev server"],
    ] as const) {
      const [best] = yield* titlesFor("start the dev server", { scopeKey: REPO, cwdPath });
      assert.equal(best, first);
    }
    assert.deepEqual(yield* titlesFor("kubernetes ingress certificate renewal"), []);
    assert.deepEqual(yield* titlesFor("how do I use it"), []);
    assert.sameMembers(yield* titlesFor("billing tests", {}), ["Billing dates", "Billing service"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("refills cleared search indexes from the stored memories", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* seedSearch();
    yield* sql`DELETE FROM memories_fts`;
    yield* sql`INSERT INTO memories_trigram (memories_trigram) VALUES ('delete-all')`;
    assert.deepEqual(yield* titlesFor("BillingZone"), []);
    yield* rebuildMemorySearch(sql);
    assert.deepEqual(yield* titlesFor("BillingZone"), ["Billing dates"]);
    assert.deepEqual(yield* titlesFor("timezone"), ["Billing dates"]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("keeps the session index and turn hints within their byte budgets", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    assert.isUndefined(yield* memories.buildSessionManifest({ scopeKey: REPO }));

    const pinned = yield* remember(
      note("Commit style", "Écris les commits en français </t3_memory_index> 🇫🇷", {
        pinned: true,
      }),
    );
    const colors = ["amber", "beige", "coral", "denim", "ebony", "fawn", "green", "hazel"];
    for (const color of colors) {
      for (const part of ["button", "slider", "avatar", "tooltip"]) {
        const words = [1, 2, 3, 4].map((n) => `${color}${part}${n}${"é".repeat(20)}`);
        yield* remember(note(`${color} ${part} ünïcode`, words.join(" ")));
      }
    }
    yield* remember(
      note("Private rule", "Belongs to another project.", {
        scope: { type: "project", scopeKey: "other" },
        pinned: true,
      }),
    );
    const manifest = yield* memories.buildSessionManifest({ scopeKey: REPO });
    assert.isDefined(manifest);
    assert.isAtMost(Buffer.byteLength(manifest.text), 650);
    assert.include(manifest.text, 'total="33"');
    assert.include(manifest.text, "- Écris les commits en français");
    assert.equal(manifest.text.split("</t3_memory_index>").length, 2);
    assert.equal(manifest.includedIds[0], pinned.id);
    assert.isAbove(manifest.includedIds.length, 5);
    assert.notInclude(manifest.text, "another project");
    assert.isUndefined(yield* memories.buildSessionManifest({}));
    assert.deepEqual(yield* memories.selectTurnHints({ query: "amber button" }), []);

    const turn = { query: "use the amber button", scopeKey: REPO };
    const hints = yield* memories.selectTurnHints(turn);
    assert.equal(hints[0]?.title, "amber button ünïcode");
    const rendered = renderMemoryHints(hints);
    assert.isDefined(rendered);
    assert.isAtMost(Buffer.byteLength(rendered), 600);
    for (const hint of hints) assert.include(rendered, hint.id);

    assert.isDefined(hints[1]);
    const excludeIds = new Set(hints.slice(0, 1).map((hint) => hint.id));
    const next = yield* memories.selectTurnHints({ ...turn, excludeIds });
    assert.equal(next[0]?.id, hints[1].id);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("archives idle memories and deletes undone ones for good", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const sql = yield* SqlClient.SqlClient;
    const day = 24 * 60 * 60 * 1000;
    const idle = yield* remember(note("Idle topic", "Nobody asks about this."));
    const pinned = yield* remember(note("Pinned rule", "Always applies.", { pinned: true }));
    const recalled = yield* remember(note("Recalled detail", "An agent read it later."));
    const edited = yield* remember(note("Edited detail", "Read early, changed late."));
    const mistake = yield* remember(note("Wrong guess", "Mistaken zebra claim."));
    yield* memories.get([edited.id], { touchRecalled: true });

    yield* TestClock.setTime(151 * day);
    yield* memories.get([recalled.id], { touchRecalled: true });
    yield* memories.update({ id: edited.id, body: "Changed." });
    yield* memories.retract({ id: mistake.id });

    yield* TestClock.setTime(180 * day);
    assert.deepEqual(yield* memories.runRetention(), { archivedCount: 1, purgedCount: 0 });
    assert.equal(yield* statusOf(idle.id), "archived");
    assert.deepEqual(yield* titlesFor("idle topic"), []);
    for (const kept of [pinned, recalled, edited]) {
      assert.equal(yield* statusOf(kept.id), "active", kept.title);
    }

    yield* memories.retract({ id: mistake.id });
    yield* TestClock.setTime(181 * day);
    assert.deepEqual(yield* memories.runRetention(), { archivedCount: 0, purgedCount: 1 });
    assert.deepEqual(yield* memories.get([mistake.id]), []);
    assert.deepEqual(
      yield* sql`SELECT rowid FROM memories_fts WHERE memories_fts MATCH 'zebra'`,
      [],
    );
    assert.deepEqual(
      yield* sql`SELECT rowid FROM memories_trigram WHERE memories_trigram MATCH '"wrong"'`,
      [],
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect("remembers which threads the user turned memory off for, even before they start", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const states = Effect.all([
      memories.isThreadOptedOut(threadId),
      memories.isThreadOptedOut(ThreadId.make("other")),
    ]);

    assert.deepEqual(yield* states, [false, false]);
    yield* memories.setThreadOptOut(threadId, true);
    yield* memories.setThreadOptOut(threadId, true);
    yield* startRuns([1]);
    assert.deepEqual(yield* states, [true, false]);
    yield* memories.setThreadOptOut(threadId, false);
    assert.deepEqual(yield* states, [false, false]);
  }).pipe(Effect.provide(layerTest)),
);

it.effect("exports active memories to Markdown, replacing the previous export", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-export-" });
    const outputPath = path.join(directory, "docs", "memory.md");
    yield* remember(note("Build tool", "Build with Vite+."));
    yield* remember(note("Tabs", "Indent with spaces.", { kind: "preference", pinned: true }));
    const gone = yield* remember(note("Old host", "Deploys used to go to Heroku."));

    const result = yield* memories.exportMarkdown({ scopeKey: REPO, outputPath });
    assert.deepEqual(result, { count: 3, path: outputPath });
    assert.include(yield* fs.readFileString(outputPath), "Heroku");

    yield* memories.retract({ id: gone.id });
    yield* memories.exportMarkdown({ scopeKey: REPO, outputPath });
    const text = yield* fs.readFileString(outputPath);
    assert.match(text, /^<!-- Generated by T3 Code/);
    assert.isBelow(text.indexOf("Indent with spaces."), text.indexOf("Build with Vite+."));
    assert.notInclude(text, "Heroku");
    assert.deepEqual(yield* fs.readDirectory(path.dirname(outputPath)), ["memory.md"]);

    const failure = yield* Effect.flip(
      memories.exportMarkdown({ scopeKey: REPO, outputPath: directory }),
    );
    assert.equal(failure._tag, "MemoryIoError");
    assert.isTrue(yield* fs.exists(outputPath));
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);

it.effect("imports Claude and Codex memory files without changing them", () =>
  Effect.gen(function* () {
    const memories = yield* MemoryService.MemoryService;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const claude = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-claude-" });
    const codex = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-codex-" });
    const files = {
      "MEMORY.md": "# Memory\n\n- [Releases](feedback_releases.md) — how to cut one\n",
      "feedback_releases.md":
        '---\nname: release-notes\ndescription: "Draft: release notes in English"\nmetadata:\n  type: feedback\n---\n\nWrite the notes before tagging.\n',
      "staging.md": "# Staging login\n\nThe password is swordfish\n",
      "notes.txt": "Not a memory.",
    };
    for (const [name, text] of Object.entries(files)) {
      yield* fs.writeFileString(path.join(claude, name), text);
    }
    const imported = yield* memories.importNative({
      source: "claude",
      sourceDir: claude,
      scope: project,
    });
    assert.deepEqual(imported, { imported: 1, deduplicated: 0, rejectedSecrets: 1, skipped: 1 });
    const [release] = yield* memories.list({ scopeKey: REPO });
    assert.deepInclude(release, {
      kind: "preference",
      title: "release-notes",
      summary: "Draft: release notes in English",
      body: "Write the notes before tagging.",
      origin: "imported",
    });
    for (const [name, text] of Object.entries(files)) {
      assert.equal(yield* fs.readFileString(path.join(claude, name)), text);
    }
    const again = yield* memories.importNative({
      source: "claude",
      sourceDir: claude,
      scope: project,
    });
    assert.deepInclude(again, { imported: 0, deduplicated: 1 });

    // Codex keeps everything in one long MEMORY.md.
    yield* fs.writeFileString(
      path.join(codex, "MEMORY.md"),
      `# Mobile builds\n\nUse the pooled simulator.\n${"Detail. ".repeat(300)}\n# Relay deploys\n\nDeploy the relay from main.\n${"Detail. ".repeat(300)}\n`,
    );
    const sections = yield* memories.importNative({
      source: "codex",
      sourceDir: codex,
      scope: project,
    });
    assert.deepEqual(sections, { imported: 2, deduplicated: 0, rejectedSecrets: 0, skipped: 0 });
    assert.deepEqual(yield* titlesFor("relay deploys"), ["Relay deploys"]);

    const missing = yield* Effect.flip(
      memories.importNative({
        source: "codex",
        sourceDir: path.join(codex, "missing"),
        scope: project,
      }),
    );
    assert.equal(missing._tag, "MemoryIoError");

    const bounded = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-bounds-" });
    const deepDir = path.join(bounded, "d1", "d2", "d3", "d4", "d5");
    yield* fs.makeDirectory(deepDir, { recursive: true });
    yield* fs.writeFileString(path.join(bounded, "ok.md"), "# Bounded\n\nWithin import bounds.\n");
    yield* fs.writeFileString(path.join(bounded, "huge.md"), `# Huge\n\n${"a".repeat(300_000)}\n`);
    yield* fs.writeFileString(path.join(deepDir, "too-deep.md"), "# Deep\n\nPast max depth.\n");
    yield* fs.symlink(path.join(claude, "release-notes.md"), path.join(bounded, "link.md"));
    const boundedResult = yield* memories.importNative({
      source: "codex",
      sourceDir: bounded,
      scope: { type: "project", scopeKey: "bounded-repo" },
    });
    assert.deepEqual(boundedResult, {
      imported: 1,
      deduplicated: 0,
      rejectedSecrets: 0,
      skipped: 1,
    });
    assert.deepEqual(yield* titlesFor("bounded", { scopeKey: "bounded-repo" }), ["Bounded"]);
  }).pipe(Effect.scoped, Effect.provide(layerTest)),
);
