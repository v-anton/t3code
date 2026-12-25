import type { MemoryProvenance, MemoryRecord, MemoryScope } from "@t3tools/contracts/memory";
import type {
  MemoryExtractionExistingItem,
  MemoryExtractionOp,
} from "@t3tools/provider-core/server/textGeneration";
import * as Effect from "effect/Effect";

import * as MemoryService from "./MemoryService.ts";
import { clipText } from "./memoryText.ts";

const ACTOR = "extractor";
const MAX_TERMS = 12;

const clipTerms = (terms: ReadonlyArray<string>) =>
  terms
    .map((term) => clipText(term, 120))
    .filter((term) => term !== "")
    .slice(0, MAX_TERMS);

/**
 * Applies what the model returned and gives back the memories it changed. An operation on a memory
 * that is not in `existing` is dropped, so a made-up ID cannot change one the model never saw.
 */
export const applyExtractedOps = Effect.fn("applyExtractedOps")(function* (
  ops: ReadonlyArray<MemoryExtractionOp>,
  input: {
    readonly scopeKey: string;
    readonly existing: ReadonlyArray<Pick<MemoryExtractionExistingItem, "id" | "scope">>;
    readonly provenance?: MemoryProvenance;
  },
) {
  const memories = yield* MemoryService.MemoryService;
  const targets = new Map<string, (typeof input.existing)[number]>(
    input.existing.map((memory) => [memory.id, memory]),
  );
  const changed: Array<MemoryRecord> = [];
  for (const op of ops) {
    const target = op.op === "add" ? undefined : targets.get(op.targetId);
    if (op.op !== "add") {
      if (target === undefined) continue;
      targets.delete(target.id);
      if (op.op === "retract") {
        const reason = clipText(op.reason, 240);
        changed.push(yield* memories.retract({ id: target.id, reason, actor: ACTOR }));
        continue;
      }
    }
    const title = clipText(op.title, 120);
    const summary = clipText(op.summary, 240);
    if (title === "" || summary === "") continue;
    const scope: MemoryScope =
      target?.scope ??
      (op.op === "add" && op.scope === "global"
        ? { type: "global" }
        : { type: "project", scopeKey: input.scopeKey });
    const result = yield* memories.save(
      {
        scope,
        kind: op.kind,
        title,
        summary,
        body: clipText(op.body, 4_000) || summary,
        cues: clipTerms(op.cues),
        symbols: clipTerms(op.symbols),
        origin: "async_extract",
        ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
        ...(target === undefined ? {} : { supersedesId: target.id }),
      },
      { actor: ACTOR },
    );
    if (result.outcome === "rejected_secret" || result.outcome === "skipped_rolled_back") {
      yield* Effect.logWarning("Did not keep an extracted memory", { outcome: result.outcome });
      continue;
    }
    changed.push(result.memory);
  }
  return changed;
});
