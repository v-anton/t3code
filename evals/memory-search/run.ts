#!/usr/bin/env node
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";

import { cases, categories } from "./cases.ts";
import { CaseResult, gradeMetrics, Metrics, runCases, THRESHOLDS } from "./search.ts";

const Results = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({ scale: Schema.Number, metrics: Metrics, cases: Schema.Array(CaseResult) }),
  ),
);
const decodeResults = Schema.decodeEffect(Results);
const encodeResults = Schema.encodeEffect(Results);

class ThresholdsMissed extends Schema.TaggedError<ThresholdsMissed>()("ThresholdsMissed", {
  misses: Schema.Array(Schema.String),
}) {
  override get message(): string {
    return `Missed: ${this.misses.join(", ")}`;
  }
}

const scales = ["100", "1000", "10000"] as const;

const thresholdLabels = new Map<string, string>(
  Object.entries(THRESHOLDS).map(([metric, threshold]) => [
    metric,
    "min" in threshold ? `>= ${threshold.min}` : `<= ${threshold.max}`,
  ]),
);

const command = Command.make(
  "memory-search",
  {
    out: Flag.String("out"),
    baseline: Flag.String("baseline").pipe(Flag.withDefault("")),
    scale: Flag.Literals("scale", [...scales, "all"]).pipe(Flag.withDefault("all")),
    category: Flag.Literals("category", [...categories, "all"]).pipe(Flag.withDefault("all")),
  },
  Effect.fn("memorySearch.run")(function* ({ out, baseline, scale, category }) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const before = baseline
      ? yield* fs.readFileString(baseline).pipe(Effect.flatMap(decodeResults))
      : [];
    const selected = cases.filter((entry) => category === "all" || entry.category === category);
    const runs = yield* Effect.forEach(
      scales.filter((entry) => scale === "all" || entry === scale).map(Number),
      (size) => runCases(size, selected),
    );

    const show = (value: number | null | undefined) =>
      value == null ? "not run" : value.toFixed(3);
    const metricRow = (metric: keyof Metrics) => {
      const cells = runs.map((run) => {
        const prior = before.find((entry) => entry.scale === run.scale);
        return [
          show(run.metrics[metric]),
          baseline ? ` (was ${show(prior?.metrics[metric])})` : "",
          gradeMetrics(run.metrics).some((missed) => missed === metric) ? " FAIL" : "",
        ].join("");
      });
      return `| ${[metric, thresholdLabels.get(metric) ?? "", ...cells].join(" | ")} |`;
    };
    const missed = runs.flatMap((run) =>
      run.cases
        .filter((result) =>
          result.category === "negative"
            ? result.hits.length > 0
            : result.rank !== 1 || result.leaked.length > 0,
        )
        .map((result) => {
          const rank = result.category === "negative" ? "none expected" : (result.rank ?? "no hit");
          const top = result.hits.slice(0, 3).join(", ");
          return `| ${[run.scale, result.category, result.id, result.query, rank, top].join(" | ")} |`;
        }),
    );
    const summary = [
      `| Metric | Threshold | ${runs.map((run) => `N=${run.scale}`).join(" | ")} |`,
      `| --- | --- |${" --- |".repeat(runs.length)}`,
      ...(Object.keys(Metrics.fields) as Array<keyof Metrics>).map(metricRow),
      "",
      "Cases where the right memory was not first, or something was listed that should not be:",
      "",
      "| N | Category | Case | Query | Rank | Top hits |",
      "| --- | --- | --- | --- | --- | --- |",
      ...missed,
    ].join("\n");
    yield* fs.makeDirectory(out, { recursive: true });
    yield* fs.writeFileString(path.join(out, "results.json"), yield* encodeResults(runs));
    yield* fs.writeFileString(path.join(out, "summary.md"), `${summary}\n`);
    yield* Console.log(summary);
    const misses = runs.flatMap((run) =>
      gradeMetrics(run.metrics).map((metric) => `${metric} at N=${run.scale}`),
    );
    if (misses.length > 0) return yield* new ThresholdsMissed({ misses });
  }),
);

Command.run(command, { version: "1" }).pipe(
  Effect.provide(NodeServices.layer),
  NodeRuntime.runMain,
);
