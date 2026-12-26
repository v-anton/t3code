import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

// What happened that a workflow can start on or wait for, and what became of each of those.
export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE workflow_events (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      -- One transition, however often the log repeats it.
      event_id TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      subject TEXT NOT NULL,
      -- Its place in the event log. A run's end has none there and keeps where the log was.
      sequence INTEGER NOT NULL,
      event_json TEXT NOT NULL,
      cause_json TEXT,
      occurred_at TEXT NOT NULL
    )
  `;
  // How far the event log has been copied. A transition from before `since` is a repeat.
  yield* sql`
    CREATE TABLE workflow_event_source (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      sequence INTEGER NOT NULL,
      since TEXT NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE workflow_event_outcomes (
      event_id TEXT NOT NULL,
      -- The id of a trigger, or of a wait: wait:<run>/<name>.
      consumer TEXT NOT NULL,
      subject TEXT NOT NULL,
      -- pending, then started or coalesced; or woke, refused, gap.
      outcome TEXT NOT NULL,
      detail TEXT,
      -- The key of the run its batch starts, fixed when the batch closes.
      run_key TEXT,
      run_id TEXT,
      at TEXT NOT NULL,
      PRIMARY KEY (event_id, consumer)
    )
  `;
  yield* sql`
    CREATE INDEX workflow_event_outcomes_pending ON workflow_event_outcomes (consumer, subject)
    WHERE outcome = 'pending'
  `;
  yield* sql`
    CREATE INDEX workflow_event_outcomes_started ON workflow_event_outcomes (consumer, subject)
    WHERE outcome = 'started'
  `;
  yield* sql`CREATE INDEX workflow_event_outcomes_run ON workflow_event_outcomes (run_id)`;
  // An event trigger starts after `log_from` in the event log and has read events to `read_to`.
  yield* sql`ALTER TABLE workflow_triggers ADD COLUMN log_from INTEGER`;
  yield* sql`ALTER TABLE workflow_triggers ADD COLUMN read_to INTEGER`;
  // The workflows behind a run, and where in the log and the events its waits look from.
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN cause_json TEXT`;
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN log_from INTEGER`;
  yield* sql`ALTER TABLE workflow_runs ADD COLUMN events_from INTEGER`;
  // The workflows behind a message a workflow sent, written before it is sent.
  yield* sql`
    CREATE TABLE workflow_messages (
      message_id TEXT PRIMARY KEY,
      cause_json TEXT NOT NULL,
      sent_at TEXT NOT NULL
    )
  `;
});
