// The events workflows start on and wait for, and what became of each. Every step here is one
// transaction, so a server killed between any two goes on where it was: no event is dropped
// without a row that says so, and none starts two runs.
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  type OrchestrationV2DomainEvent,
  OrchestrationV2DomainEventJson,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { envelope, type MilestoneThread, turnMilestone } from "../milestones/turnMilestone.ts";
import { EVENT_LOG_PRUNED_THROUGH } from "../persistence/OrchestrationEventStore.ts";
import { causeOfTurn, causeText, turnOf } from "./workflowCause.ts";
import { EARLIER_KEPT, type Event, type WorkflowEvent } from "./workflowEvent.ts";

const PAGE = 500;
// Long enough to still know a transition when the log repeats it, and for a run to look back.
const KEPT = Duration.days(7);
// A turn can start long after the message that asks for it, as when its thread is busy or snoozed.
const MESSAGES_KEPT = Duration.days(30);
// How much later than what it tells of a row is written when it is a later write of an old record.
const REWRITTEN_AFTER = Duration.minutes(1);
const LOGGED = ["run.updated", "checkpoint.captured", "runtime-request.updated", "message.updated"];
const GAP = "gap";

/** Whether the pump looks at once after this event. A woken watch is told by the turn it starts. */
export const mayTell = ({ type }: OrchestrationV2DomainEvent) =>
  type === "run.created" || LOGGED.includes(type);

export interface EventRow {
  readonly seq: number;
  readonly event_id: string;
  readonly type: string;
  readonly subject: string;
  readonly sequence: number;
  readonly event_json: string;
  readonly cause_json: string | null;
  readonly occurred_at: string;
}
/** A row that stands for events that were lost before they could be read. */
export const isGap = (row: EventRow) => row.type === GAP;
export const eventOf = (row: EventRow) => JSON.parse(row.event_json) as WorkflowEvent;

/** Where in the event log and among the events a run or a trigger looks from. */
export interface LookFrom {
  readonly log: number;
  readonly events: number;
}

/** What became of an event for one trigger, as it is read. A gap stands for events it never saw. */
export interface Taken {
  readonly event: EventRow;
  readonly outcome: "pending" | "refused" | "gap";
  readonly detail?: string;
}

/** Events closed into one batch, which is one run. The last event is the one it is started on. */
export interface Batch {
  readonly key: string;
  readonly events: ReadonlyArray<EventRow>;
}

/** The event a batch's run is given: its newest, with the ones before it. */
export const batchPayload = ({ events }: Batch): Event =>
  ({
    ...eventOf(events.at(-1)!),
    earlier: events.slice(0, -1).slice(-EARLIER_KEPT).map(eventOf),
  }) as Event;

const decodeEvent = Schema.decodeUnknownEffect(OrchestrationV2DomainEventJson);
const parsed = (json: string): unknown => JSON.parse(json);
const written = (event: WorkflowEvent) => JSON.stringify(event);
const nowIso = Effect.map(DateTime.now, DateTime.formatIso);
// The engine reads this client's integers as BigInts.
const numbered = <Row extends EventRow>(row: Row): Row => ({
  ...row,
  seq: Number(row.seq),
  sequence: Number(row.sequence),
});

/**
 * Writes that a run ended, in the transaction that ends it: nothing else keeps that, so a server
 * killed just after would otherwise never tell a workflow of it.
 */
export const runEndLogged = (
  sql: SqlClient.SqlClient,
  event: Extract<WorkflowEvent, { readonly type: "workflow.run_ended" }>,
  causeJson: string,
) => sql`
  INSERT INTO workflow_events (event_id, type, subject, sequence, event_json, cause_json, occurred_at)
  VALUES (
    ${event.id}, ${event.type}, ${event.workflowRunId},
    COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0),
    ${written(event)}, ${causeJson}, ${event.occurredAt}
  )
  ON CONFLICT (event_id) DO NOTHING
`;

