import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { type MemoryId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as MemoryService from "../../apps/server/src/memory/MemoryService.ts";
import * as ProjectionStore from "../../apps/server/src/orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import {
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../apps/server/testkit/PersistenceFixtures.ts";
import { buildCorpus, categories, type Category, type SearchCase } from "./cases.ts";

export const CaseResult = Schema.Struct({
  id: Schema.String,
  category: Schema.Literals(categories),
  query: Schema.String,
  rank: Schema.NullOr(Schema.Number),
  leaked: Schema.Array(Schema.String),
  hits: Schema.Array(Schema.String),
  ms: Schema.Number,
});
type CaseResult = typeof CaseResult.Type;

const Share = Schema.NullOr(Schema.Number);
export const Metrics = Schema.Struct({
  recallAt1: Share,
  recallAt5: Share,
  mrr: Share,
  exact: Share,
  paraphrase: Share,
  scoped: Share,
  contradiction: Share,
  contradictionLeakRate: Share,
  negativeFpr: Share,
  p50Ms: Schema.Number,
  p95Ms: Schema.Number,
});
export type Metrics = typeof Metrics.Type;

export const THRESHOLDS = {
  recallAt5: { min: 0.95 },
  recallAt1: { min: 0.88 },
  mrr: { min: 0.92 },
  exact: { min: 0.98 },
  scoped: { min: 0.98 },
  paraphrase: { min: 0.85 },
  contradictionLeakRate: { max: 0 },
  negativeFpr: { max: 0.05 },
} as const satisfies Partial<
  Record<keyof Metrics, { readonly min: number } | { readonly max: number }>
>;
type Gate = keyof typeof THRESHOLDS;

export const gradeMetrics = (metrics: Metrics): ReadonlyArray<Gate> =>
  (Object.keys(THRESHOLDS) as Gate[]).filter((gate) => {
    const value = metrics[gate];
    const threshold = THRESHOLDS[gate];
    if (value === null) return false;
    return "min" in threshold ? value < threshold.min : value > threshold.max;
  });

const layer = Layer.mergeAll(MemoryService.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(
    Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
  ),
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "Warn")),
  Layer.provideMerge(TestClock.layer()),
);

const NOW = DateTime.makeUnsafe("2026-12-25T12:00:00Z");
const threadId = ThreadId.make("thread");
const runId = RunId.make("rolled-back-run");

const seed = Effect.fn("memorySearch.seed")(function* (scale: number) {
  const memories = yield* MemoryService.MemoryService;
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const corpus = buildCorpus(scale);
  yield* store.apply(threadCreatedEvent("thread", makeThread(threadId, NOW)));
  yield* store.apply(runEvent("run", "run.created", makeRun(threadId, runId, NOW)));
  const ids = new Map<string, MemoryId>();
  for (const { key, daysAgo, input, supersedes, rolledBack } of corpus) {
    yield* TestClock.setTime(DateTime.toEpochMillis(DateTime.subtract(NOW, { days: daysAgo })));
    const supersedesId = supersedes === undefined ? undefined : ids.get(supersedes);
    const result = yield* memories.save({
      ...input,
      body: input.summary,
      ...(supersedesId === undefined ? {} : { supersedesId }),
      ...(rolledBack === true ? { provenance: { threadId, runId, runOrdinal: 1 } } : {}),
    });
    const expected = supersedes === undefined ? "created" : "superseded";
    if (result.outcome !== expected) {
      return yield* Effect.die(`${key} was ${result.outcome}, not ${expected}`);
    }
    ids.set(key, result.memory.id);
  }
  yield* TestClock.setTime(DateTime.toEpochMillis(NOW));
  yield* store.apply(
    runEvent("rollback", "run.updated", makeRun(threadId, runId, NOW, { status: "rolled_back" })),
  );
  return new Map(Array.from(ids, ([key, id]) => [id, key]));
});

const mean = (values: ReadonlyArray<number>) =>
  values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;

const percentile = (values: ReadonlyArray<number>, share: number) =>
  values.toSorted((a, b) => a - b)[Math.ceil(values.length * share) - 1] ?? 0;

const measure = (results: ReadonlyArray<CaseResult>): Metrics => {
  const of = (category: Category) => results.filter((result) => result.category === category);
  const shareOf = (rows: ReadonlyArray<CaseResult>, test: (row: CaseResult) => boolean) =>
    mean(rows.map((row) => Number(test(row))));
  const within = (rows: ReadonlyArray<CaseResult>, places: number) =>
    shareOf(rows, ({ rank }) => rank !== null && rank <= places);
  const answerable = categories.every((category) => of(category).length > 0)
    ? results.filter((result) => result.category !== "negative")
    : [];
  const times = results.map((result) => result.ms);
  return {
    recallAt1: within(answerable, 1),
    recallAt5: within(answerable, 5),
    mrr: mean(answerable.map(({ rank }) => (rank === null ? 0 : 1 / rank))),
    exact: within(of("exact"), 5),
    paraphrase: within(of("paraphrase"), 5),
    scoped: shareOf(of("scoped"), ({ rank, leaked }) => rank === 1 && leaked.length === 0),
    contradiction: within(of("contradiction"), 5),
    contradictionLeakRate: shareOf(of("contradiction"), ({ leaked }) => leaked.length > 0),
    negativeFpr: shareOf(of("negative"), ({ hits }) => hits.length > 0),
    p50Ms: percentile(times, 0.5),
    p95Ms: percentile(times, 0.95),
  };
};

export const runCases = Effect.fn("memorySearch.runCases")(function* (
  scale: number,
  cases: ReadonlyArray<SearchCase>,
) {
  const stopwatch = yield* Clock.Clock;
  const searchAll = Effect.gen(function* () {
    const keys = yield* seed(scale);
    const memories = yield* MemoryService.MemoryService;
    const search = Effect.fnUntraced(function* (entry: SearchCase) {
      const { id, category, query, scopeKey, pathPrefix, expectedKey, forbiddenKeys } = entry;
      const startedAt = stopwatch.monotonicTimeNanosUnsafe();
      const found = yield* memories.search({
        query,
        limit: 20,
        ...(scopeKey === undefined ? {} : { scopeKey }),
        ...(pathPrefix === undefined ? {} : { cwdPath: pathPrefix }),
      });
      const ms = Number(stopwatch.monotonicTimeNanosUnsafe() - startedAt) / 1e6;
      const hits = found.map((hit) => keys.get(hit.card.id) ?? hit.card.id);
      const index = expectedKey === undefined ? -1 : hits.indexOf(expectedKey);
      return {
        id,
        category,
        query,
        rank: index === -1 ? null : index + 1,
        leaked: hits.filter((key) => forbiddenKeys.includes(key)),
        hits,
        ms,
      } satisfies CaseResult;
    });
    // The first pass compiles statements and warms the JIT, so it is not timed.
    yield* Effect.forEach(cases, search, { discard: true });
    return yield* Effect.forEach(cases, search);
  });
  const results = yield* searchAll.pipe(Effect.provide(layer));
  return { scale, metrics: measure(results), cases: results };
});
