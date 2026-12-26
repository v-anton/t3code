import { MemoryId, type RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MemoryCard,
  MemoryRecord,
  type MemoryHint,
  type MemoryKind,
  type MemoryRetentionResult,
  type MemorySaveInput,
  type MemorySaveResult,
  type MemoryScope,
  type MemorySearchHit,
  type MemorySearchInput,
  type MemoryStatus,
} from "@t3tools/contracts/memory";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { fitMemoryHints, renderMemoryManifest, renderMemoryMarkdown } from "./memoryManifest.ts";
import { detectMemorySecret } from "./memorySecretGuard.ts";
import {
  readMemoryIndexes,
  reindexMemory,
  rollbackMemoriesForRunStatements,
  unindexMemories,
} from "./memorySql.ts";
import {
  buildFtsOrQuery,
  extractSearchTerms,
  extractTrigramSubstrings,
  hasConflictingFact,
  isWithinPathPrefix,
  jaccardSimilarity,
  normalizePathPrefix,
  parseNativeMemory,
  structuralBoost,
  termCoverage,
} from "./memoryText.ts";

export class MemoryStorageError extends Schema.TaggedError<MemoryStorageError>()(
  "MemoryStorageError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `The memory store failed to ${this.operation}.`;
  }
}

export class MemoryNotFoundError extends Schema.TaggedError<MemoryNotFoundError>()(
  "MemoryNotFoundError",
  { memoryId: MemoryId },
) {
  override get message(): string {
    return `No memory has the ID ${this.memoryId}.`;
  }
}

