import type { MemoryId, RunId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { splitIdentifiers } from "./memoryText.ts";

/** Undoes what a run remembered. Run in order, in the transaction that rolls the run back. */
export const rollbackMemoriesForRunStatements = (
  sql: SqlClient.SqlClient,
  input: { readonly runId: RunId; readonly occurredAt: string },
): ReadonlyArray<Statement.Statement<unknown>> => {
  const { runId, occurredAt } = input;
  // A run can replace its own memory, and runs roll back oldest first. So an earlier memory follows
  // the run's replacements to the last one: undone with it, the earlier memory is active again;
  // replaced by a later run, that later memory now replaces the earlier one.
  const replaced = sql`
    WITH RECURSIVE
      chain(start_id, end_id) AS (
        SELECT id, id FROM memories
        WHERE source_run_id = ${runId} AND status IN ('active', 'superseded')
        UNION
        SELECT chain.start_id, memories.superseded_by
        FROM chain JOIN memories ON memories.id = chain.end_id
        WHERE memories.source_run_id = ${runId} AND memories.status = 'superseded'
      ),
      replaced(id, end_id, undone) AS (
        SELECT earlier.id, ending.id, ending.source_run_id IS ${runId}
        FROM chain
        JOIN memories AS ending ON ending.id = chain.end_id
        JOIN memories AS earlier ON earlier.superseded_by = chain.start_id
        WHERE earlier.status = 'superseded' AND earlier.source_run_id IS NOT ${runId}
          AND (ending.source_run_id IS NOT ${runId} OR ending.status = 'active')
      )
  `;
  return [
    sql`
      ${replaced}
      INSERT INTO memory_audit_log (memory_id, action, actor, created_at)
      SELECT id, 'revived', 'system', ${occurredAt} FROM replaced WHERE undone
    `,
    sql`
      ${replaced}
      UPDATE memories
      SET superseded_by = (SELECT end_id FROM replaced WHERE replaced.id = memories.id)
      WHERE id IN (SELECT id FROM replaced WHERE NOT undone)
    `,
    sql`
      ${replaced}
      UPDATE memories
      SET status = 'active', superseded_by = NULL, updated_at = ${occurredAt}
      WHERE id IN (SELECT id FROM replaced WHERE undone)
    `,
    sql`
      INSERT INTO memory_audit_log (memory_id, action, actor, created_at)
      SELECT id, 'rolled_back', 'system', ${occurredAt} FROM memories
      WHERE source_run_id = ${runId} AND status IN ('active', 'superseded')
    `,
    sql`
      UPDATE memories SET status = 'rolled_back', updated_at = ${occurredAt}
      WHERE source_run_id = ${runId} AND status IN ('active', 'superseded')
    `,
  ];
};

/** Which search indexes this database has. An SQLite without the FTS5 options lacks one or both. */
export interface MemoryIndexes {
  readonly words: boolean;
  readonly trigram: boolean;
}

export const readMemoryIndexes = (sql: SqlClient.SqlClient) =>
  sql<{ readonly name: string }>`
    SELECT name FROM sqlite_master WHERE name IN ('memories_fts', 'memories_trigram')
  `.pipe(
    Effect.map((rows): MemoryIndexes => ({
      words: rows.some((row) => row.name === "memories_fts"),
      trigram: rows.some((row) => row.name === "memories_trigram"),
    })),
  );

interface IndexedMemory {
  readonly rowid: number;
  readonly title: string;
  readonly summary: string;
  readonly cues: string;
  readonly symbols: string;
}

const selectIndexed = (sql: SqlClient.SqlClient, tail: Statement.Fragment) => sql<IndexedMemory>`
  SELECT
    rowid, title, summary,
    (SELECT COALESCE(group_concat(value, ' '), '') FROM json_each(cues_json)) AS cues,
    (SELECT COALESCE(group_concat(value, ' '), '') FROM json_each(symbols_json)) AS symbols
  FROM memories ${tail}
`;

const insertIndexed = (
  sql: SqlClient.SqlClient,
  indexes: MemoryIndexes,
  memories: ReadonlyArray<IndexedMemory>,
) =>
  sql.batch(
    memories.flatMap(({ rowid, title, summary, cues, symbols }) => [
      ...(indexes.words
        ? [
            sql`
              INSERT INTO memories_fts (rowid, title, summary, cues, symbols)
              VALUES (
                ${rowid}, ${splitIdentifiers(title)}, ${splitIdentifiers(summary)},
                ${splitIdentifiers(cues)}, ${splitIdentifiers(symbols)}
              )
            `,
          ]
        : []),
      ...(indexes.trigram
        ? [
            sql`
              INSERT INTO memories_trigram (rowid, symbols_title)
              VALUES (${rowid}, ${`${title} ${symbols}`})
            `,
          ]
        : []),
    ]),
  );

/** Call before the memories' rows are deleted. */
export const unindexMemories = (
  sql: SqlClient.SqlClient,
  indexes: MemoryIndexes,
  rowids: Statement.Fragment,
) =>
  sql.batch([
    ...(indexes.words ? [sql`DELETE FROM memories_fts WHERE rowid IN (${rowids})`] : []),
    ...(indexes.trigram ? [sql`DELETE FROM memories_trigram WHERE rowid IN (${rowids})`] : []),
  ]);

/** Indexes what the memory's row now holds. Call it in the transaction that wrote the row. */
export const reindexMemory = Effect.fn("MemorySearchIndex.reindex")(function* (
  sql: SqlClient.SqlClient,
  indexes: MemoryIndexes,
  id: MemoryId,
) {
  yield* unindexMemories(sql, indexes, sql`SELECT rowid FROM memories WHERE id = ${id}`);
  yield* insertIndexed(sql, indexes, yield* selectIndexed(sql, sql`WHERE id = ${id}`));
});

const REBUILD_BATCH = 500;

/** Refills the search indexes from the memories table. A database without them is left alone. */
export const rebuildMemorySearch = Effect.fn("MemorySearchIndex.rebuild")(function* (
  sql: SqlClient.SqlClient,
) {
  const indexes = yield* readMemoryIndexes(sql);
  if (!indexes.words && !indexes.trigram) return;
  // One transaction: an interrupt between clear and refill would leave an empty index.
  yield* sql.withTransaction(
    Effect.gen(function* () {
      if (indexes.words) yield* sql`DELETE FROM memories_fts`;
      if (indexes.trigram) {
        yield* sql`INSERT INTO memories_trigram (memories_trigram) VALUES ('delete-all')`;
      }
      let after = 0;
      while (true) {
        const batch = yield* selectIndexed(
          sql,
          sql`WHERE rowid > ${after} ORDER BY rowid LIMIT ${REBUILD_BATCH}`,
        );
        const last = batch.at(-1);
        if (last === undefined) return;
        yield* insertIndexed(sql, indexes, batch);
        after = last.rowid;
      }
    }),
  );
});
