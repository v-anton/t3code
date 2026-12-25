import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { cases } from "./cases.ts";
import { gradeMetrics, type Metrics, runCases } from "./search.ts";

// Free and repeatable, so unlike the model evals every case runs in CI. The largest corpus takes
// half a minute to save, so only the command searches it.
it.effect.each([100, 1_000])("finds the right memory among %d", (scale) =>
  Effect.gen(function* () {
    expect(cases).toHaveLength(100);
    const run = yield* runCases(scale, cases);
    const missed = run.cases.filter((result) => result.rank !== 1);
    expect(gradeMetrics(run.metrics), JSON.stringify([run.metrics, missed], null, 2)).toEqual([]);
  }),
);

const atThreshold: Metrics = {
  recallAt1: 0.88,
  recallAt5: 0.95,
  mrr: 0.92,
  exact: 0.98,
  paraphrase: 0.85,
  scoped: 0.98,
  contradiction: 1,
  contradictionLeakRate: 0,
  negativeFpr: 0.05,
  p50Ms: 1,
  p95Ms: 1,
};

it("fails each metric that is past its threshold, and only that one", () => {
  expect(gradeMetrics(atThreshold)).toEqual([]);
  for (const [metric, value] of Object.entries({
    recallAt1: 0.87,
    recallAt5: 0.94,
    mrr: 0.91,
    exact: 0.97,
    paraphrase: 0.84,
    scoped: 0.97,
    contradictionLeakRate: 0.01,
    negativeFpr: 0.06,
  })) {
    expect(gradeMetrics({ ...atThreshold, [metric]: value })).toEqual([metric]);
  }
});
