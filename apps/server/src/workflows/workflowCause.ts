import type { CommandId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { WorkflowCause } from "@t3tools/contracts/workflow";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";
import type * as Statement from "effect/sql/Statement";

import { CommitAlongside } from "../orchestration-v2/EventSink.ts";

/**
 * How many runs in a row may each be started by an event or an agent that the one before set off.
 * A person's own action, however long after, counts from the start again.
 */
const MAX_HOPS = 3;

export const causeText = (cause: WorkflowCause | null): string => JSON.stringify(cause);
export const causeOf = (json: string | null | undefined): WorkflowCause | null =>
  json === null || json === undefined ? null : (JSON.parse(json) as WorkflowCause | null);

type Links = WorkflowCause["workflows"];
const linked = (known: Links, link: Links[number]): Links =>
  known.some((each) => each.environmentId === link.environmentId && each.name === link.name)
    ? known
    : [...known, link];

/**
 * What several events together were set off by. Every workflow behind any of them counts, so that
 * one from a person in the same batch does not hide a loop that another is part of.
 */
export const causesTogether = (causes: ReadonlyArray<WorkflowCause | null>): WorkflowCause | null =>
  causes.reduce(
    (all, cause) =>
      all === null || cause === null
        ? (all ?? cause)
        : {
            root: cause.root,
            hops: Math.max(all.hops, cause.hops),
            workflows: cause.workflows.reduce(linked, all.workflows),
          },
    null,
  );

export const causedByRun = (
  environmentId: EnvironmentId,
  run: { readonly run_id: string; readonly workflow: string; readonly cause_json: string | null },
): WorkflowCause => {
  const before = causeOf(run.cause_json);
  return {
    root: before?.root ?? { environmentId, runId: run.run_id },
    hops: before?.hops ?? 0,
    workflows: linked(before?.workflows ?? [], { environmentId, name: run.workflow }),
  };
};

const pathOf = (cause: WorkflowCause) => cause.workflows.map(({ name }) => name).join(" → ");

/**
 * Whether an event or an agent may start `workflow`. What is behind a run only grows, so a chain of
 * such starts comes to an end. A step's own `start` is not asked: its file says so, as it may say
 * any loop, and what looks like a circle can be a workflow that goes on in its next run.
 */
export const hopTo = (
  environmentId: EnvironmentId,
  workflow: string,
  cause: WorkflowCause | null,
): { readonly cause: WorkflowCause | null } | { readonly refused: string } => {
  if (cause === null) return { cause };
  if (
    cause.workflows.some((each) => each.environmentId === environmentId && each.name === workflow)
  ) {
    return {
      refused: `Not started, as it would be a loop: this workflow already had a part in what happened (${pathOf(cause)}).`,
    };
  }
  if (cause.hops >= MAX_HOPS) {
    return {
      refused: `Not started, as ${MAX_HOPS + 1} workflows in a row already set each other off (${pathOf(cause)}).`,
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

interface Caller {
  readonly thread?: { readonly threadId: string } | undefined;
  readonly client?:
    | {
        readonly linked?: boolean | undefined;
        readonly workflowCause?: WorkflowCause | undefined;
      }
    | undefined;
}
/** The workflows behind who asks: an agent of this server, or of a linked environment. */
export const causeOfCaller = Effect.fn("workflowCause.causeOfCaller")(function* ({
  thread,
  client,
}: Caller) {
  return thread === undefined
    ? (client?.workflowCause ?? null)
    : yield* causeOfAgent(yield* SqlClient.SqlClient, thread.threadId);
}, Effect.orDie);

/**
 * Who wrote the message of command `commandId`, where the message itself does not say so: a queued
 * one that is rewritten, or an answer to a question. Kept with the command's own commit, so a
 * refused one leaves the message to whoever wrote it before.
 */
const messageWritten = (
  sql: SqlClient.SqlClient,
  commandId: CommandId,
  causeAfter: (before: WorkflowCause | null) => string | null,
) =>
  Effect.provideService(CommitAlongside, {
    commandId,
    write: Effect.fnUntraced(function* (events) {
      const at = DateTime.formatIso(yield* DateTime.now);
      for (const { event } of events) {
        if (event.type !== "message.updated" || event.payload.role !== "user") continue;
        const { id } = event.payload;
        const cause = causeAfter(yield* causeOfMessage(sql, id));
        yield* sql`
          INSERT INTO workflow_messages (message_id, cause_json, sent_at)
          VALUES (${id}, ${cause}, ${at})
          ON CONFLICT (message_id) DO UPDATE SET cause_json = excluded.cause_json
        `;
      }
    }),
  });

/** For a command of a person, whoever wrote the message before. */
export const writtenByPerson = Effect.fn("workflowCause.writtenByPerson")(function* (
  commandId: CommandId,
) {
  return messageWritten(yield* SqlClient.SqlClient, commandId, () => null);
});

/**
 * For a command of an agent, which adds what is behind it. An answer also goes on with the turn
 * that asked, `askedBy`. An outside client counts as the person who runs it.
 */
export const writtenByCaller = Effect.fn("workflowCause.writtenByCaller")(function* (
  commandId: CommandId,
  caller: Caller,
  askedBy: string | null = null,
) {
  if (caller.thread === undefined && caller.client?.linked !== true) {
    return yield* writtenByPerson(commandId);
  }
  const sql = yield* SqlClient.SqlClient;
  const now = DateTime.formatIso(yield* DateTime.now);
  const added = [
    askedBy === null ? null : yield* causeOfTurn(sql, askedBy, now),
    yield* causeOfCaller(caller),
  ];
  return messageWritten(sql, commandId, (before) => causeText(causesTogether([before, ...added])));
}, Effect.orDie);

export const causeOfMessage = Effect.fn("workflowCause.causeOfMessage")(function* (
  sql: SqlClient.SqlClient,
  messageId: string,
) {
  const [sent] = yield* sql<{ readonly cause_json: string | null }>`
    SELECT cause_json FROM workflow_messages WHERE message_id = ${messageId}
  `;
  return causeOf(sent?.cause_json);
});

export const causeOfAgent = Effect.fn("workflowCause.causeOfAgent")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
) {
  const now = DateTime.formatIso(yield* DateTime.now);
  // No agent works in a turn that was rolled back. One that sent something before that still did.
  const turn = yield* turnOf(sql, threadId, now, sql`AND status != 'rolled_back'`);
  return turn === undefined ? null : yield* causeOfTurn(sql, turn, now);
});

interface InputRow {
  readonly by_person: number;
  readonly opened: number;
  readonly sent: string | null;
  readonly sender: string | null;
  readonly told: string;
  readonly created_at: string;
}
const threadsOf = (sender: string | null, told: string) => {
  const threads = JSON.parse(told) as ReadonlyArray<string>;
  return sender === null ? threads : [sender, ...threads];
};
// What one look may cost. Two threads whose agents write to each other all day stay below it.
const TURNS_READ = 1_000;

/**
 * The workflows behind the thread of the turn `runId`, kept as `messageCaused` keeps a message's.
 * Only a turn that nobody's message asked for goes back to whoever made its thread.
 */
const causeOfThread = Effect.fnUntraced(function* (sql: SqlClient.SqlClient, runId: string) {
  const [made] = yield* sql<{ readonly cause_json: string | null }>`
    SELECT made.cause_json FROM orchestration_v2_projection_runs AS r
    JOIN workflow_messages AS made ON made.message_id = r.thread_id
    WHERE r.run_id = ${runId}
  `;
  return causeOf(made?.cause_json);
});

/**
 * The messages the turn `runId` had been given by `before`, newest first. What the server wrote
 * itself (a watch that woke, a restart) goes on with what the thread was given before, so they go
 * back to the last turn that one of them opened. One that tells how threads it started ended also
 * adds what is behind each of those, `told`.
 */
const inputsOf = (sql: SqlClient.SqlClient, runId: string, before: string) => {
  const told = sql`(
    SELECT json_group_array(DISTINCT thread_id) FROM (
      SELECT m.payload_json ->> '$.notification.source.childThreadId' AS thread_id
      UNION ALL SELECT m.payload_json ->> '$.notification.source.launchedThreadId'
      UNION ALL SELECT value ->> '$.threadId'
        FROM json_each(m.payload_json -> '$.notification.threads')
      UNION ALL SELECT child_thread_id FROM orchestration_v2_projection_subagents
        WHERE subagent_id IN (
          SELECT value FROM json_each(m.payload_json -> '$.delegatedCompletion.taskIds')
        )
    ) WHERE thread_id IS NOT NULL
  )`;
  const asked = (column: string) =>
    sql`(SELECT ${sql(column)} FROM orchestration_v2_projection_runs WHERE run_id = ${runId})`;
  return sql<InputRow>`
  -- Read from this turn back along the index of its thread, which stops at the first one opened.
  -- CROSS JOIN keeps that order, and so does the turn itself being looked up on the side.
  WITH inputs AS NOT MATERIALIZED (
    SELECT r.ordinal, m.created_at, m.rowid AS written, sent.cause_json AS sent,
      m.message_id = r.payload_json ->> '$.userMessageId' AND ${told} = '[]' AS opened,
      CASE
        WHEN sent.message_id IS NOT NULL THEN sent.cause_json IS NULL
        WHEN m.payload_json ->> '$.scheduledTaskId' IS NOT NULL THEN 0
        WHEN m.payload_json ->> '$.createdBy' = 'user' THEN 1
        WHEN ${told} != '[]' THEN 0
        -- An outside client's: it names no thread.
        ELSE m.payload_json ->> '$.senderThreadId' IS NULL
          AND m.payload_json ->> '$.linkedSender' IS NULL
      END AS by_person,
      CASE WHEN m.payload_json ->> '$.scheduledTaskId' IS NULL
        THEN m.payload_json ->> '$.senderThreadId' END AS sender,
      ${told} AS told
    FROM orchestration_v2_projection_runs AS r
    CROSS JOIN orchestration_v2_projection_messages AS m
      ON m.run_id = r.run_id AND m.role = 'user'
    LEFT JOIN workflow_messages AS sent ON sent.message_id = m.message_id
    WHERE r.thread_id = ${asked("thread_id")} AND r.ordinal <= ${asked("ordinal")}
      AND m.created_at <= ${before}
      -- A queued turn has not run yet, and a rolled back one no longer counts.
      AND (r.run_id = ${runId}
        OR (r.payload_json ->> '$.startedAt' IS NOT NULL AND r.status != 'rolled_back'))
      AND (
        sent.message_id IS NOT NULL
        OR ${told} != '[]'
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
  )
  SELECT by_person, opened, sent, sender, told, created_at FROM inputs
  WHERE ordinal >= IFNULL((SELECT ordinal FROM inputs WHERE opened ORDER BY ordinal DESC LIMIT 1), 0)
  ORDER BY created_at DESC, written DESC
`;
};

/**
 * The workflows behind the turn `runId` as of `at`, or null for a turn that goes back to a person,
 * a schedule or a client outside T3 Code. A person who writes in a thread makes the turn theirs
 * from there on; every other message a turn was given adds what is behind it.
 */
export const causeOfTurn = Effect.fn("workflowCause.causeOfTurn")(function* (
  sql: SqlClient.SqlClient,
  runId: string,
  at: string,
) {
  const causes: Array<WorkflowCause | null> = [];
  const readTo = new Map<string, string>();
  const asked = [{ turn: runId, before: at }];
  while (readTo.size < TURNS_READ) {
    const next = asked.pop();
    if (next === undefined) break;
    if ((readTo.get(next.turn) ?? "") >= next.before) continue;
    readTo.set(next.turn, next.before);
    const inputs = yield* inputsOf(sql, next.turn, next.before);
    if (!inputs.some(({ by_person, opened }) => Number(by_person) === 1 || Number(opened) === 1)) {
      causes.push(yield* causeOfThread(sql, next.turn));
    }
    for (const { by_person, sent, sender, told, created_at } of inputs) {
      if (Number(by_person) === 1) break;
      causes.push(causeOf(sent));
      for (const thread of threadsOf(sender, told)) {
        const turn = yield* turnOf(sql, thread, created_at);
        if (turn !== undefined) asked.push({ turn, before: created_at });
      }
    }
  }
  return causesTogether(causes);
});

export const turnOf = Effect.fn("workflowCause.turnOf")(function* (
  sql: SqlClient.SqlClient,
  threadId: string,
  at: string,
  but: Statement.Fragment = sql``,
) {
  const [run] = yield* sql<{ readonly run_id: string }>`
    SELECT run_id FROM orchestration_v2_projection_runs
    WHERE thread_id = ${threadId} AND payload_json ->> '$.startedAt' <= ${at} ${but}
    ORDER BY ordinal DESC LIMIT 1
  `;
  return run?.run_id;
});
