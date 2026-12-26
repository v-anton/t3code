// The workflows behind an event, a message or a run, which is how a loop of workflows is told from
// work a person asked for.
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCause } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

/**
 * How many runs in a row may each be started by an event or an agent that the one before set off.
 * A person's own action, however long after, counts from the start again.
 */
const MAX_HOPS = 3;

export const causeText = (cause: WorkflowCause): string => JSON.stringify(cause);
/** A `cause_json` as this server wrote it. */
export const causeOf = (json: string | null | undefined): WorkflowCause | null =>
  json === null || json === undefined ? null : (JSON.parse(json) as WorkflowCause);

/**
 * What several events together were set off by. Every workflow behind any of them counts, so that
 * one from a person in the same batch does not hide a loop that another is part of.
 */
export const causesTogether = (causes: ReadonlyArray<WorkflowCause | null>): WorkflowCause | null =>
  causes.reduce((all, cause) => {
    if (all === null || cause === null) return all ?? cause;
    const more = cause.workflows.filter(
      (each) =>
        !all.workflows.some(
          (known) => known.environmentId === each.environmentId && known.name === each.name,
        ),
    );
    return {
      root: cause.root,
      hops: Math.max(all.hops, cause.hops),
      workflows: [...all.workflows, ...more],
    };
  }, null);

/** What `run` sets off has this cause: what set it off, and the run itself. */
export const causedByRun = (
  environmentId: EnvironmentId,
  run: { readonly run_id: string; readonly workflow: string; readonly cause_json: string | null },
): WorkflowCause => {
  const before = causeOf(run.cause_json);
  const known = before?.workflows ?? [];
  return {
    root: before?.root ?? { environmentId, runId: run.run_id },
    hops: before?.hops ?? 0,
    workflows: known.some(
      (each) => each.environmentId === environmentId && each.name === run.workflow,
    )
      ? known
      : [...known, { environmentId, name: run.workflow }],
  };
};

/**
 * What a run of `workflow` started by an event or an agent with `cause` is given as its own, or
 * why the loop guard does not let it start.
 */
export const hopTo = (
  environmentId: EnvironmentId,
  workflow: string,
  cause: WorkflowCause | null,
): { readonly cause: WorkflowCause | null } | { readonly refused: string } => {
  if (cause === null) return { cause };
  const way = cause.workflows.map(({ name }) => name).join(" → ");
  if (
    cause.workflows.some((each) => each.environmentId === environmentId && each.name === workflow)
  ) {
    return {
      refused: `Not started, as it would be a loop: this workflow already had a part in what happened (${way}).`,
    };
  }
  if (cause.hops >= MAX_HOPS) {
    return {
      refused: `Not started, as ${MAX_HOPS + 1} workflows in a row already set each other off (${way}).`,
    };
  }
  return { cause: { ...cause, hops: cause.hops + 1 } };
};

/**
 * Keeps the workflows behind a message, before it is sent, as the message does not say them. For
 * one a run of this server sends, and for one a linked environment asks for.
 */
