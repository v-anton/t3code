#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";
import {
  buildMemoryExtractionPrompt,
  MemoryExtractionOutputSchema,
} from "@t3tools/provider-core/server/textGenerationPrompts";
import { toJsonSchemaObject } from "@t3tools/provider-core/server/textGenerationUtils";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import * as ServerConfig from "../../apps/server/src/config.ts";
import * as CodexTextGeneration from "../../apps/server/src/textGeneration/CodexTextGeneration.ts";
import { caseProblem, cases } from "./cases.ts";
import { gradeExtraction } from "./grader.ts";

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      id: Schema.String,
      model: Schema.String,
      sample: Schema.Number,
      /** Why the sample failed, or null when it passed. */
      failure: Schema.NullOr(Schema.String),
      ops: MemoryExtractionOutputSchema.fields.ops,
    }),
  ),
);
type Result = (typeof Results.Type)[number];
const decodeResults = Schema.decodeEffect(Results);
const encodeResults = Schema.encodeEffect(Results);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeUnknownEffect(CodexSettings);

class InvalidRun extends Schema.TaggedError<InvalidRun>()("InvalidRun", {
  problem: Schema.String,
}) {
  override get message(): string {
    return this.problem;
  }
}

class CasesFailed extends Schema.TaggedError<CasesFailed>()("CasesFailed", {
  ids: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Failed: ${this.ids.join(", ")}`;
  }
}

const passedOf = (rows: ReadonlyArray<Result>) => rows.filter((row) => row.failure === null).length;

const command = Command.make(
  "memory-extraction",
  {
    out: Flag.String("out"),
    model: Flag.String("model").pipe(Flag.withDefault("")),
    ids: Flag.String("case").pipe(Flag.withDefault("")),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    samples: Flag.Int("samples").pipe(Flag.withDefault(3)),
    dryRun: Flag.Boolean("dry-run"),
  },
  Effect.fn("memoryExtraction.run")(function* ({ out, model, ids, baseline, samples, dryRun }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const wanted = ids.split(",").filter((id) => id !== "");
    const unknown = wanted.filter((id) => cases.every((entry) => entry.id !== id));
    if (unknown.length > 0) {
      return yield* new InvalidRun({ problem: `Unknown case: ${unknown.join(", ")}.` });
    }
    if (samples < 1) return yield* new InvalidRun({ problem: "Use at least one sample." });
    const selected = cases.filter(({ id }) => wanted.length === 0 || wanted.includes(id));

    const problems = selected.flatMap((entry) => {
      const problem = caseProblem(entry);
      return problem === null ? [] : [`${entry.id}: ${problem}`];
    });
    if (problems.length > 0) return yield* new InvalidRun({ problem: problems.join("\n") });

    if (dryRun) {
      yield* fs.makeDirectory(path.join(out, "prompts"), { recursive: true });
      for (const entry of selected) {
        const { prompt } = buildMemoryExtractionPrompt(entry);
        yield* fs.writeFileString(path.join(out, "prompts", `${entry.id}.md`), `${prompt}\n`);
        yield* Console.log(
          `${entry.id}: ${prompt.length} characters, expects ${entry.expect.type}`,
        );
      }
      yield* fs.writeFileString(
        path.join(out, "schema.json"),
        yield* encodeJson(toJsonSchemaObject(MemoryExtractionOutputSchema)),
      );
      yield* Console.log(`Rendered ${selected.length} prompts to ${out}. No model was called.`);
      return;
    }

    if (model === "") {
      return yield* new InvalidRun({ problem: "Use --model <codex model> or --dry-run." });
    }
    const before = baseline
      ? (yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeResults))).filter(
          (row) => row.model === model,
        )
      : [];
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-memory-extraction-eval-" });
    const generation = yield* CodexTextGeneration.makeCodexTextGeneration(
      yield* decodeSettings({}),
    );
    const results: Array<Result> = [];
    const failed: Array<string> = [];
    const table = ["| Case | Passed | Baseline | Failures |", "| --- | --- | --- | --- |"];
    for (const entry of selected) {
      const rows: Array<Result> = [];
      for (let sample = 1; sample <= samples; sample++) {
        const { ops, failure } = yield* generation
          .extractMemories({
            cwd,
            existingMemories: entry.existingMemories,
            messages: entry.messages,
            modelSelection: { instanceId: ProviderInstanceId.make("codex"), model },
          })
          .pipe(
            Effect.flatMap(({ ops }) =>
              Effect.map(gradeExtraction(entry, ops), (failure) => ({ ops, failure })),
            ),
            Effect.catchTags({
              TextGenerationError: (error) => Effect.succeed({ ops: [], failure: error.detail }),
            }),
          );
        rows.push({ id: entry.id, model, sample, failure, ops });
      }
      results.push(...rows);
      const passed = passedOf(rows);
      if (passed * 2 <= samples) failed.push(entry.id);
      const prior = before.filter((row) => row.id === entry.id);
      const failures = [...new Set(rows.flatMap((row) => row.failure ?? []))].join(" ");
      const was = prior.length === 0 ? "not run" : `${passedOf(prior)}/${prior.length}`;
      table.push(`| ${entry.id} | ${passed}/${samples} | ${was} | ${failures} |`);
      yield* Console.log(`${entry.id} passed ${passed}/${samples}`);
    }
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(results));
    yield* fs.writeFileString(path.join(out, "summary.md"), `${table.join("\n")}\n`);
    if (failed.length > 0) return yield* new CasesFailed({ ids: failed });
  }, Effect.scoped),
);

if (import.meta.main) {
  Command.run(command, { version: "1" }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-extraction-eval-state-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
    NodeRuntime.runMain,
  );
}
