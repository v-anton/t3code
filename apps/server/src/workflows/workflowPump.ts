import type { WorkflowCause } from "@t3tools/contracts/workflow";
import * as Effect from "effect/Effect";
import * as Semaphore from "effect/Semaphore";

import { noteFor, threadReference } from "./runReferences.ts";
import type { StartRun } from "./stepServices.ts";
import type { Woke, WorkflowDefinition } from "./workflow.ts";
import { causeOf, causesTogether, hopTo } from "./workflowCause.ts";
import {
  type EventFilter,
  eventMatches,
  type EventTrigger,
  isEventWatch,
} from "./workflowEvent.ts";
import {
  type Batch,
  batchPayload,
  type EventRow,
  eventOf,
  isGap,
  type LookFrom,
  make as makeEventLog,
  type EventOutcome,
} from "./WorkflowEventLog.ts";
import * as WorkflowStore from "./WorkflowStore.ts";

export interface Listening {
  readonly id: string;
  readonly definition: WorkflowDefinition;
  readonly trigger: EventTrigger;
}

export type NotStarted = (
  definition: WorkflowDefinition,
  run: Pick<
    Parameters<WorkflowStore.WorkflowStore["Service"]["runNotStarted"]>[0],
    "idempotencyKey" | "title" | "status" | "detail"
  > & { readonly threadId: string | null },
) => Effect.Effect<void>;

const GAP =
  "Events were deleted before this server read them, so some that match may have started nothing. This happens when workflows were off for longer than events are kept, about a day.";
/** A run's end is not read from the log that is pruned, so no gap can hold one. */
const canMiss = ({ types }: EventFilter) => types.some((type) => type !== "workflow.run_ended");

