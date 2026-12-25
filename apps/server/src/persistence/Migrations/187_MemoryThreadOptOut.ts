import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// No foreign key to threads: a client can turn memory off for a thread it has not started yet.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE IF NOT EXISTS memory_thread_opt_out (
      thread_id TEXT PRIMARY KEY,
      disabled INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    )
  `;
});
