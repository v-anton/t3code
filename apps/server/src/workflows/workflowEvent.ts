// What happens in T3 Code that a workflow can start on or wait for, and which of it one asks for.
import { CheckpointId, type ProjectId, RunId, type ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  MilestoneEnvelope,
  milestoneMatches,
  PullRequestWatchWakeMilestone,
  ThreadNeedsInputMilestone,
  ThreadRunSettledMilestone,
  WorkflowRunEndedMilestone,
} from "@t3tools/contracts/milestones";
import { normalizeProjectPathForComparison } from "@t3tools/shared/path";
import * as Schema from "effect/Schema";

import { checkOptions } from "./options.ts";
import type { Trigger } from "./triggers.ts";

/** The files as a turn left them were kept, which is some time after the turn ended. */
const CheckpointCaptured = Schema.Struct({
  ...MilestoneEnvelope.fields,
  type: Schema.Literal("checkpoint.captured"),
  checkpointId: CheckpointId,
  runId: RunId,
});

export const WorkflowEvent = Schema.Union([
  ThreadRunSettledMilestone,
  CheckpointCaptured,
  ThreadNeedsInputMilestone,
  PullRequestWatchWakeMilestone,
  WorkflowRunEndedMilestone,
]);
export type WorkflowEvent = typeof WorkflowEvent.Type;
export type WorkflowEventType = WorkflowEvent["type"];

/** The most earlier events a run is handed with its own; older ones are only counted. */
export const EARLIER_KEPT = 50;
const together = {
  /** The events before this one that the same run stands for, oldest first. */
  earlier: Schema.Array(WorkflowEvent),
};
/** An event as a run is started with it, or a wait returns it. */
export const Event = Schema.Union([
  Schema.Struct({ ...ThreadRunSettledMilestone.fields, ...together }),
  Schema.Struct({ ...CheckpointCaptured.fields, ...together }),
  Schema.Struct({ ...ThreadNeedsInputMilestone.fields, ...together }),
  Schema.Struct({ ...PullRequestWatchWakeMilestone.fields, ...together }),
  Schema.Struct({ ...WorkflowRunEndedMilestone.fields, ...together }),
]);
export type Event = typeof Event.Type;

const EVENT_TYPES: ReadonlyArray<string> = WorkflowEvent.members.map(
  (member) => member.fields.type.literal,
);

/** Which events to take. Each list given must hold the event's value. */
export interface EventFilter {
  readonly types: ReadonlyArray<WorkflowEventType>;
  /** Projects by id or folder. A workflow run's end is in none. */
  readonly projectIds?: ReadonlyArray<string>;
  readonly threadIds?: ReadonlyArray<string>;
  /** Turns, by the `runId` a turn's event carries. */
  readonly runIds?: ReadonlyArray<string>;
  /** Workflow names. Given, only runs of those match. */
  readonly workflows?: ReadonlyArray<string>;
  /** Workflow runs, with the threads that are their agent steps. */
  readonly workflowRunIds?: ReadonlyArray<string>;
  /** Also subagents' threads and invoked runs, which are left out otherwise. */
  readonly includeSubagentChildren?: boolean;
}

export interface EventTrigger {
  readonly kind: "event";
  /** The same for every way of writing one filter, and across restarts. */
  readonly id: string;
  readonly filter: EventFilter;
}

const LISTS = [
  "types",
  "projectIds",
  "threadIds",
  "runIds",
  "workflows",
  "workflowRunIds",
] as const;

/**
 * Something that happens in T3 Code. In a workflow's `triggers` it starts a run for each event
 * that matches; as a `wait`'s `on` it wakes the run on the next one.
 */
export const on = (filter: EventFilter): EventTrigger & Trigger<Event> => {
  checkOptions("on", filter, [...LISTS, "includeSubagentChildren"]);
  const asked = filter as EventFilter | undefined;
  for (const list of LISTS) {
    const given: unknown = asked?.[list];
    if (given === undefined && list !== "types") continue;
    // Files are not type-checked, and an empty list would match nothing without a word.
    if (
      !Array.isArray(given) ||
      given.length === 0 ||
      given.some((value) => typeof value !== "string" || value.trim() === "")
    ) {
      throw new Error(
        `on's \`${list}\` is a list of at least one ${list === "types" ? `event type, such as "thread.run_settled"` : "text"}.`,
      );
    }
  }
  const unknown = filter.types.filter((type) => !EVENT_TYPES.includes(type));
  if (unknown.length > 0) {
    throw new Error(
      `on does not know the event ${unknown.map((type) => `"${type}"`).join(", ")}. It knows ${EVENT_TYPES.join(", ")}.`,
    );
  }
  const kept = Object.fromEntries(
    LISTS.flatMap((list) =>
      filter[list] === undefined ? [] : [[list, [...new Set<string>(filter[list])].toSorted()]],
    ),
  ) as unknown as EventFilter;
  const exact: EventFilter = {
    ...kept,
    ...(filter.includeSubagentChildren === true ? { includeSubagentChildren: true } : {}),
  };
  return { kind: "event", id: `on:${JSON.stringify(exact)}`, filter: exact };
};

/** Whether `filter` takes `event`. `projectRoot` is the folder of the event's project. */
export const eventMatches = (
  event: WorkflowEvent,
  { types, projectIds, runIds, threadIds, ...rest }: EventFilter,
  projectRoot: string | undefined,
): boolean =>
  types.includes(event.type) &&
  milestoneMatches(event, {
    ...rest,
    ...(threadIds === undefined ? {} : { threadIds: threadIds as ReadonlyArray<ThreadId> }),
  }) &&
  (runIds === undefined || ("runId" in event && runIds.includes(event.runId))) &&
  (projectIds === undefined ||
    projectIds.some(
      (project) =>
        (project as ProjectId) === event.projectId ||
        (projectRoot !== undefined &&
          normalizeProjectPathForComparison(project) ===
            normalizeProjectPathForComparison(projectRoot)),
    ));

/** What an event wait keeps as its `watch`. */
export interface EventWatch {
  readonly on: EventFilter;
}
export const isEventWatch = (watch: unknown): watch is EventWatch =>
  typeof watch === "object" && watch !== null && "on" in watch;
