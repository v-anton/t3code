import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_extractions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      day TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      through_run_id TEXT NOT NULL,
      through_run_ordinal INTEGER NOT NULL,
      completed_at TEXT
    )
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memory_extractions_day_idx ON memory_extractions(day)
  `;
  yield* sql`
    CREATE INDEX IF NOT EXISTS memory_extractions_thread_idx
    ON memory_extractions(thread_id, through_run_ordinal DESC) WHERE completed_at IS NOT NULL
  `;
});