export const make = Effect.fn("WorkflowPump.make")(function* (options: {
  readonly listening: ReadonlyArray<Listening>;
  /** The versions this engine can go on with; a run of another holds nothing back. */
  readonly tags: ReadonlyArray<string>;
  readonly start: (
    workflow: string,
    input: unknown,
    options: Parameters<StartRun>[2] & {
      readonly title: string;
      readonly cause: WorkflowCause | null;
      readonly from: LookFrom;
    },
  ) => ReturnType<StartRun>;
  readonly notStarted: NotStarted;
  readonly wake: (wait: WorkflowStore.WaitRow, value: typeof Woke.Type) => Effect.Effect<void>;
}) {
  const store = yield* WorkflowStore.WorkflowStore;
  const log = yield* makeEventLog();
  yield* log.triggersLoaded(options.listening.map(({ id }) => id));
  const oneAtATime = yield* Semaphore.make(1);
  let waiting = false;

  const matches = Effect.fnUntraced(function* (row: EventRow, filter: EventFilter) {
    const event = eventOf(row);
    const root =
      filter.projectIds === undefined || event.projectId === null
        ? undefined
        : yield* log.projectRoot(event.projectId);
    return eventMatches(event, filter, root);
  });
  const noteThread = (runId: string, row: EventRow) => {
    const { threadId } = eventOf(row);
    return threadId === null
      ? Effect.void
      : noteFor(store, runId, null, threadReference({ threadId }));
  };

  const notStarted =
    ({ id, definition }: Listening) =>
    ({ event, outcome, detail = GAP }: EventOutcome) =>
      options.notStarted(definition, {
        idempotencyKey: `trigger:${id}:${event.event_id}`,
        title:
          outcome === "gap"
            ? `${definition.name} missed events`
            : `${definition.name} on ${event.type}`,
        // Lists leave out skipped runs unless asked. A gap is not to be overlooked.
        status: outcome === "gap" ? "stopped" : "skipped",
        detail,
        threadId: outcome === "gap" ? null : eventOf(event).threadId,
      });

  const takeEvents = Effect.fnUntraced(function* (listening: Listening) {
    const { id, definition, trigger } = listening;
    while (true) {
      const { from, rows } = yield* log.unread(id);
      const last = rows.at(-1);
      if (last === undefined) return;
      const outcomes: Array<EventOutcome> = [];
      for (const event of rows) {
        if (isGap(event)) {
          if (canMiss(trigger.filter)) outcomes.push({ event, outcome: "gap" });
        } else if (yield* matches(event, trigger.filter)) {
          const hop = hopTo(store.environmentId, definition.name, causeOf(event.cause_json));
          outcomes.push(
            "refused" in hop
              ? { event, outcome: "refused", detail: hop.refused }
              : { event, outcome: "pending" },
          );
        }
      }
      yield* log.recordOutcomes(id, from, last.seq, outcomes, notStarted(listening));
    }
  });

  const startBatch = Effect.fnUntraced(function* (listening: Listening, batch: Batch) {
    const { id, definition } = listening;
    // Started just before a crash, skipped, and deleted from the history before this look.
    if (yield* store.runPruned(definition.name, batch.key)) {
      return yield* log.batchStarted(id, batch, null);
    }
    const newest = batch.events.at(-1)!;
    const hop = hopTo(
      store.environmentId,
      definition.name,
      causesTogether(batch.events.map((event) => causeOf(event.cause_json))),
    );
    if ("refused" in hop) {
      return yield* log.batchRefused(id, batch, hop.refused, notStarted(listening));
    }
    yield* options
      .start(definition.name, batchPayload(batch), {
        idempotencyKey: batch.key,
        title: `${definition.name} on ${newest.type}`,
        cause: hop.cause,
        from: yield* log.lookFromAfter(newest),
      })
      .pipe(
        Effect.flatMap(({ runId }) =>
          Effect.andThen(noteThread(runId, newest), log.batchStarted(id, batch, runId)),
        ),
        Effect.catchTags({
          WorkflowInputError: ({ problem }) =>
            log.batchRefused(id, batch, problem, notStarted(listening)),
        }),
      );
  });

  // How far each open wait has looked, only to not look at the same events twice.
  const lookedTo = new Map<string, number>();
  const wakeWaits = Effect.gen(function* () {
    const open = new Set<string>();
    for (const wait of yield* store.watches) {
      const watch: unknown = WorkflowStore.jsonValue(wait.watch_json ?? "null");
      if (!isEventWatch(watch)) continue;
      open.add(wait.token);
      yield* wakeWait(wait, watch.on).pipe(keepGoing("A workflow could not look for its event"));
    }
    waiting = open.size > 0;
    for (const token of lookedTo.keys()) if (!open.has(token)) lookedTo.delete(token);
  });
  const wakeWait = Effect.fnUntraced(function* (wait: WorkflowStore.WaitRow, filter: EventFilter) {
    while (true) {
      const rows = yield* log.unseenByRun(wait.run_id, lookedTo.get(wait.token) ?? 0);
      const last = rows.at(-1);
      if (last === undefined) return;
      for (const row of rows) {
        if (isGap(row)) {
          if (canMiss(filter)) yield* store.waitMissed(wait, { id: row.event_id, detail: GAP });
        } else if (yield* matches(row, filter)) {
          const woke = { expired: false, value: WorkflowStore.jsonValue(row.event_json) };
          const claimed = yield* store.waitSignalled(wait.run_id, wait.name, woke, {
            cause: causeOf(row.cause_json) ?? undefined,
            event: { id: row.event_id, subject: row.subject },
          });
          if (claimed) yield* options.wake(wait, woke);
          return;
        }
      }
      lookedTo.set(wait.token, last.seq);
    }
  });

  const keepGoing =
    (message: string) =>
    <E, R>(effect: Effect.Effect<void, E, R>) =>
      Effect.catchCause(effect, (cause) => Effect.logWarning(message, cause));

  return {
    wanted: () => waiting || options.listening.length > 0,
    look: Effect.gen(function* () {
      if (options.listening.length === 0 && (yield* log.skipToHeadIfIdle)) return;
      while (yield* log.copy());
      for (const listening of options.listening) {
        yield* Effect.gen(function* () {
          yield* takeEvents(listening);
          for (const batch of yield* log.batchesClosed(listening.id, options.tags)) {
            yield* startBatch(listening, batch).pipe(
              keepGoing(`${listening.definition.name} could not start on an event`),
            );
          }
        }).pipe(keepGoing(`${listening.definition.name} could not read its events`));
      }
      yield* wakeWaits;
    }).pipe(
      oneAtATime.withPermits(1),
      keepGoing("Workflows could not read what happened"),
      Effect.withSpan("Workflows.look"),
    ),
    forget: log.forget().pipe(keepGoing("Old workflow events could not be deleted")),
  };
});
