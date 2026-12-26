import * as Effect from "effect/Effect";
import * as Predicate from "effect/Predicate";
import * as SqlClient from "effect/sql/SqlClient";
import type * as SqlError from "effect/sql/SqlError";

// Older system SQLite builds may lack these FTS5 options. Only SQLITE_ERROR signals that; disk and
// I/O failures must fail the migration so the next startup retries it.
const orWithoutIndex = <A>(create: Effect.Effect<A, SqlError.SqlError>) =>
  create.pipe(
    Effect.catchIf(
      (cause) =>
        Predicate.hasProperty(cause.reason.cause, "errcode") && cause.reason.cause.errcode === 1,
      (cause) => Effect.logWarning("A memory search index is unavailable.", cause),
    ),
  );

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // An explicit rowid keeps the search indexes, which join on it, valid across VACUUM.
  yield* sql`
    CREATE TABLE IF NOT EXISTS memories (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT UNIQUE NOT NULL,
      scope_type TEXT NOT NULL CHECK (scope_type IN ('global', 'project', 'path')),
      scope_key TEXT NOT NULL,
      path_prefix TEXT,
      kind TEXT NOT NULL CHECK (
        kind IN ('preference', 'decision', 'pitfall', 'fact', 'workflow', 'reference')
      ),
      pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
      title TEXT NOT NULL,
      summary TEXT NOT NULL,
      body TEXT NOT NULL,
      symbols_json TEXT NOT NULL DEFAULT '[]',
      cues_json TEXT NOT NULL DEFAULT '[]',
      status TEXT NOT NULL DEFAULT 'active' CHECK (
        status IN ('active', 'superseded', 'archived', 'retracted', 'rolled_back')
      ),
      superseded_by TEXT,
      confidence REAL NOT NULL DEFAULT 1.0,
      reinforcements INTEGER NOT NULL DEFAULT 1,
      origin TEXT NOT NULL CHECK (
        origin IN ('inline', 'async_extract', 'copilot_hook', 'user_ui', 'imported')
      ),
      source_thread_id TEXT,
      source_run_id TEXT,
      source_run_ordinal INTEGER,
      reviewed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      last_recalled_at TEXT,
      CHECK (
        (scope_type = 'global' AND scope_key = '' AND path_prefix IS NULL)
        OR (scope_type = 'project' AND scope_key <> '' AND path_prefix IS NULL)
        OR (
          scope_type = 'path' AND scope_key <> ''
          AND path_prefix IS NOT NULL AND path_prefix <> ''
        )
      )
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memories_active_scope_idx
    ON memories(status, scope_type, scope_key, pinned DESC, updated_at DESC)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memories_source_run_idx
    ON memories(source_run_id) WHERE source_run_id IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memories_superseded_by_idx
    ON memories(superseded_by) WHERE superseded_by IS NOT NULL
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memories_retention_idx
    ON memories(status, pinned, updated_at)
  `;

  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id TEXT NOT NULL,
      action TEXT NOT NULL CHECK (
        action IN (
          'created', 'deduplicated', 'updated', 'superseded', 'retracted', 'rolled_back',
          'revived', 'archived', 'pinned', 'unpinned', 'reviewed'
        )
      ),
      actor TEXT NOT NULL,
      detail_json TEXT,
      created_at TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memory_audit_log_memory_idx
    ON memory_audit_log(memory_id, id DESC)
  `;

  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      title, summary, cues, symbols,
      tokenize = "porter unicode61 tokenchars '_-.'"
    )
  `.pipe(orWithoutIndex);
  yield* sql`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_trigram USING fts5(
      symbols_title,
      content = '',
      contentless_delete = 1,
      tokenize = 'trigram remove_diacritics 1'
    )
  `.pipe(orWithoutIndex);
});
