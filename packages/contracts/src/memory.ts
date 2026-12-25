import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MemoryId,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TrimmedString,
} from "./baseSchemas.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

export const MemoryKind = Schema.Literals([
  "preference",
  "decision",
  "pitfall",
  "fact",
  "workflow",
  "reference",
]);
export type MemoryKind = typeof MemoryKind.Type;

export const MemoryStatus = Schema.Literals([
  "active",
  "superseded",
  "archived",
  "retracted",
  "rolled_back",
]);
export type MemoryStatus = typeof MemoryStatus.Type;

export const MemoryOrigin = Schema.Literals([
  "inline",
  "async_extract",
  "copilot_hook",
  "user_ui",
  "imported",
]);
export type MemoryOrigin = typeof MemoryOrigin.Type;

export const NativeMemoryMode = Schema.Literals(["coexist", "bridge", "t3-authoritative"]);
export type NativeMemoryMode = typeof NativeMemoryMode.Type;

export const MemoryScope = Schema.Union([
  Schema.Struct({ type: Schema.Literal("global") }),
  Schema.Struct({ type: Schema.Literal("project"), scopeKey: TrimmedNonEmptyString }),
  Schema.Struct({
    type: Schema.Literal("path"),
    scopeKey: TrimmedNonEmptyString,
    pathPrefix: TrimmedNonEmptyString,
  }),
]);
export type MemoryScope = typeof MemoryScope.Type;

export const MemoryProvenance = Schema.Struct({
  threadId: Schema.NullOr(ThreadId),
  runId: Schema.NullOr(RunId),
  runOrdinal: Schema.NullOr(NonNegativeInt),
});
export type MemoryProvenance = typeof MemoryProvenance.Type;

/** What a search returns: enough to choose a memory without loading its body. */
export const MemoryCard = Schema.Struct({
  id: MemoryId,
  scope: MemoryScope,
  kind: MemoryKind,
  pinned: Schema.Boolean,
  title: TrimmedNonEmptyString,
  summary: TrimmedNonEmptyString,
  symbols: Schema.Array(TrimmedNonEmptyString),
  updatedAt: IsoDateTime,
});
export type MemoryCard = typeof MemoryCard.Type;

export const MemoryRecord = Schema.Struct({
  ...MemoryCard.fields,
  body: TrimmedNonEmptyString,
  cues: Schema.Array(TrimmedNonEmptyString),
  status: MemoryStatus,
  supersededBy: Schema.NullOr(MemoryId),
  confidence: Schema.Finite,
  reinforcements: NonNegativeInt,
  origin: MemoryOrigin,
  provenance: MemoryProvenance,
  reviewedAt: Schema.NullOr(IsoDateTime),
  createdAt: IsoDateTime,
  lastRecalledAt: Schema.NullOr(IsoDateTime),
});
export type MemoryRecord = typeof MemoryRecord.Type;

export const MemorySearchHit = Schema.Struct({ card: MemoryCard, score: Schema.Finite });
export type MemorySearchHit = typeof MemorySearchHit.Type;

const MemoryTerms = Schema.Array(TrimmedNonEmptyString).check(Schema.isMaxLength(12));

export const MemorySaveInput = Schema.Struct({
  scope: MemoryScope,
  kind: MemoryKind,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(120)),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(240)),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(4_000)),
  symbols: Schema.optionalKey(MemoryTerms),
  cues: Schema.optionalKey(MemoryTerms),
  pinned: Schema.optionalKey(Schema.Boolean),
  origin: Schema.optionalKey(MemoryOrigin),
  provenance: Schema.optionalKey(MemoryProvenance),
  supersedesId: Schema.optionalKey(MemoryId),
});
export type MemorySaveInput = typeof MemorySaveInput.Type;

export const MemorySaveResult = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("created"), memory: MemoryRecord }),
  Schema.Struct({ outcome: Schema.Literal("deduplicated"), memory: MemoryRecord }),
  Schema.Struct({
    outcome: Schema.Literal("superseded"),
    memory: MemoryRecord,
    replacedId: MemoryId,
  }),
  Schema.Struct({ outcome: Schema.Literal("rejected_secret"), reason: Schema.String }),
  Schema.Struct({ outcome: Schema.Literal("skipped_rolled_back"), runId: RunId }),
]);
export type MemorySaveResult = typeof MemorySaveResult.Type;

export const MemorySearchInput = Schema.Struct({
  query: TrimmedNonEmptyString.check(Schema.isMaxLength(400)),
  scopeKey: Schema.optionalKey(TrimmedNonEmptyString),
  cwdPath: Schema.optionalKey(TrimmedString),
  kind: Schema.optionalKey(MemoryKind),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(20))),
});
export type MemorySearchInput = typeof MemorySearchInput.Type;

export const MemoryHint = Schema.Struct({
  id: MemoryId,
  kind: MemoryKind,
  scopeLabel: Schema.String,
  title: Schema.String,
  summary: Schema.String,
});
export type MemoryHint = typeof MemoryHint.Type;

export const MemoryRetentionResult = Schema.Struct({
  archivedCount: NonNegativeInt,
  purgedCount: NonNegativeInt,
});
export type MemoryRetentionResult = typeof MemoryRetentionResult.Type;

export const MemorySettings = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  /** Learns from finished runs with a background model call. Only applies while `enabled`. */
  autoExtractEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  dailyExtractCap: NonNegativeInt.pipe(Schema.withDecodingDefault(Effect.succeed(50))),
  markdownExportEnabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  nativeMode: NativeMemoryMode.pipe(Schema.withDecodingDefault(Effect.succeed("bridge" as const))),
  /** Instances without an entry follow `nativeMode`. */
  providerNativeModes: Schema.Record(ProviderInstanceId, NativeMemoryMode).pipe(
    Schema.withDecodingDefault(Effect.succeed({})),
  ),
});
export type MemorySettings = typeof MemorySettings.Type;