export class MemoryIoError extends Schema.TaggedError<MemoryIoError>()("MemoryIoError", {
  operation: Schema.Literals(["export", "import"]),
  path: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Could not ${this.operation} memories at ${this.path}.`;
  }
}

interface MemoryRejectedSecret {
  readonly outcome: "rejected_secret";
  readonly reason: string;
}

export class MemoryService extends Context.Service<
  MemoryService,
  {
    /** Refuses secrets, and folds a near-duplicate into the memory that already says it. */
    readonly save: (
      input: MemorySaveInput,
      options?: { readonly actor?: string },
    ) => Effect.Effect<MemorySaveResult, MemoryStorageError>;
    /** Without a `scopeKey`, searches every project. */
    readonly search: (
      input: MemorySearchInput,
    ) => Effect.Effect<ReadonlyArray<MemorySearchHit>, MemoryStorageError>;
    /** Full records in the order of `ids`, leaving out unknown ones. */
    readonly get: (
      ids: ReadonlyArray<MemoryId>,
      options?: { readonly touchRecalled?: boolean; readonly scopeKey?: string },
    ) => Effect.Effect<ReadonlyArray<MemoryRecord>, MemoryStorageError>;
    /** A `scopeKey` lists that project's memories and the global ones. */
    readonly list: (input?: {
      readonly scopeKey?: string;
      readonly scopeType?: MemoryScope["type"];
      readonly status?: MemoryStatus;
      readonly kind?: MemoryKind;
      readonly pinnedOnly?: boolean;
      readonly unreviewedOnly?: boolean;
      readonly limit?: number;
    }) => Effect.Effect<ReadonlyArray<MemoryRecord>, MemoryStorageError>;
    /** Active memories nobody has reviewed, in the scope `list` covers for the same `scopeKey`. */
    readonly countUnreviewed: (scopeKey?: string) => Effect.Effect<number, MemoryStorageError>;
    /** Every project that has, or had, a memory of its own. */
    readonly listScopeKeys: Effect.Effect<ReadonlyArray<string>, MemoryStorageError>;
    readonly update: (input: {
      readonly id: MemoryId;
      readonly title?: string;
      readonly summary?: string;
      readonly body?: string;
      readonly symbols?: ReadonlyArray<string>;
      readonly cues?: ReadonlyArray<string>;
      readonly kind?: MemoryKind;
      readonly pinned?: boolean;
      /** `false` puts the memory back among the unreviewed ones. */
      readonly reviewed?: boolean;
      readonly actor?: string;
    }) => Effect.Effect<
      MemoryRecord | MemoryRejectedSecret,
      MemoryNotFoundError | MemoryStorageError
    >;
    readonly retract: (input: {
      readonly id: MemoryId;
      readonly reason?: string;
      readonly actor?: string;
    }) => Effect.Effect<MemoryRecord, MemoryNotFoundError | MemoryStorageError>;
    /** Returns how many of the memories were unreviewed. */
    readonly markReviewed: (
      ids: ReadonlyArray<MemoryId>,
      actor?: string,
    ) => Effect.Effect<number, MemoryStorageError>;
    /** The projection store already does this for a run it rolls back. */
    readonly rollbackRuns: (
      runIds: ReadonlyArray<RunId>,
    ) => Effect.Effect<void, MemoryStorageError>;
    /** Without a `scopeKey`, covers global memories only. */
    readonly buildSessionManifest: (input: {
      readonly scopeKey?: string;
      readonly cwdPath?: string;
      readonly maxBytes?: number;
    }) => Effect.Effect<
      | {
          readonly text: string;
          readonly includedIds: ReadonlyArray<MemoryId>;
          readonly pinnedIds: ReadonlyArray<MemoryId>;
        }
      | undefined,
      MemoryStorageError
    >;
    /** Without a `scopeKey`, picks from global memories only. */
    readonly selectTurnHints: (input: {
      readonly query: string;
      readonly scopeKey?: string;
      readonly cwdPath?: string;
      readonly excludeIds?: ReadonlySet<MemoryId>;
      readonly maxHints?: number;
      readonly maxBytes?: number;
    }) => Effect.Effect<ReadonlyArray<MemoryHint>, MemoryStorageError>;
    readonly runRetention: (options?: {
      readonly archiveAfterDays?: number;
      readonly purgeAfterDays?: number;
    }) => Effect.Effect<MemoryRetentionResult, MemoryStorageError>;
    readonly exportMarkdown: (input: {
      readonly scopeKey?: string;
      readonly outputPath: string;
      readonly title?: string;
    }) => Effect.Effect<
      { readonly count: number; readonly path: string },
      MemoryStorageError | MemoryIoError
    >;
    /** Copies the memory files an agent keeps for itself. Never writes to `sourceDir`. */
    readonly importNative: (input: {
      readonly source: "claude" | "codex";
      readonly sourceDir: string;
      readonly scope: MemoryScope;
    }) => Effect.Effect<
      {
        readonly imported: number;
        readonly deduplicated: number;
        readonly rejectedSecrets: number;
        readonly skipped: number;
      },
      MemoryStorageError | MemoryIoError
    >;
    readonly isThreadOptedOut: (threadId: ThreadId) => Effect.Effect<boolean, MemoryStorageError>;
    /** The thread does not have to exist yet, so it can start without memory. */
    readonly setThreadOptOut: (
      threadId: ThreadId,
      disabled: boolean,
    ) => Effect.Effect<void, MemoryStorageError>;
  }
>()("t3/memory/MemoryService") {}

const SYSTEM_ACTOR = "system";
const DUPLICATE_SIMILARITY = 0.42;
const MAX_TERMS = 12;
const MAX_BODY_CHARS = 4_000;
const MAX_QUERY_CHARS = 400;
const LIST_LIMIT = 200;
const MANIFEST_CANDIDATES = 100;
const RETENTION_BATCH = 500;
const MAX_IMPORT_DEPTH = 4;
const MAX_IMPORT_ENTRIES = 2_000;
const MAX_IMPORT_FILES = 200;
const MAX_IMPORT_FILE_BYTES = 256 * 1024;

const encodeStrings = Schema.encodeSync(Schema.fromJsonString(Schema.Array(Schema.String)));
const encodeDetail = Schema.encodeSync(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.String)),
);
const decodeRecords = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ memory: Schema.fromJsonString(MemoryRecord) })),
);
const decodeCards = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      memory: Schema.fromJsonString(MemoryCard),
      cues: Schema.fromJsonString(Schema.Array(Schema.String)),
      lexical: Schema.NullOr(Schema.Finite),
    }),
  ),
);
type Candidate = Effect.Success<ReturnType<typeof decodeCards>>[number];

const scopeColumns = (scope: MemoryScope) => {
  if (scope.type === "global") return { type: "global", key: "", pathPrefix: null };
  const pathPrefix = scope.type === "path" ? normalizePathPrefix(scope.pathPrefix) : "";
  return pathPrefix === ""
    ? { type: "project", key: scope.scopeKey, pathPrefix: null }
    : { type: "path", key: scope.scopeKey, pathPrefix };
};

const boostOf = (
  card: MemoryCard,
  scopeKey: string | undefined,
  cwdPath: string | undefined,
  now: DateTime.Utc,
) => {
  const scope = scopeColumns(card.scope);
  return structuralBoost(
    {
      scopeType: scope.type,
      scopeKey: scope.key,
      pathPrefix: scope.pathPrefix,
      updatedAtMs: Date.parse(card.updatedAt),
    },
    scopeKey,
    cwdPath,
    DateTime.toEpochMillis(now),
  );
};

const relevance = (
  { memory, cues, lexical }: Candidate,
  terms: ReadonlyArray<string>,
  substrings: ReadonlyArray<string>,
  boost: number,
  activeCount: number,
) => {
  const symbols = memory.symbols.join(" ");
  let score = 0;
  if (lexical !== null) {
    const coverage = termCoverage(
      terms,
      `${memory.title} ${memory.summary} ${cues.join(" ")} ${symbols}`,
    );
    const words = lexical * boost * (0.35 + 0.65 * coverage);
    // FTS5 BM25 scales with log(N), so scale the lexical floor with active corpus size.
    const floor = 11.5 * (Math.log(Math.max(activeCount, 20) + 1) / Math.log(1001));
    if ((words >= floor && (terms.length < 3 || coverage >= 0.25)) || coverage >= 0.5) {
      score += words;
    }
  }
  const names = `${memory.title} ${symbols}`.toLowerCase();
  const share =
    substrings.length === 0
      ? 0
      : substrings.filter((part) => names.includes(part)).length / substrings.length;
  if (share > 0 && (score > 0 || substrings.length <= 2 || share >= 0.5)) {
    score += 20 * share * boost;
  }
  return score;
};

const scopeLabelOf = (scope: MemoryScope) =>
  scope.type === "path" ? scope.pathPrefix : scope.type;

const isDomainError = Schema.is(
  Schema.Union([MemoryStorageError, MemoryNotFoundError, MemoryIoError]),
);

const storageErrors =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isDomainError(cause) ? cause : new MemoryStorageError({ operation, cause }),
      ),
    );

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const random = yield* SecureRandom.SecureRandom;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  const cardFields = sql.literal(`
    'id', memories.id,
    'scope', CASE memories.scope_type
      WHEN 'global' THEN json_object('type', 'global')
      WHEN 'project' THEN json_object('type', 'project', 'scopeKey', memories.scope_key)
      ELSE json_object(
        'type', 'path', 'scopeKey', memories.scope_key, 'pathPrefix', memories.path_prefix
      )
    END,
    'kind', memories.kind,
    'pinned', json(iif(memories.pinned, 'true', 'false')),
    'title', memories.title,
    'summary', memories.summary,
    'symbols', json(memories.symbols_json),
    'updatedAt', memories.updated_at
  `);
  const recordFields = sql.literal(`
    'body', memories.body,
    'cues', json(memories.cues_json),
    'status', memories.status,
    'supersededBy', memories.superseded_by,
    'confidence', memories.confidence,
    'reinforcements', memories.reinforcements,
    'origin', memories.origin,
    'provenance', json_object(
      'threadId', memories.source_thread_id,
      'runId', memories.source_run_id,
      'runOrdinal', memories.source_run_ordinal
    ),
    'reviewedAt', memories.reviewed_at,
    'createdAt', memories.created_at,
    'lastRecalledAt', memories.last_recalled_at
  `);
  const selectRecords = (tail: Statement.Fragment) =>
    sql`SELECT json_object(${cardFields}, ${recordFields}) AS memory FROM ${tail}`.pipe(
      Effect.flatMap(decodeRecords),
      Effect.map((rows) => rows.map((row) => row.memory)),
    );
  const selectCards = (lexical: Statement.Fragment, tail: Statement.Fragment) =>
    sql`
      SELECT json_object(${cardFields}) AS memory, memories.cues_json AS cues, ${lexical} AS lexical
      FROM ${tail}
    `.pipe(Effect.flatMap(decodeCards));

  const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
  const idList = (ids: ReadonlyArray<string>) =>
    sql`SELECT value FROM json_each(${encodeStrings(ids)})`;
  const inScope = (scopeKey: string | undefined) =>
    scopeKey === undefined
      ? sql`TRUE`
      : sql`(memories.scope_type = 'global' OR memories.scope_key = ${scopeKey})`;
  const ofKind = (kind: MemoryKind | undefined) =>
    kind === undefined ? sql`TRUE` : sql`memories.kind = ${kind}`;

  const audit = (
    ids: ReadonlyArray<string>,
    entry: {
      readonly action: string;
      readonly actor: string;
      readonly at: string;
      readonly detail?: Readonly<Record<string, string>>;
    },
  ) => sql`
    INSERT INTO memory_audit_log (memory_id, action, actor, detail_json, created_at)
    SELECT
      value, ${entry.action}, ${entry.actor},
      ${entry.detail === undefined ? null : encodeDetail(entry.detail)}, ${entry.at}
    FROM json_each(${encodeStrings(ids)})
  `;

  const requireRecord = Effect.fnUntraced(function* (id: MemoryId) {
    const [memory] = yield* selectRecords(sql`memories WHERE id = ${id}`);
    return memory ?? (yield* new MemoryNotFoundError({ memoryId: id }));
  });

  const findDuplicate = Effect.fn("MemoryService.findDuplicate")(function* (
    input: MemorySaveInput,
    hasWordIndex: boolean,
  ) {
    const text = `${input.title} ${input.summary}`;
    const scope = scopeColumns(input.scope);
    const sameScope = sql`
      memories.status = 'active' AND memories.scope_type = ${scope.type}
      AND memories.scope_key = ${scope.key} AND memories.path_prefix IS ${scope.pathPrefix}
    `;
    const match = buildFtsOrQuery(extractSearchTerms(text));
    if (match === null) return undefined;
    const candidates = yield* selectRecords(
      hasWordIndex
        ? sql`
            memories_fts JOIN memories ON memories.rowid = memories_fts.rowid
            WHERE memories_fts MATCH ${match} AND ${sameScope}
            ORDER BY bm25(memories_fts, 6.0, 3.5, 4.0, 6.0) LIMIT 10
          `
        : sql`memories WHERE ${sameScope}`,
    );
    let closest: { readonly memory: MemoryRecord; readonly similarity: number } | undefined;
    for (const memory of candidates) {
      const existing = `${memory.title} ${memory.summary}`;
      if (hasConflictingFact(text, existing)) continue;
      const similarity = jaccardSimilarity(text, existing);
      if (similarity >= DUPLICATE_SIMILARITY && similarity > (closest?.similarity ?? 0)) {
        closest = { memory, similarity };
      }
    }
    return closest?.memory;
  });

  const save: MemoryService["Service"]["save"] = Effect.fn("MemoryService.save")(
    function* (input, options) {
      const reason = detectMemorySecret(input);
      if (reason !== null) return { outcome: "rejected_secret", reason } as const;
      const origin = input.origin ?? "inline";
      const actor = options?.actor ?? origin;
      const runId = input.provenance?.runId ?? null;
      const write = Effect.gen(function* () {
        if (runId !== null) {
          const rolledBack = yield* sql`
            SELECT 1 FROM orchestration_v2_projection_runs
            WHERE run_id = ${runId} AND status = 'rolled_back'
          `;
          if (rolledBack.length > 0) return { outcome: "skipped_rolled_back", runId } as const;
        }
        const at = yield* nowIso;
        const indexes = yield* readMemoryIndexes(sql);
        const replaced =
          input.supersedesId === undefined
            ? undefined
            : (yield* selectRecords(
                sql`memories WHERE id = ${input.supersedesId} AND status = 'active'`,
              ))[0];
        const duplicate =
          replaced === undefined ? yield* findDuplicate(input, indexes.words) : undefined;
        if (duplicate !== undefined) {
          const merge = (known: ReadonlyArray<string>, added: ReadonlyArray<string> = []) =>
            encodeStrings([...new Set([...known, ...added])].slice(0, MAX_TERMS));
          yield* sql`
            UPDATE memories
            SET reinforcements = reinforcements + 1,
              symbols_json = ${merge(duplicate.symbols, input.symbols)},
              cues_json = ${merge(duplicate.cues, input.cues)},
              pinned = ${Number(duplicate.pinned || input.pinned === true)},
              updated_at = ${at}
            WHERE id = ${duplicate.id}
          `;
          yield* reindexMemory(sql, indexes, duplicate.id);
          yield* audit([duplicate.id], { action: "deduplicated", actor, at });
          return { outcome: "deduplicated", memory: yield* requireRecord(duplicate.id) } as const;
        }

        const uuid = yield* random.uuidV4();
        const id = MemoryId.make(`mem_${uuid.replaceAll("-", "").slice(0, 12)}`);
        const scope = scopeColumns(input.scope);
        const reviewedAt = origin === "user_ui" ? at : null;
        yield* sql`
          INSERT INTO memories (
            id, scope_type, scope_key, path_prefix, kind, pinned, title, summary, body,
            symbols_json, cues_json, origin,
            source_thread_id, source_run_id, source_run_ordinal, reviewed_at, created_at, updated_at
          ) VALUES (
            ${id}, ${scope.type}, ${scope.key}, ${scope.pathPrefix}, ${input.kind},
            ${Number(input.pinned ?? replaced?.pinned ?? false)},
            ${input.title}, ${input.summary}, ${input.body},
            ${encodeStrings(input.symbols ?? [])}, ${encodeStrings(input.cues ?? [])}, ${origin},
            ${input.provenance?.threadId ?? null}, ${runId},
            ${input.provenance?.runOrdinal ?? null},
            ${reviewedAt}, ${at}, ${at}
          )
        `;
        yield* reindexMemory(sql, indexes, id);
        yield* audit([id], { action: "created", actor, at });
        const memory = yield* requireRecord(id);
        if (replaced === undefined) return { outcome: "created", memory } as const;
        yield* sql`
          UPDATE memories SET status = 'superseded', superseded_by = ${id}, updated_at = ${at}
          WHERE id = ${replaced.id}
        `;
        yield* audit([replaced.id], {
          action: "superseded",
          actor,
          at,
          detail: { supersededBy: id },
        });
        return { outcome: "superseded", memory, replacedId: replaced.id } as const;
      });
      return yield* sql.withTransaction(write);
    },
    Effect.catchTags({ MemoryNotFoundError: Effect.die }),
    storageErrors("save"),
  );

  const rank = Effect.fn("MemoryService.rank")(function* (input: {
    readonly query: string;
    readonly scopeKey?: string | undefined;
    readonly cwdPath?: string | undefined;
    readonly kind?: MemoryKind | undefined;
  }) {
    const terms = extractSearchTerms(input.query);
    const substrings = extractTrigramSubstrings(input.query);
    const wordMatch = buildFtsOrQuery(terms);
    const substringMatch = buildFtsOrQuery(substrings);
    if (wordMatch === null) return [];
    const eligible = sql`
      memories.status = 'active' AND ${inScope(input.scopeKey)} AND ${ofKind(input.kind)}
    `;
    const indexes = yield* readMemoryIndexes(sql);
    const candidates = new Map<MemoryId, Candidate>();
    if (indexes.trigram && substringMatch !== null) {
      const matches = yield* selectCards(
        sql`NULL`,
        sql`
          memories_trigram JOIN memories ON memories.rowid = memories_trigram.rowid
          WHERE memories_trigram MATCH ${substringMatch} AND ${eligible}
          ORDER BY bm25(memories_trigram) LIMIT 25
        `,
      );
      for (const match of matches) candidates.set(match.memory.id, match);
    }
    if (!indexes.words || !indexes.trigram) {
      const matches = yield* selectCards(sql`NULL`, sql`memories WHERE ${eligible}`);
      for (const match of matches) {
        const text = [match.memory.title, match.memory.summary, ...match.cues];
        const coverage = termCoverage(terms, [...text, ...match.memory.symbols].join(" "));
        const lexical = indexes.words || coverage === 0 ? null : 20 * coverage;
        candidates.set(match.memory.id, { ...match, lexical });
      }
    }
    if (indexes.words) {
      const matches = yield* selectCards(
        sql`-bm25(memories_fts, 6.0, 3.5, 4.0, 6.0)`,
        sql`
          memories_fts JOIN memories ON memories.rowid = memories_fts.rowid
          WHERE memories_fts MATCH ${wordMatch} AND ${eligible}
          ORDER BY bm25(memories_fts, 6.0, 3.5, 4.0, 6.0) LIMIT 40
        `,
      );
      for (const match of matches) candidates.set(match.memory.id, match);
    }
    const [countRow] = yield* sql<{ readonly count: number }>`
      SELECT COUNT(*) AS count FROM memories WHERE status = 'active'
    `;
    const activeCount = countRow?.count ?? 0;
    const now = yield* DateTime.now;
    return Array.from(candidates.values(), (candidate): MemorySearchHit => {
      const boost = boostOf(candidate.memory, input.scopeKey, input.cwdPath, now);
      return {
        card: candidate.memory,
        score: relevance(candidate, terms, substrings, boost, activeCount),
      };
    })
      .filter((hit) => hit.score > 0)
      .toSorted((a, b) => b.score - a.score);
  });

  const search: MemoryService["Service"]["search"] = Effect.fn("MemoryService.search")(
    function* (input) {
      return (yield* rank(input)).slice(0, input.limit ?? 5);
    },
    NodeSqliteClient.readOnly,
    storageErrors("search"),
  );

  const get: MemoryService["Service"]["get"] = Effect.fn("MemoryService.get")(function* (
    ids,
    options,
  ) {
    const scopeFilter = options?.scopeKey === undefined ? sql`TRUE` : inScope(options.scopeKey);
    if (options?.touchRecalled === true) {
      yield* sql`
          UPDATE memories SET last_recalled_at = ${yield* nowIso}
          WHERE status = 'active' AND id IN (${idList(ids)}) AND ${scopeFilter}
        `;
    }
    const memories = new Map(
      (yield* selectRecords(sql`memories WHERE id IN (${idList(ids)}) AND ${scopeFilter}`)).map(
        (memory) => [memory.id, memory],
      ),
    );
    return [...new Set(ids)].flatMap((id) => memories.get(id) ?? []);
  }, storageErrors("read"));

  const list: MemoryService["Service"]["list"] = Effect.fn("MemoryService.list")(
    function* (input = {}) {
      return yield* selectRecords(sql`
        memories
        WHERE ${inScope(input.scopeKey)} AND ${ofKind(input.kind)}
          AND ${input.scopeType === undefined ? sql`TRUE` : sql`scope_type = ${input.scopeType}`}
          AND ${input.status === undefined ? sql`TRUE` : sql`status = ${input.status}`}
          AND ${input.pinnedOnly === true ? sql`pinned = 1` : sql`TRUE`}
          AND ${input.unreviewedOnly === true ? sql`reviewed_at IS NULL` : sql`TRUE`}
        ORDER BY pinned DESC, updated_at DESC, rowid DESC
        LIMIT ${input.limit ?? LIST_LIMIT}
      `);
    },
    NodeSqliteClient.readOnly,
    storageErrors("list"),
  );

  const countUnreviewed: MemoryService["Service"]["countUnreviewed"] = Effect.fn(
    "MemoryService.countUnreviewed",
  )(
    function* (scopeKey) {
      const [row] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM memories
        WHERE status = 'active' AND reviewed_at IS NULL AND ${inScope(scopeKey)}
      `;
      return row?.count ?? 0;
    },
    NodeSqliteClient.readOnly,
    storageErrors("count unreviewed"),
  );

  const listScopeKeys: MemoryService["Service"]["listScopeKeys"] = sql<{ readonly key: string }>`
    SELECT DISTINCT scope_key AS key FROM memories WHERE scope_type <> 'global'
  `.pipe(
    Effect.map((rows) => rows.map((row) => row.key)),
    NodeSqliteClient.readOnly,
    storageErrors("list scopes"),
    Effect.withSpan("MemoryService.listScopeKeys"),
  );

  const update: MemoryService["Service"]["update"] = Effect.fn("MemoryService.update")(function* ({
    id,
    actor = SYSTEM_ACTOR,
    reviewed,
    ...changes
  }) {
    const write = Effect.gen(function* () {
      const current = yield* requireRecord(id);
      const next = { ...current, ...changes };
      const reason = detectMemorySecret(next);
      if (reason !== null) return { outcome: "rejected_secret", reason } as const;
      const at = yield* nowIso;
      const reviewedAt =
        reviewed === undefined ? current.reviewedAt : reviewed ? (current.reviewedAt ?? at) : null;
      const updatedAt = Object.keys(changes).length === 0 ? current.updatedAt : at;
      yield* sql`
          UPDATE memories
          SET title = ${next.title}, summary = ${next.summary}, body = ${next.body},
            symbols_json = ${encodeStrings(next.symbols)}, cues_json = ${encodeStrings(next.cues)},
            kind = ${next.kind}, pinned = ${Number(next.pinned)},
            reviewed_at = ${reviewedAt}, updated_at = ${updatedAt}
          WHERE id = ${id}
        `;
      yield* reindexMemory(sql, yield* readMemoryIndexes(sql), id);
      const { pinned: _, ...edits } = changes;
      if (next.pinned !== current.pinned) {
        yield* audit([id], { action: next.pinned ? "pinned" : "unpinned", actor, at });
      }
      if (Object.keys(edits).length > 0 || (current.reviewedAt !== null && reviewedAt === null)) {
        yield* audit([id], { action: "updated", actor, at });
      }
      if (current.reviewedAt === null && reviewedAt !== null) {
        yield* audit([id], { action: "reviewed", actor, at });
      }
      return yield* requireRecord(id);
    });
    return yield* sql.withTransaction(write);
  }, storageErrors("update"));

  const retract: MemoryService["Service"]["retract"] = Effect.fn("MemoryService.retract")(
    function* ({ id, reason, actor = SYSTEM_ACTOR }) {
      const write = Effect.gen(function* () {
        const current = yield* requireRecord(id);
        if (current.status === "retracted") return current;
        const at = yield* nowIso;
        yield* sql`UPDATE memories SET status = 'retracted', updated_at = ${at} WHERE id = ${id}`;
        const safe =
          reason !== undefined &&
          detectMemorySecret({ title: "", summary: "", body: reason }) === null;
        yield* audit([id], {
          action: "retracted",
          actor,
          at,
          ...(safe ? { detail: { reason } } : {}),
        });
        return yield* requireRecord(id);
      });
      return yield* sql.withTransaction(write);
    },
    storageErrors("retract"),
  );

  const markReviewed: MemoryService["Service"]["markReviewed"] = Effect.fn(
    "MemoryService.markReviewed",
  )(function* (ids, actor = SYSTEM_ACTOR) {
    const write = Effect.gen(function* () {
      const at = yield* nowIso;
      const reviewed = yield* sql<{ readonly id: string }>`
        UPDATE memories SET reviewed_at = ${at}
        WHERE reviewed_at IS NULL AND id IN (${idList(ids)}) RETURNING id
      `;
      yield* audit(
        reviewed.map((row) => row.id),
        { action: "reviewed", actor, at },
      );
      return reviewed.length;
    });
    return yield* sql.withTransaction(write);
  }, storageErrors("mark reviewed"));

  const rollbackRuns: MemoryService["Service"]["rollbackRuns"] = Effect.fn(
    "MemoryService.rollbackRuns",
  )(function* (runIds) {
    const occurredAt = yield* nowIso;
    yield* sql
      .batch(
        runIds.flatMap((runId) => rollbackMemoriesForRunStatements(sql, { runId, occurredAt })),
      )
      .pipe(sql.withTransaction);
  }, storageErrors("roll back"));

  const buildSessionManifest: MemoryService["Service"]["buildSessionManifest"] = Effect.fn(
    "MemoryService.buildSessionManifest",
  )(
    function* ({ scopeKey = "", cwdPath, maxBytes }) {
      const eligible = sql`memories.status = 'active' AND ${inScope(scopeKey)}`;
      const [counted] = yield* sql<{ readonly count: number }>`
        SELECT COUNT(*) AS count FROM memories WHERE ${eligible}
      `;
      const cards = (yield* selectCards(
        sql`NULL`,
        sql`
          memories WHERE ${eligible}
          ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ${MANIFEST_CANDIDATES}
        `,
      )).map((row) => row.memory);
      const now = yield* DateTime.now;
      const isPinnedHere = (card: MemoryCard) =>
        card.pinned &&
        (card.scope.type !== "path" || isWithinPathPrefix(cwdPath, card.scope.pathPrefix));
      const boosts = new Map(
        cards.map((card) => [card.id, boostOf(card, scopeKey, cwdPath, now)] as const),
      );
      const ranked = cards.toSorted((a, b) => (boosts.get(b.id) ?? 0) - (boosts.get(a.id) ?? 0));
      return renderMemoryManifest({
        scopeLabel: scopeKey === "" ? "global" : "project",
        totalActive: counted?.count ?? 0,
        pinned: ranked.filter(isPinnedHere),
        topicCandidates: ranked.filter((card) => !isPinnedHere(card)),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      });
    },
    NodeSqliteClient.readOnly,
    storageErrors("build the session index"),
  );

  const selectTurnHints: MemoryService["Service"]["selectTurnHints"] = Effect.fn(
    "MemoryService.selectTurnHints",
  )(
    function* ({ query, scopeKey = "", cwdPath, excludeIds, maxHints = 3, maxBytes }) {
      const hits = yield* rank({ query: query.slice(0, MAX_QUERY_CHARS), scopeKey, cwdPath });
      const hints = hits
        .filter((hit) => excludeIds?.has(hit.card.id) !== true)
        .map(({ card }): MemoryHint => ({
          id: card.id,
          kind: card.kind,
          scopeLabel: scopeLabelOf(card.scope),
          title: card.title,
          summary: card.summary,
        }));
      return fitMemoryHints(hints.slice(0, maxHints), maxBytes);
    },
    NodeSqliteClient.readOnly,
    storageErrors("select hints"),
  );

  const runRetention: MemoryService["Service"]["runRetention"] = Effect.fn(
    "MemoryService.runRetention",
  )(function* ({ archiveAfterDays = 180, purgeAfterDays = 30 } = {}) {
    const now = yield* DateTime.now;
    const at = DateTime.formatIso(now);
    const cutoff = (days: number) => DateTime.formatIso(DateTime.subtract(now, { days }));
    const archiveBefore = cutoff(archiveAfterDays);
    const purgeBefore = cutoff(purgeAfterDays);

    const archiveBatch = Effect.gen(function* () {
      const archived = yield* sql<{ readonly id: string }>`
        UPDATE memories SET status = 'archived' WHERE rowid IN (
          SELECT rowid FROM memories
          WHERE status = 'active' AND pinned = 0 AND updated_at <= ${archiveBefore}
            AND COALESCE(last_recalled_at, updated_at) <= ${archiveBefore}
          LIMIT ${RETENTION_BATCH}
        ) RETURNING id
      `;
      yield* audit(
        archived.map((row) => row.id),
        { action: "archived", actor: SYSTEM_ACTOR, at },
      );
      return archived.length;
    });
    const indexes = yield* readMemoryIndexes(sql);
    const purgeBatch = Effect.gen(function* () {
      const expired = yield* sql<{ readonly id: string }>`
        SELECT id FROM memories
        WHERE status IN ('retracted', 'rolled_back') AND updated_at <= ${purgeBefore}
        LIMIT ${RETENTION_BATCH}
      `;
      const ids = idList(expired.map((row) => row.id));
      yield* unindexMemories(sql, indexes, sql`SELECT rowid FROM memories WHERE id IN (${ids})`);
      yield* sql`DELETE FROM memories WHERE id IN (${ids})`;
      return expired.length;
    });
    const drain = Effect.fn("MemoryService.drainRetention")(function* <E, R>(
      batch: Effect.Effect<number, E, R>,
    ) {
      let total = 0;
      while (true) {
        const count = yield* sql.withTransaction(batch);
        total += count;
        if (count < RETENTION_BATCH) return total;
      }
    });
    return {
      archivedCount: yield* drain(archiveBatch),
      purgedCount: yield* drain(purgeBatch),
    };
  }, storageErrors("run retention"));

  const exportMarkdown: MemoryService["Service"]["exportMarkdown"] = Effect.fn(
    "MemoryService.exportMarkdown",
  )(function* ({ scopeKey, outputPath, title = "T3 Code memory" }) {
    const memories = yield* selectRecords(sql`
      memories WHERE status = 'active' AND ${inScope(scopeKey)} ORDER BY pinned DESC, rowid
    `).pipe(NodeSqliteClient.readOnly);
    yield* writeFileStringAtomically({
      filePath: outputPath,
      contents: renderMemoryMarkdown(title, memories),
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
      Effect.mapError(
        (cause) => new MemoryIoError({ operation: "export", path: outputPath, cause }),
      ),
    );
    return { count: memories.length, path: outputPath };
  }, storageErrors("export"));

  const importNative: MemoryService["Service"]["importNative"] = Effect.fn(
    "MemoryService.importNative",
  )(function* ({ source, sourceDir, scope }) {
    const rootNames = yield* fileSystem
      .readDirectory(sourceDir)
      .pipe(
        Effect.mapError(
          (cause) => new MemoryIoError({ operation: "import", path: sourceDir, cause }),
        ),
      );
    const counts = { imported: 0, deduplicated: 0, rejectedSecrets: 0, skipped: 0 };
    const files: Array<{ readonly entry: string; readonly fullPath: string }> = [];
    const queue: Array<{
      readonly dir: string;
      readonly rel: string;
      readonly depth: number;
      readonly names?: ReadonlyArray<string>;
    }> = [{ dir: sourceDir, rel: "", depth: 0, names: rootNames }];
    let inspectedEntries = 0;

    while (queue.length > 0 && inspectedEntries < MAX_IMPORT_ENTRIES) {
      const current = queue.shift()!;
      const names =
        current.names ??
        (yield* fileSystem
          .readDirectory(current.dir)
          .pipe(
            Effect.catch((cause) =>
              Effect.logWarning("Skipped an unreadable memory folder.", cause).pipe(Effect.as([])),
            ),
          ));
      for (const name of names.toSorted()) {
        if (inspectedEntries >= MAX_IMPORT_ENTRIES) break;
        inspectedEntries += 1;
        const fullPath = path.join(current.dir, name);
        const rel = current.rel === "" ? name : path.join(current.rel, name);
        const info = yield* fileSystem.lstat(fullPath).pipe(Effect.orElseSucceed(() => undefined));
        if (info === undefined || info.type === "SymbolicLink") continue;
        if (info.type === "Directory") {
          if (current.depth < MAX_IMPORT_DEPTH) {
            queue.push({ dir: fullPath, rel, depth: current.depth + 1 });
          }
          continue;
        }
        if (info.type !== "File" || !/\.md$/iu.test(name)) continue;
        if (Number(info.size) > MAX_IMPORT_FILE_BYTES || files.length >= MAX_IMPORT_FILES) {
          counts.skipped += 1;
          continue;
        }
        files.push({ entry: rel, fullPath });
      }
    }

    for (const { entry, fullPath } of files.toSorted((left, right) =>
      left.entry.localeCompare(right.entry),
    )) {
      const text = yield* fileSystem
        .readFileString(fullPath)
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Skipped an unreadable memory file.", cause).pipe(Effect.as("")),
          ),
        );
      const notes = parseNativeMemory(entry, text, MAX_BODY_CHARS);
      if (notes.length === 0) counts.skipped += 1;
      for (const note of notes) {
        if (note.body.length > MAX_BODY_CHARS) {
          counts.skipped += 1;
          continue;
        }
        const result = yield* save(
          { ...note, scope, origin: "imported" },
          { actor: `${source}_import` },
        );
        if (result.outcome === "rejected_secret") counts.rejectedSecrets += 1;
        else if (result.outcome === "deduplicated") counts.deduplicated += 1;
        else counts.imported += 1;
      }
    }
    return counts;
  });

  const isThreadOptedOut: MemoryService["Service"]["isThreadOptedOut"] = Effect.fn(
    "MemoryService.isThreadOptedOut",
  )(
    function* (threadId) {
      const rows = yield* sql`
        SELECT 1 FROM memory_thread_opt_out WHERE thread_id = ${threadId} AND disabled = 1
      `;
      return rows.length > 0;
    },
    NodeSqliteClient.readOnly,
    storageErrors("read the thread's memory choice"),
  );

  const setThreadOptOut: MemoryService["Service"]["setThreadOptOut"] = Effect.fn(
    "MemoryService.setThreadOptOut",
  )(function* (threadId, disabled) {
    const at = yield* nowIso;
    yield* sql`
      INSERT INTO memory_thread_opt_out (thread_id, disabled, updated_at)
      VALUES (${threadId}, ${Number(disabled)}, ${at})
      ON CONFLICT (thread_id) DO UPDATE
      SET disabled = excluded.disabled, updated_at = excluded.updated_at
    `;
  }, storageErrors("save the thread's memory choice"));

  return MemoryService.of({
    save,
    search,
    get,
    list,
    countUnreviewed,
    listScopeKeys,
    update,
    retract,
    markReviewed,
    rollbackRuns,
    buildSessionManifest,
    selectTurnHints,
    runRetention,
    exportMarkdown,
    importNative,
    isThreadOptedOut,
    setThreadOptOut,
  });
});

export const layer = Layer.effect(MemoryService, make);
