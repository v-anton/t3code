import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  // Apart from the tasks' log: whoever reads a task's deliveries may not read a workflow's.
  yield* sql`
    CREATE TABLE workflow_hook_deliveries (
      delivery_id TEXT PRIMARY KEY,
      workflow TEXT NOT NULL,
      hook TEXT NOT NULL,
      received_at TEXT NOT NULL,
      method TEXT NOT NULL,
      query TEXT NOT NULL,
      headers_json TEXT NOT NULL,
      body TEXT NOT NULL,
      body_bytes INTEGER NOT NULL,
      body_truncated INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      signature_verified INTEGER NOT NULL,
      run_id TEXT,
      error TEXT
    )
  `;
  yield* sql`
    CREATE INDEX workflow_hook_deliveries_hook
    ON workflow_hook_deliveries (workflow, hook, received_at)
  `;
  // The run a relay delivery started, to answer it with when it comes again.
  yield* sql`ALTER TABLE scheduled_task_webhook_relay_deliveries ADD COLUMN run_id TEXT`;
});