export const messageCaused = Effect.fn("workflowCause.messageCaused")(function* (
  messageId: string,
  cause: WorkflowCause | null | undefined,
) {
  if (cause === null || cause === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    INSERT INTO workflow_messages (message_id, cause_json, sent_at)
    VALUES (${messageId}, ${causeText(cause)}, ${DateTime.formatIso(yield* DateTime.now)})
    ON CONFLICT (message_id) DO NOTHING
  `;
}, Effect.orDie);

/** What `messageCaused` kept for a message that this server goes on to send elsewhere. */
export const causeOfMessage = Effect.fn("workflowCause.causeOfMessage")(function* (
  sql: SqlClient.SqlClient,
  messageId: string,
) {
  const [sent] = yield* sql<{ readonly cause_json: string }>`
    SELECT cause_json FROM workflow_messages WHERE message_id = ${messageId}
  `;
  return causeOf(sent?.cause_json);
});

/** The workflows behind what the agent of `threadId` does now. */
export const causeOfAgent = Effect.fn("workflowCause.causeOfAgent")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  const turn = yield* turnOf(sql, threadId, now);
  return turn === undefined ? null : yield* causeOfTurn(sql, turn, now);
});

interface InputRow {
  readonly sent: string | null;
  readonly sender: string | null;
  readonly created_at: string;
}
// A thread asked by another, asked by another, and so on: far more than any real chain.
const SENDERS = 32;

/**
 * The workflows behind the thread of the turn `runId`, kept as `messageCaused` keeps a message's.
 * Only a turn that nobody's message asked for goes back to whoever made its thread.
 */
const causeOfThread = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, runId: string) {
  const [made] = yield* sql<{ readonly cause_json: string }>`
    SELECT made.cause_json FROM orchestration_v2_projection_runs AS r
    JOIN workflow_messages AS made ON made.message_id = r.thread_id
    WHERE r.run_id = ${runId}
  `;
  return causeOf(made?.cause_json);
});

/**
 * The workflows behind the turn `runId` as of `at`, or null for a turn that goes back to a person,
 * a schedule or a client outside T3 Code. The turn's latest input decides, so a person who writes
 * in a thread a workflow started makes the turn theirs.
 */
export const causeOfTurn = Effect.fn("workflowCause.causeOfTurn")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  at: string,
) {
  let turn = runId;
  let before = at;
  for (let asked = 0; asked < SENDERS; asked++) {
    // A workflow's own messages are in `workflow_messages`, an agent's lead to its turn then, and
    // what the server wrote itself (a watch that woke, a restart) goes on with the input before.
    // CROSS JOIN reads the thread's turns from this one back and stops at the first input.
    const [input] = yield* sql<InputRow>`
      SELECT sent.cause_json AS sent, m.created_at,
        CASE WHEN m.payload_json ->> '$.scheduledTaskId' IS NULL
          THEN m.payload_json ->> '$.senderThreadId' END AS sender
      FROM orchestration_v2_projection_runs AS asked
      CROSS JOIN orchestration_v2_projection_runs AS r
        ON r.thread_id = asked.thread_id AND r.ordinal <= asked.ordinal
      CROSS JOIN orchestration_v2_projection_messages AS m
        ON m.run_id = r.run_id AND m.role = 'user'
      LEFT JOIN workflow_messages AS sent ON sent.message_id = m.message_id
      WHERE asked.run_id = ${turn} AND m.created_at <= ${before}
        -- A queued turn has not run yet, and a rolled back one no longer counts.
        AND (r.run_id = asked.run_id
          OR (r.payload_json ->> '$.startedAt' IS NOT NULL AND r.status != 'rolled_back'))
        AND (
          sent.message_id IS NOT NULL
          OR m.payload_json ->> '$.createdBy' = 'user'
          OR m.payload_json ->> '$.scheduledTaskId' IS NOT NULL
          OR m.payload_json ->> '$.linkedSender' IS NOT NULL
          OR m.payload_json ->> '$.senderThreadId' != m.thread_id
          OR (m.payload_json ->> '$.senderThreadId' IS NULL
            AND m.payload_json ->> '$.creationSource' = 'mcp')
        )
        -- A steer the agent never read did not shape the turn.
        AND (m.message_id = r.payload_json ->> '$.userMessageId' OR NOT EXISTS (
          SELECT 1 FROM orchestration_v2_projection_turn_items AS i
          WHERE i.run_id = m.run_id AND i.type = 'user_message'
            AND i.status IN ('pending', 'cancelled')
            AND i.payload_json ->> '$.messageId' = m.message_id
        ))
      ORDER BY r.ordinal DESC, m.created_at DESC, m.rowid DESC LIMIT 1
    `;
    if (input === undefined) return yield* causeOfThread(sql, turn);
    if (input.sent !== null) return causeOf(input.sent);
    if (input.sender === null) return null;
    const sender = yield* turnOf(sql, input.sender, input.created_at);
    if (sender === undefined) return null;
    turn = sender;
    before = input.created_at;
  }
  return null;
});

/** The turn `threadId` was in at `at`, or the last one it had started by then. */
export const turnOf = Effect.fn("workflowCause.turnOf")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  at: string,
) {
  const [run] = yield* sql<{ readonly run_id: string }>`
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND payload_json ->> '$.startedAt' <= ${at}
    ORDER BY ordinal DESC LIMIT 1
  `;
  return run?.run_id;
});
