import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { runMigrations } from "../Migrations.ts";

const at = "2026-12-01T00:00:00.000Z";

it.layer(NodeSqliteClient.layer({ filename: ":memory:" }))("186_WorkflowEvents", (it) => {
  it.effect("a run from before it can wait for events that come after it", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* runMigrations({ toMigrationInclusive: 185 });
      yield* sql`
        INSERT INTO orchestration_events (
          sequence, event_id, aggregate_kind, stream_id, stream_version, event_type, occurred_at,
          actor_kind, payload_json, metadata_json
        ) VALUES (41, 'e', 'thread', 't', 1, 'run.updated', ${at}, 'server', '{}', '{}')
      `;
      for (const [runId, endedAt] of [
        ["going", null],
        ["over", at],
      ]) {
        yield* sql`
          INSERT INTO workflow_runs (
            run_id, workflow, version, engine_tag, idempotency_key, title, status, started_at,
            updated_at, ended_at
          ) VALUES (${runId}, 'w', 1, 'w@1', ${runId}, 'w', 'waiting', ${at}, ${at}, ${endedAt})
        `;
      }

      yield* runMigrations();

      assert.deepStrictEqual(
        yield* sql`SELECT run_id, log_from, events_from FROM workflow_runs ORDER BY run_id`,
        [
          { run_id: "going", log_from: 41, events_from: 0 },
          { run_id: "over", log_from: null, events_from: null },
        ],
      );
    }),
  );
});
