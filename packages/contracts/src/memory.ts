import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  MemoryId,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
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

const MemoryScopeType = Schema.Literals(["global", "project", "path"]);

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

/** The most characters a saved memory's text can have, and the most symbols or cues. */
export const MEMORY_LIMITS = { title: 120, summary: 240, body: 4_000, terms: 12 } as const;

const MemoryTerms = Schema.Array(TrimmedNonEmptyString).check(
  Schema.isMaxLength(MEMORY_LIMITS.terms),
);

export const MemorySaveInput = Schema.Struct({
  scope: MemoryScope,
  kind: MemoryKind,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(MEMORY_LIMITS.title)),
  summary: TrimmedNonEmptyString.check(Schema.isMaxLength(MEMORY_LIMITS.summary)),
  body: TrimmedNonEmptyString.check(Schema.isMaxLength(MEMORY_LIMITS.body)),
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

/** A client names a project, and the server finds the key its memories are stored under. */
const MemoryProjectScope = {
  projectId: Schema.optionalKey(ProjectId),
  /** Wins over `projectId`. */
  scopeKey: Schema.optionalKey(TrimmedNonEmptyString),
};

export class MemoryRpcError extends Schema.TaggedError<MemoryRpcError>()("MemoryRpcError", {
  reason: Schema.Literals(["memory_not_found", "project_not_found", "invalid_request", "failed"]),
  message: Schema.String,
}) {}

export const MemoryListRpcInput = Schema.Struct({
  ...MemoryProjectScope,
  scopeType: Schema.optionalKey(MemoryScopeType),
  kind: Schema.optionalKey(MemoryKind),
  status: Schema.optionalKey(MemoryStatus),
  pinnedOnly: Schema.optionalKey(Schema.Boolean),
  unreviewedOnly: Schema.optionalKey(Schema.Boolean),
  limit: Schema.optionalKey(PositiveInt.check(Schema.isLessThanOrEqualTo(500))),
});
export type MemoryListRpcInput = typeof MemoryListRpcInput.Type;

export const MemoryListRpcResult = Schema.Struct({
  memories: Schema.Array(MemoryRecord),
  /** Active unreviewed memories in the whole scope, whatever the other filters leave out. */
  unreviewedCount: NonNegativeInt,
  /** Null when the list covers every project. */
  scopeKey: Schema.NullOr(Schema.String),
});
export type MemoryListRpcResult = typeof MemoryListRpcResult.Type;

export const MemorySearchRpcInput = Schema.Struct({
  ...MemorySearchInput.fields,
  ...MemoryProjectScope,
});
export type MemorySearchRpcInput = typeof MemorySearchRpcInput.Type;

export const MemorySearchRpcResult = Schema.Struct({ hits: Schema.Array(MemorySearchHit) });
export type MemorySearchRpcResult = typeof MemorySearchRpcResult.Type;

export const MemoryGetRpcInput = Schema.Struct({ id: MemoryId });
export type MemoryGetRpcInput = typeof MemoryGetRpcInput.Type;

export const MemoryGetRpcResult = Schema.Struct({ memory: Schema.NullOr(MemoryRecord) });
export type MemoryGetRpcResult = typeof MemoryGetRpcResult.Type;

// The server records who saved it and from where, so a client cannot claim to be an agent.
const {
  scope: _scope,
  origin: _origin,
  provenance: _provenance,
  ...savedFields
} = MemorySaveInput.fields;

export const MemorySaveRpcInput = Schema.Union([
  Schema.Struct({ ...savedFields, scope: MemoryScope }),
  Schema.Struct({
    ...savedFields,
    projectId: ProjectId,
    scopeType: Schema.Literals(["project", "global"]),
  }),
  Schema.Struct({
    ...savedFields,
    projectId: ProjectId,
    scopeType: Schema.Literal("path"),
    /** A folder, relative to the repository. */
    pathPrefix: TrimmedNonEmptyString,
  }),
]);
export type MemorySaveRpcInput = typeof MemorySaveRpcInput.Type;

export const MemorySaveRpcResult = MemorySaveResult;
export type MemorySaveRpcResult = typeof MemorySaveRpcResult.Type;

export const MemoryUpdateRpcInput = Schema.Struct({
  id: MemoryId,
  title: Schema.optionalKey(savedFields.title),
  summary: Schema.optionalKey(savedFields.summary),
  body: Schema.optionalKey(savedFields.body),
  kind: Schema.optionalKey(MemoryKind),
  pinned: Schema.optionalKey(Schema.Boolean),
  symbols: savedFields.symbols,
  cues: savedFields.cues,
  /** `false` puts the memory back among the unreviewed ones. */
  reviewed: Schema.optionalKey(Schema.Boolean),
});
export type MemoryUpdateRpcInput = typeof MemoryUpdateRpcInput.Type;

export const MemoryUpdateRpcResult = Schema.Union([
  Schema.Struct({ outcome: Schema.Literal("updated"), memory: MemoryRecord }),
  Schema.Struct({ outcome: Schema.Literal("rejected_secret"), reason: Schema.String }),
]);
export type MemoryUpdateRpcResult = typeof MemoryUpdateRpcResult.Type;

export const MemoryRetractRpcInput = Schema.Struct({
  id: MemoryId,
  reason: Schema.optionalKey(TrimmedNonEmptyString.check(Schema.isMaxLength(240))),
});
export type MemoryRetractRpcInput = typeof MemoryRetractRpcInput.Type;

export const MemoryRetractRpcResult = Schema.Struct({ memory: MemoryRecord });
export type MemoryRetractRpcResult = typeof MemoryRetractRpcResult.Type;

export const MemoryMarkReviewedRpcInput = Schema.Struct({
  ids: Schema.Array(MemoryId).check(Schema.isMaxLength(500)),
});
export type MemoryMarkReviewedRpcInput = typeof MemoryMarkReviewedRpcInput.Type;

export const MemoryMarkReviewedRpcResult = Schema.Struct({
  /** How many of them were unreviewed. */
  reviewedCount: NonNegativeInt,
});
export type MemoryMarkReviewedRpcResult = typeof MemoryMarkReviewedRpcResult.Type;

export const MemoryNativeSource = Schema.Literals(["claude", "codex"]);
export type MemoryNativeSource = typeof MemoryNativeSource.Type;

export const MemoryImportNativeRpcInput = Schema.Struct({
  source: MemoryNativeSource,
  /** Where the memories go. Without one they become global. */
  projectId: Schema.optionalKey(ProjectId),
  /** A folder on the server. Defaults to where the agent keeps its memories. */
  sourcePath: Schema.optionalKey(TrimmedNonEmptyString),
});
export type MemoryImportNativeRpcInput = typeof MemoryImportNativeRpcInput.Type;

export const MemoryImportNativeRpcResult = Schema.Struct({
  imported: NonNegativeInt,
  deduplicated: NonNegativeInt,
  /** Notes left out because they are empty, too long, or hold a password or key. */
  skipped: NonNegativeInt,
});
export type MemoryImportNativeRpcResult = typeof MemoryImportNativeRpcResult.Type;

/** Without a project, exports every project's memories. */
export const MemoryExportMarkdownRpcInput = Schema.Struct(MemoryProjectScope);
export type MemoryExportMarkdownRpcInput = typeof MemoryExportMarkdownRpcInput.Type;

export const MemoryExportMarkdownRpcResult = Schema.Struct({
  path: Schema.String,
  count: NonNegativeInt,
});
export type MemoryExportMarkdownRpcResult = typeof MemoryExportMarkdownRpcResult.Type;

export const MemoryThreadOptOutGetInput = Schema.Struct({ threadId: ThreadId });
export type MemoryThreadOptOutGetInput = typeof MemoryThreadOptOutGetInput.Type;

export const MemoryThreadOptOutSetInput = Schema.Struct({
  threadId: ThreadId,
  disabled: Schema.Boolean,
});
export type MemoryThreadOptOutSetInput = typeof MemoryThreadOptOutSetInput.Type;

export const MemoryThreadOptOutResult = Schema.Struct({
  threadId: ThreadId,
  /** True when the user turned memory off for this thread. */
  disabled: Schema.Boolean,
});
export type MemoryThreadOptOutResult = typeof MemoryThreadOptOutResult.Type;

/** The highest `dailyExtractCap` a settings page offers. */
export const MAX_MEMORY_DAILY_EXTRACT_CAP = 500;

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
