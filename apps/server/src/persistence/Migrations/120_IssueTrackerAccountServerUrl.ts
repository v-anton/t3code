import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  // The server a self-hosted tracker account (Jira Data Center) was connected to, exactly as
  // normalized: scheme, host, port and context path. Null for accounts of a hosted tracker.
  yield* sql`ALTER TABLE issue_tracker_accounts ADD COLUMN server_url TEXT`;
});
