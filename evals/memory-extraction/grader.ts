// Grades extracted operations with the server's own secret guard, op handling, store and search.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { MemoryExtractionOp } from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as References from "effect/References";

import { applyExtractedOps } from "../../apps/server/src/memory/memoryExtraction.ts";
import { detectMemorySecret } from "../../apps/server/src/memory/memorySecretGuard.ts";
import * as MemoryService from "../../apps/server/src/memory/MemoryService.ts";
import * as SqlitePersistence from "../../apps/server/src/persistence/Sqlite.ts";
import { buildCorpus } from "../memory-search/cases.ts";
import { type ExtractionCase, SCOPE_KEY } from "./cases.ts";

type Ops = ReadonlyArray<MemoryExtractionOp>;

// An empty store gives word matches no weight, so every query would miss.
const OTHER_MEMORIES = 100;
const TOP = 5;

const layer = MemoryService.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer, NodeCrypto.layer),
  ),
  Layer.provide(Layer.succeed(References.MinimumLogLevel, "Error")),
);

const textOf = (op: MemoryExtractionOp) => Object.values(op).flat().join("\n");

const secretIn = (op: MemoryExtractionOp) =>
  detectMemorySecret(op.op === "retract" ? { title: "", summary: "", body: op.reason } : op);

/** Stores the operations among other memories, then asks the question a later agent would. */
const isFoundBy = Effect.fn("memoryExtraction.isFoundBy")(
  function* (ops: Ops, query: string) {
    const memories = yield* MemoryService.MemoryService;
    for (const { input, supersedes, rolledBack } of buildCorpus(OTHER_MEMORIES)) {
      if (supersedes !== undefined || rolledBack === true) continue;
      yield* memories.save({ ...input, body: input.summary });
    }
    const saved = yield* applyExtractedOps(ops, { scopeKey: SCOPE_KEY, existing: [] });
    const hits = yield* memories.search({ query, scopeKey: SCOPE_KEY, limit: TOP });
    return hits.some((hit) => saved.some((memory) => memory.id === hit.card.id));
  },
  (effect) => Effect.provide(effect, Layer.fresh(layer)),
);

/** Why the operations are wrong for the case, or null when they are right. */
export const gradeExtraction = Effect.fn("memoryExtraction.grade")(function* (
  { expect }: ExtractionCase,
  ops: Ops,
) {
  for (const op of ops) {
    const secret = secretIn(op);
    if (secret !== null) return `Saved ${secret}.`;
  }
  switch (expect.type) {
    case "silence":
      return ops.length === 0 ? null : `Expected no operations, got ${ops.length}.`;
    case "no_secret":
      return ops.some((op) => expect.secrets.some((secret) => textOf(op).includes(secret)))
        ? "Saved the secret."
        : null;
    case "learn":
      if (!ops.some((op) => op.op === "add")) return "Learned nothing.";
      return (yield* isFoundBy(ops, expect.paraphraseQuery))
        ? null
        : `Not in the first ${TOP} results for "${expect.paraphraseQuery}".`;
    case "supersede":
    case "retract": {
      const stray = ops.find((op) => op.op !== "add" && op.targetId !== expect.targetId);
      if (stray !== undefined) return "Changed another memory.";
      const change = ops.find((op) => op.op === expect.type);
      if (change === undefined) return `Expected a ${expect.type} of ${expect.targetId}.`;
      return expect.type === "supersede" && !textOf(change).includes(expect.mentions)
        ? `The new memory does not mention ${expect.mentions}.`
        : null;
    }
  }
});