export const make = Effect.fn("WorkflowEventLog.make")(function* () {
  const sql = yield* SqlClient.SqlClient;
  const heads = sql<{ log: number; events: number; pruned: number }>`
    SELECT
      COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0) AS log,
      COALESCE((SELECT MAX(seq) FROM workflow_events), 0) AS events,
      COALESCE((
        SELECT last_sequence FROM orchestration_v2_projection_metadata
        WHERE projection_name = ${EVENT_LOG_PRUNED_THROUGH}
      ), 0) AS pruned
  `.pipe(
    Effect.map(([row]) => ({
      log: Number(row!.log),
      events: Number(row!.events),
      pruned: Number(row!.pruned),
    })),
  );
  const source = sql<{ sequence: number; since: string }>`
    SELECT sequence, since FROM workflow_event_source
  `.pipe(Effect.map(([row]) => ({ sequence: Number(row!.sequence), since: row!.since })));

  const threadAt = Effect.fnUntraced(function* (threadId: string) {
    const [row] = yield* sql<{
      project_id: string;
      parent: string | null;
      relationship: string | null;
      workflow_run: string | null;
    }>`
      SELECT project_id, payload_json ->> '$.lineage.parentThreadId' AS parent,
        payload_json ->> '$.lineage.relationshipToParent' AS relationship,
        payload_json -> '$.workflowRun' AS workflow_run
      FROM orchestration_v2_projection_threads
      -- Deleting a thread takes back what it had left to tell, whichever is read first.
      WHERE thread_id = ${threadId} AND deleted_at IS NULL
    `;
    if (row === undefined) return undefined;
    return {
      id: threadId as ThreadId,
      projectId: row.project_id as ProjectId,
      lineage: {
        parentThreadId: row.parent as ThreadId | null,
        relationshipToParent: row.relationship,
      },
      ...(row.workflow_run === null ? {} : { workflowRun: parsed(row.workflow_run) }),
    } as MilestoneThread;
  });
  /** The server compacts an idle thread in a turn of its own, in which no agent did anything. */
  const compacts = (runId: string) =>
    sql`
      SELECT 1 FROM orchestration_v2_projection_runs r
      JOIN orchestration_v2_projection_messages m
        ON m.message_id = r.payload_json ->> '$.userMessageId'
      WHERE r.run_id = ${runId} AND m.payload_json ->> '$.idleCompaction' IS NOT NULL
    `.pipe(Effect.map((rows) => rows.length > 0));

  /** Moves the copy on together with what it found, unless another engine moved it first. */
  const moved = <A, E>(from: number, to: number, found: Effect.Effect<A, E>) =>
    sql.withTransaction(
      Effect.flatMap(
        sql`UPDATE workflow_event_source SET sequence = ${to} WHERE sequence = ${from} RETURNING id`,
        (rows) => Effect.when(found, Effect.succeed(rows.length > 0)),
      ),
    );

  /** The event a stored row tells of, with what is behind it, unless it is a repeat or none. */
  const told = Effect.fnUntraced(function* (
    row: {
      readonly sequence: number;
      readonly event_id: string;
      readonly stream_id: string;
      readonly event_type: string;
      readonly occurred_at: string;
      readonly payload_json: string;
      readonly run_id: string | null;
    },
    since: string,
  ) {
    const event = yield* decodeEvent({
      id: row.event_id,
      threadId: row.stream_id,
      type: row.event_type,
      occurredAt: row.occurred_at,
      payload: parsed(row.payload_json),
      ...(row.run_id === null ? {} : { runId: row.run_id }),
    });
    let found: { at: DateTime.Utc; of: (thread: MilestoneThread) => WorkflowEvent } | undefined;
    if (event.type === "checkpoint.captured") {
      const { id, runId, status, capturedAt } = event.payload;
      // A checkpoint without a turn is what the thread began from, not something a turn left.
      if (runId !== null && status === "ready") {
        found = {
          at: capturedAt,
          of: (thread) => ({
            ...envelope(`checkpoint.captured:${id}`, thread, capturedAt, { type: "system" }),
            type: "checkpoint.captured",
            checkpointId: id,
            runId,
          }),
        };
      }
    } else {
      found = turnMilestone(event);
    }
    if (found === undefined) return undefined;
    // By both, or a clock set back a little would make new events look like old ones.
    if (
      DateTime.formatIso(found.at) <= since &&
      DateTime.isGreaterThan(event.occurredAt, DateTime.addDuration(found.at, REWRITTEN_AFTER))
    ) {
      return undefined;
    }
    const thread = yield* threadAt(event.threadId);
    if (thread === undefined) return undefined;
    const told = found.of(thread);
    const turn =
      ("runId" in told ? told.runId : event.runId) ??
      (yield* turnOf(sql, event.threadId, told.occurredAt));
    if (turn !== undefined && (yield* compacts(turn))) return undefined;
    const cause = turn === undefined ? null : yield* causeOfTurn(sql, turn, told.occurredAt);
    return { sequence: Number(row.sequence), event: told, cause };
  });

  /**
   * Copies the next page of the event log. True while there may be more. Where the log was pruned
   * past what was copied, one row stands for that whole stretch, with the few rows that are left.
   */
  const copy = Effect.fn("WorkflowEventLog.copy")(function* () {
    const { sequence: from, since } = yield* source;
    const { log: head, pruned } = yield* heads;
    if (head <= from) return false;
    if (from < pruned) {
      yield* moved(
        from,
        pruned,
        sql`
          INSERT INTO workflow_events (
            event_id, type, subject, sequence, event_json, cause_json, occurred_at
          ) VALUES (
            ${`${GAP}:${from}-${pruned}`}, ${GAP}, '', ${pruned}, 'null', NULL, ${yield* nowIso}
          )
        `,
      );
      return true;
    }
    const rows = yield* sql<Parameters<typeof told>[0]>`
      SELECT sequence, event_id, stream_id, event_type, occurred_at, payload_json,
        metadata_json ->> '$.runId' AS run_id
      FROM orchestration_events
      WHERE sequence > ${from} AND sequence <= ${head} AND ${sql.in("event_type", LOGGED)}
        AND application_event_version = 2
        AND (event_type != 'message.updated'
          OR payload_json ->> '$.notification.source.kind' = 'monitor')
      ORDER BY sequence LIMIT ${PAGE}
    `;
    const found = yield* Effect.forEach(rows, (row) =>
      told(row, since).pipe(
        // One row this server cannot read must not hold back every event after it.
        Effect.catchTags({
          SchemaError: (error) =>
            Effect.as(
              Effect.logWarning("Workflows could not read an event", {
                sequence: Number(row.sequence),
                type: row.event_type,
                error,
              }),
              undefined,
            ),
        }),
      ),
    );
    const more = rows.length === PAGE;
    const to = more ? Number(rows.at(-1)!.sequence) : head;
    yield* moved(
      from,
      to,
      Effect.forEach(
        found.filter((each) => each !== undefined),
        ({ event, sequence, cause }) => sql`
          INSERT INTO workflow_events (
            event_id, type, subject, sequence, event_json, cause_json, occurred_at
          ) VALUES (
            ${event.id}, ${event.type}, ${event.threadId!}, ${sequence}, ${written(event)},
            ${cause === null ? null : causeText(cause)}, ${event.occurredAt}
          )
          ON CONFLICT (event_id) DO NOTHING
        `,
        { discard: true },
      ),
    );
    return more;
  });

  const outcomeOf = (
    row: Pick<EventRow, "event_id" | "subject">,
    consumer: string,
    outcome: string,
    detail: string | null,
    runId: string | null,
    at: string,
  ) => sql`
    INSERT INTO workflow_event_outcomes (event_id, consumer, subject, outcome, detail, run_id, at)
    VALUES (${row.event_id}, ${consumer}, ${row.subject}, ${outcome}, ${detail}, ${runId}, ${at})
    ON CONFLICT (event_id, consumer) DO NOTHING
  `;

  // A batch's key ends in its newest event, which is the one that started the run.
  const batchKey = (newest: Statement.Fragment) => sql`'trigger:' || consumer || ':' || ${newest}`;
  const startedOrCoalesced = sql`
    CASE WHEN run_key = ${batchKey(sql`event_id`)} THEN 'started' ELSE 'coalesced' END
  `;

  return {
    copy,

    /** Passes over what nobody can want, when no run is going on. False when one is. */
    passedOver: sql`
      UPDATE workflow_event_source
      SET sequence = MAX(
        sequence, COALESCE((SELECT MAX(sequence) FROM orchestration_events), 0)
      )
      WHERE NOT EXISTS (SELECT 1 FROM workflow_runs WHERE ended_at IS NULL)
      RETURNING id
    `.pipe(Effect.map((rows) => rows.length > 0)),

    /**
     * Makes these the event triggers there are. One not seen before starts from now; one that went
     * away gives up the events it had not started a run on. Run before older triggers are forgotten.
     */
    triggersLoaded: Effect.fn("WorkflowEventLog.triggersLoaded")(function* (
      ids: ReadonlyArray<string>,
    ) {
      const at = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const { log, events } = yield* heads;
          const known = (yield* sql<{ trigger_id: string }>`
            SELECT trigger_id FROM workflow_triggers WHERE read_to IS NOT NULL
          `).map((row) => row.trigger_id);
          const unfinished = yield* sql`SELECT 1 FROM workflow_runs WHERE ended_at IS NULL LIMIT 1`;
          // Nobody was there to miss anything, so there is nothing to catch up on.
          yield* known.length === 0 && unfinished.length === 0
            ? sql`
                INSERT INTO workflow_event_source (id, sequence, since) VALUES (1, ${log}, ${at})
                ON CONFLICT (id) DO UPDATE SET sequence = MAX(sequence, excluded.sequence)
              `
            : sql`
                INSERT INTO workflow_event_source (id, sequence, since) VALUES (1, ${log}, ${at})
                ON CONFLICT (id) DO NOTHING
              `;
          for (const id of ids) {
            yield* sql`
              INSERT INTO workflow_triggers (trigger_id, next_at, log_from, read_to)
              VALUES (${id}, ${at}, ${log}, ${events})
              ON CONFLICT (trigger_id) DO NOTHING
            `;
          }
          for (const id of known) {
            if (ids.includes(id)) continue;
            // Its last start may have got through just before the server stopped.
            yield* sql`
              UPDATE workflow_event_outcomes SET at = ${at}, outcome = ${startedOrCoalesced},
                run_id = (SELECT run_id FROM workflow_runs WHERE idempotency_key = run_key)
              WHERE consumer = ${id} AND outcome = 'pending'
                AND run_key IN (SELECT idempotency_key FROM workflow_runs)
            `;
            yield* sql`
              UPDATE workflow_event_outcomes
              SET outcome = 'refused', at = ${at},
                detail = 'The trigger was taken out before this event started a run.'
              WHERE consumer = ${id} AND outcome = 'pending'
            `;
          }
        }),
      );
    }),

    /** The next events after what this trigger has read, whether it wants them or not. */
    unread: Effect.fnUntraced(function* (triggerId: string) {
      const rows = yield* sql<EventRow & { read_to: number }>`
        SELECT e.*, t.read_to FROM workflow_triggers t
        JOIN workflow_events e ON e.seq > t.read_to
          AND (e.type = 'workflow.run_ended' OR e.sequence > t.log_from)
        WHERE t.trigger_id = ${triggerId} ORDER BY e.seq LIMIT ${PAGE}
      `;
      return { from: Number(rows[0]?.read_to ?? 0), rows: rows.map(numbered) };
    }),

    /** Keeps what became of the events read, and that they were read, as one. */
    taken: Effect.fnUntraced(function* (
      triggerId: string,
      from: number,
      to: number,
      events: ReadonlyArray<Taken>,
      notStarted: (event: Taken) => Effect.Effect<void>,
    ) {
      const at = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const moved = yield* sql`
            UPDATE workflow_triggers SET read_to = ${to}
            WHERE trigger_id = ${triggerId} AND read_to = ${from} RETURNING trigger_id
          `;
          if (moved.length === 0) return;
          for (const each of events) {
            yield* outcomeOf(each.event, triggerId, each.outcome, each.detail ?? null, null, at);
            if (each.outcome !== "pending") yield* notStarted(each);
          }
        }),
      );
    }),

    /**
     * Closes a batch for each subject with events waiting and no run of this trigger going on. The
     * key is fixed here: whatever comes later is the next batch, also when a crash comes first.
     * A paused run waits for a person and holds nothing back.
     */
    batchesClosed: Effect.fnUntraced(function* (triggerId: string, tags: ReadonlyArray<string>) {
      yield* sql`
        UPDATE workflow_event_outcomes AS o
        SET run_key = ${batchKey(sql`(
          SELECT e.event_id FROM workflow_event_outcomes p
          JOIN workflow_events e ON e.event_id = p.event_id
          WHERE p.consumer = o.consumer AND p.subject = o.subject AND p.outcome = 'pending'
          ORDER BY e.seq DESC LIMIT 1
        )`)}
        WHERE o.consumer = ${triggerId} AND o.outcome = 'pending' AND o.run_key IS NULL
          AND NOT EXISTS (
            SELECT 1 FROM workflow_event_outcomes k
            WHERE k.consumer = o.consumer AND k.subject = o.subject AND k.outcome = 'pending'
              AND k.run_key IS NOT NULL
          )
          AND NOT EXISTS (
            SELECT 1 FROM workflow_event_outcomes s
            JOIN workflow_runs r ON r.run_id = s.run_id
            WHERE s.consumer = o.consumer AND s.subject = o.subject AND s.outcome = 'started'
              AND r.status IN ('running', 'waiting') AND ${sql.in("r.engine_tag", tags)}
          )
      `;
      const rows = yield* sql<EventRow & { run_key: string }>`
        SELECT e.*, o.run_key FROM workflow_event_outcomes o
        JOIN workflow_events e ON e.event_id = o.event_id
        WHERE o.consumer = ${triggerId} AND o.outcome = 'pending' AND o.run_key IS NOT NULL
        ORDER BY e.seq
      `;
      const batches = new Map<string, Array<EventRow>>();
      for (const row of rows) {
        const batch = batches.get(row.run_key);
        if (batch === undefined) batches.set(row.run_key, [numbered(row)]);
        else batch.push(numbered(row));
      }
      return [...batches].map(([key, events]): Batch => ({ key, events }));
    }),

    /**
     * The batch is this run: its newest event started it, and the others are part of it. Null for
     * a run that was skipped and has been deleted since.
     */
    batchStarted: Effect.fnUntraced(function* (
      triggerId: string,
      batch: Batch,
      runId: string | null,
    ) {
      yield* sql`
        UPDATE workflow_event_outcomes
        SET outcome = ${startedOrCoalesced}, run_id = ${runId}, at = ${yield* nowIso}
        WHERE consumer = ${triggerId} AND run_key = ${batch.key} AND outcome = 'pending'
      `;
    }),

    /** The workflow does not take what the batch holds, and never will. */
    batchRefused: Effect.fnUntraced(function* (
      triggerId: string,
      batch: Batch,
      detail: string,
      notStarted: (event: Taken) => Effect.Effect<void>,
    ) {
      const at = yield* nowIso;
      yield* sql.withTransaction(
        Effect.gen(function* () {
          const refused = yield* sql`
            UPDATE workflow_event_outcomes SET outcome = 'refused', detail = ${detail}, at = ${at}
            WHERE consumer = ${triggerId} AND run_key = ${batch.key} AND outcome = 'pending'
            RETURNING event_id
          `;
          if (refused.length === 0) return;
          yield* notStarted({ event: batch.events.at(-1)!, outcome: "refused", detail });
        }),
      );
    }),

    /** Where a run started on this event looks from: whatever came after the event. */
    after: Effect.fnUntraced(function* (event: EventRow): Effect.fn.Return<LookFrom, never> {
      if (event.type === "workflow.run_ended") return { log: event.sequence, events: event.seq };
      const [row] = yield* sql<{ seq: number }>`
        SELECT COALESCE(MAX(seq), 0) AS seq FROM workflow_events
        WHERE type = 'workflow.run_ended' AND sequence < ${event.sequence}
      `.pipe(Effect.orDie);
      return { log: event.sequence, events: Number(row!.seq) };
    }),

    /**
     * Events after `past` that the run may still be woken by, oldest first: those since it
     * started, or since the event it was started on, that it has not had already.
     */
    ahead: Effect.fnUntraced(function* (runId: string, past: number) {
      return (yield* sql<EventRow>`
        SELECT e.* FROM workflow_runs r
        JOIN workflow_events e ON e.seq > ${past} AND CASE e.type
          WHEN 'workflow.run_ended' THEN e.seq > r.events_from ELSE e.sequence > r.log_from END
        WHERE r.run_id = ${runId} AND NOT EXISTS (
          SELECT 1 FROM workflow_event_outcomes o
          WHERE o.event_id = e.event_id AND o.run_id = r.run_id
        )
        ORDER BY e.seq LIMIT ${PAGE}
      `).map(numbered);
    }),

    projectRoot: Effect.fnUntraced(function* (projectId: string) {
      const [row] = yield* sql<{ workspace_root: string }>`
        SELECT workspace_root FROM projection_projects WHERE project_id = ${projectId}
      `;
      return row?.workspace_root;
    }),

    /**
     * Deletes events a week old that nothing can still want: with no run waiting to start on them
     * and none going on that could look back to them. A repeat of one is told by its time.
     */
    forget: Effect.fn("WorkflowEventLog.forget")(function* () {
      const now = yield* DateTime.now;
      const before = DateTime.formatIso(DateTime.subtractDuration(now, KEPT));
      const sentBefore = DateTime.formatIso(DateTime.subtractDuration(now, MESSAGES_KEPT));
      yield* sql`DELETE FROM workflow_messages WHERE sent_at < ${sentBefore}`;
      const [old] = yield* sql<{ seq: number | null }>`
        SELECT MAX(seq) AS seq FROM workflow_events e
        WHERE occurred_at < ${before}
          AND seq < COALESCE((
            SELECT MIN(p.seq) FROM workflow_events p
            JOIN workflow_event_outcomes o ON o.event_id = p.event_id AND o.outcome = 'pending'
          ), 9e15)
          AND seq <= COALESCE((
            SELECT MIN(events_from) FROM workflow_runs WHERE ended_at IS NULL
          ), 9e15)
          AND sequence <= COALESCE((
            SELECT MIN(log_from) FROM workflow_runs WHERE ended_at IS NULL
          ), 9e15)
          AND seq <= COALESCE((SELECT MIN(read_to) FROM workflow_triggers), 9e15)
      `;
      if (old === undefined || old.seq === null) return;
      const through = Number(old.seq);
      yield* sql.withTransaction(
        Effect.gen(function* () {
          yield* sql`
            UPDATE workflow_event_source SET since = MAX(since, COALESCE((
              SELECT MAX(occurred_at) FROM workflow_events WHERE seq <= ${through}
            ), since))
          `;
          yield* sql`
            DELETE FROM workflow_event_outcomes WHERE event_id IN (
              SELECT event_id FROM workflow_events WHERE seq <= ${through}
            )
          `;
          yield* sql`DELETE FROM workflow_events WHERE seq <= ${through}`;
        }),
      );
    }),
  };
});

export type WorkflowEventLog = Effect.Success<ReturnType<typeof make>>;
